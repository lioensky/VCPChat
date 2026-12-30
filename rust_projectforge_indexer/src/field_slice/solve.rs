//! Core backward field-slice solver (`js-sliced-v2`).
//!
//! Combines:
//! - Four-valued own-property semantics (`present + source`, `present + stop`, `absent`, `unknown + stop`).
//! - Demand-driven dominating guard pruning (`guard.rs`) with 100% sound refutation.
//! - Short-circuit value-flow algebra (`&&`, `||`, `??`, `?:`).
//! - Right-to-left object-spread override lattice & fresh `Object.assign({}, ...)`.
//! - Cross-module ESM/CJS resolution and cross-`<script>` global bridge mounts.

use super::binding::{
    self, find_frame_for_fn, is_definitely_defined_literal, is_fn_kind, is_global_host_ident,
    is_unshadowed_ident, resolve_esm_export, resolve_global_mount, resolve_ident,
    resolve_module_root, static_index_literal, static_prop_name, unpack_formal_param,
    unwrap_transparent, CjsExports, ModKind, Target,
};
use super::guard::{
    collect_guards_for_anchor, is_lit_falsy, is_lit_nullish, parse_scalar_literal,
    prune_arms_with_guards, GuardRule, ScalarLit,
};
use super::*;

#[derive(Clone, Copy)]
pub(crate) enum Arm<'a> {
    Expr(Site<'a>),
    ImplicitUndefined(Site<'a>),
}

#[derive(Clone)]
pub(crate) enum ScalarVal<'a> {
    Unknown,
    Lit(ScalarLit),
    Object(Site<'a>),
    #[allow(dead_code)]
    Array(Site<'a>),
    Function,
    NonEmptyTemplate,
}

#[derive(Clone)]
enum ValueSet<'a> {
    Single(Site<'a>),
    Branches {
        at: Site<'a>,
        arms: Vec<Arm<'a>>,
    },
    Module {
        root: Site<'a>,
        kind: ModKind,
    },
}

struct BlockReturns<'a> {
    exprs: Vec<Option<Site<'a>>>,
    falls_through: bool,
    unsupported: Option<Gap<'a>>,
}

// Locate the read independently of evaluating its receiver. A known read can have unknown presence.
type Consumption<'a> = (&'a str, Loc<'a>, ResultAt<'a, Option<Expr<'a>>>);

impl<'a, 'env> Query<'a, 'env> {
    pub(super) fn consume_with_meta(
        &mut self,
        root: Site<'a>,
        offset: usize,
    ) -> ResultAt<'a, Consumption<'a>> {
        if offset >= root.src.len() {
            return Err(root.gap("offset", "byte offset within entry file"));
        }
        let leaf = root
            .node
            .descendant_for_byte_range(offset, offset)
            .map(|n| root.with(n))
            .ok_or_else(|| root.gap("offset", "AST node at byte offset"))?;
        self.step("consume", leaf)?;

        let mut cur = Some(leaf.node);
        while let Some(n) = cur {
            let s = root.with(n);
            match s.kind() {
                "member_expression" | "subscript_expression" => {
                    let obj = s.get("object")?;
                    if offset >= obj.node.end_byte() {
                        if is_write_target(s) {
                            return Err(s.gap("write_site", "property read site"));
                        }
                        let field = if s.kind() == "member_expression" {
                            static_prop_name(s.get("property")?)?
                        } else {
                            self.resolve_subscript_key(s.get("index")?)?
                        };
                        let projected = if is_global_host_ident(obj) {
                            resolve_global_mount(self, field, s)
                                .and_then(|target| self.eval_target(target, false))
                                .map(|val| Some(self.collapse_value_source(val)))
                        } else {
                            self.eval_expr(obj, false)
                                .and_then(|recv| self.project_value_set(recv, field, s))
                        };
                        return Ok((field, s.loc(), projected));
                    }
                }
                "shorthand_property_identifier_pattern" | "pair_pattern" => {
                    let field = if s.kind() == "pair_pattern" {
                        let key = s.get("key")?;
                        if contains_nested_object_pattern(s.get("value")?)
                            && !(key.node.start_byte()..=key.node.end_byte()).contains(&offset) {
                            cur = n.parent();
                            continue;
                        }
                        static_prop_name(key)?
                    } else {
                        s.text()
                    };
                    let obj_pat = enclosing_object_pattern_for_prop(s)?;
                    let projected = self.eval_object_pattern_source(obj_pat)
                        .and_then(|container| self.project_value_set(container, field, s));
                    return Ok((field, s.loc(), projected));
                }
                _ => {}
            }
            cur = n.parent();
        }
        Err(leaf.gap("entry", "member property read or destructuring pattern"))?
    }

    pub(super) fn project_selected(&mut self, site: Site<'a>, field: &'a str)
        -> ResultAt<'a, Consumption<'a>> {
        self.step("project", site)?;
        let projected = self.eval_expr(site, false)
            .and_then(|value| self.project_value_set(value, field, site));
        Ok((field, site.loc(), projected))
    }

    fn eval_object_pattern_source(&mut self, obj_pat: Site<'a>) -> ResultAt<'a, ValueSet<'a>> {
        let mut cur = obj_pat;
        loop {
            let Some(p_node) = cur.node.parent() else {
                return Err(cur.gap("destructure", "parent binding for object pattern"));
            };
            let parent = cur.with(p_node);
            match parent.kind() {
                "variable_declarator" => {
                    if parent.field("name").is_some_and(|n| n.node.id() == cur.node.id()) {
                        let init = parent.get("value")?;
                        return self.eval_expr(init, false);
                    }
                    return Err(parent.gap("destructure", "variable initializer"));
                }
                "assignment_expression" => {
                    if parent.field("left").is_some_and(|n| n.node.id() == cur.node.id()) {
                        let rhs = parent.get("right")?;
                        return self.eval_expr(rhs, false);
                    }
                    return Err(parent.gap("destructure", "assignment right-hand side"));
                }
                "assignment_pattern" => {
                    if parent.field("left").is_some_and(|n| n.node.id() == cur.node.id()) {
                        // Check if parent itself is a formal parameter or nested pattern.
                        cur = parent;
                        continue;
                    }
                    return Err(parent.gap("destructure", "pattern default parent"));
                }
                "pair_pattern" => {
                    if parent.field("value").is_some_and(|n| n.node.id() == cur.node.id()) {
                        let key = static_prop_name(parent.get("key")?)?;
                        let outer_pat = enclosing_object_pattern_for_prop(parent)?;
                        let outer_vs = self.eval_object_pattern_source(outer_pat)?;
                        let proj = self.project_value_set(outer_vs, key, parent)?;
                        return match proj {
                            Some(Ok(val_site)) => self.eval_expr(val_site, false),
                            Some(Err(g)) => Err(g),
                            None => Err(parent.gap("nullish_receiver", "present outer property")),
                        };
                    }
                    return Err(parent.gap("destructure", "nested pair pattern"));
                }
                "required_parameter" | "optional_parameter" => {
                    cur = parent;
                    continue;
                }
                "formal_parameters" => {
                    return self.eval_param_pattern_arg(parent, cur);
                }
                "for_in_statement" => {
                    return Err(parent.gap("collection_iter", "static element binding"));
                }
                _ => {
                    return Err(parent.gap("destructure", "supported destructuring container"));
                }
            }
        }
    }

    fn eval_param_pattern_arg(
        &mut self,
        params_site: Site<'a>,
        param_node: Site<'a>,
    ) -> ResultAt<'a, ValueSet<'a>> {
        let Some(fn_node) = params_site.node.parent() else {
            return Err(param_node.gap("parameter", "enclosing function for parameter"));
        };
        let fn_site = params_site.with(fn_node);
        let Some(frame_idx) = find_frame_for_fn(self, param_node.frame, fn_site) else {
            return Err(param_node.gap("parameter", "call site passing argument"));
        };
        let mut param_idx = None;
        let mut default_expr = None;
        for (idx, ch) in params_site.children().into_iter().enumerate() {
            if ch.node.id() == param_node.node.id() {
                param_idx = Some(idx);
                if let Some(norm) = unpack_formal_param(ch) {
                    default_expr = norm.default_val;
                }
                break;
            }
        }
        let Some(idx) = param_idx else {
            return Err(param_node.gap("parameter", "formal parameter index"));
        };
        let arg_opt = self.frames[frame_idx - 1].args.get(idx).copied();
        match arg_opt {
            Some(arg) => {
                if let Some(def) = default_expr {
                    if is_definitely_defined_literal(arg) {
                        self.eval_expr(arg, false)
                    } else {
                        let arg_vs = self.eval_expr(arg, false);
                        let def_vs = self.eval_expr(def, false);
                        match (arg_vs, def_vs) {
                            (Ok(a), Ok(d)) => {
                                let mut arms = self.valueset_to_arms(a, param_node)?;
                                let mut d_arms = self.valueset_to_arms(d, param_node)?;
                                // If all arg arms are definitely non-undefined, default never triggers.
                                let all_def = arms.iter().all(|arm| match *arm {
                                    Arm::ImplicitUndefined(_) => false,
                                    Arm::Expr(s) => is_definitely_non_undefined(s),
                                });
                                if all_def {
                                    Ok(arms_to_valueset(arms, param_node))
                                } else {
                                    arms.retain(|arm| match *arm {
                                        Arm::ImplicitUndefined(_) => false,
                                        Arm::Expr(s) => !matches!(
                                            parse_scalar_literal(s),
                                            Some(ScalarLit::Undefined)
                                        ),
                                    });
                                    arms.append(&mut d_arms);
                                    Ok(arms_to_valueset(arms, param_node))
                                }
                            }
                            _ => Err(param_node.gap(
                                "default_param",
                                "statically resolved argument or default",
                            )),
                        }
                    }
                } else {
                    self.eval_expr(arg, false)
                }
            }
            None => {
                if let Some(def) = default_expr {
                    self.eval_expr(def, false)
                } else {
                    Err(param_node.gap("missing_arg", "argument passed at call site"))
                }
            }
        }
    }

    fn eval_target(&mut self, target: Target<'a>, awaiting: bool) -> ResultAt<'a, ValueSet<'a>> {
        match target {
            Target::Value(s) => self.eval_expr(s, awaiting),
            Target::Project { base, field, at } => {
                let base_vs = self.eval_target(*base, false)?;
                match self.project_value_set(base_vs, field, at)? {
                    Some(Ok(v)) => self.eval_expr(v, awaiting),
                    Some(Err(g)) => Err(g),
                    None => Err(at.gap("absent_intermediate", "existing intermediate property")),
                }
            }
            Target::Module { root, kind } => Ok(ValueSet::Module { root, kind }),
        }
    }

    fn eval_expr(&mut self, site0: Site<'a>, awaiting: bool) -> ResultAt<'a, ValueSet<'a>> {
        let site = unwrap_transparent(site0);
        let key: Key<'a> = (site.file, site.node.id(), site.frame * 2 + usize::from(awaiting));
        if !awaiting {
            if let Some(&cached) = self.memo.get(&key) {
                self.hits += 1;
                return Ok(ValueSet::Single(cached));
            }
        }
        if !self.active.insert(key) {
            return Err(site.gap("cycle", "acyclic dataflow"));
        }
        let res = self.eval_expr_step(site, awaiting);
        self.active.remove(&key);
        if !awaiting {
            if let Ok(ValueSet::Single(resolved)) = res {
                self.memo.insert(key, resolved);
            }
        }
        res
    }

    fn eval_expr_step(&mut self, site: Site<'a>, awaiting: bool) -> ResultAt<'a, ValueSet<'a>> {
        self.step("eval", site)?;
        if let Some(edge) = &self.crossing {
            if site.loc() == edge.args[0].loc() {
                return Err(site.gap("ipc_event", "Electron-supplied event"));
            }
            if edge.request && edge.args.iter().skip(1).any(|a| unwrap_transparent(*a).loc() == site.loc()) {
                self.step("bridge-arg", site)?;
                self.bridge_used = true;
            }
        }
        match site.kind() {
            "object" | "array" | "string" | "number" | "true" | "false" | "null" | "undefined"
            | "template_string" | "regex" => Ok(ValueSet::Single(site)),
            k if is_fn_kind(k) => Ok(ValueSet::Single(site)),
            "await_expression" => {
                let inner = site.single()?;
                self.eval_expr(inner, true)
            }
            "sequence_expression" => {
                let last = site
                    .children()
                    .into_iter()
                    .last()
                    .ok_or_else(|| site.gap("syntax", "non-empty sequence expression"))?;
                self.eval_expr(last, awaiting)
            }
            "identifier" | "shorthand_property_identifier" => {
                if site.text() == "undefined" && is_unshadowed_ident(site, "undefined") {
                    return Ok(ValueSet::Single(site));
                }
                let (anchor_opt, target) = resolve_ident(self, site)?;
                let mut vs = self.eval_target(target, awaiting)?;
                if let Some(anchor) = anchor_opt {
                    if self.guard_depth < 2 {
                        let guards = collect_guards_for_anchor(self, site, anchor);
                        if !guards.is_empty() {
                            vs = self.apply_guards_to_valueset(vs, &guards, site)?;
                        }
                    }
                }
                Ok(vs)
            }
            "member_expression" => {
                let obj = site.get("object")?;
                let prop = site.get("property")?;
                let field = static_prop_name(prop)?;
                if is_global_host_ident(obj) {
                    let target = resolve_global_mount(self, field, site)?;
                    return self.eval_target(target, awaiting);
                }
                let recv = self.eval_expr(obj, false)?;
                match self.project_value_set(recv, field, site)? {
                    Some(Ok(v)) => self.eval_expr(v, awaiting),
                    Some(Err(g)) => Err(g),
                    None => Err(site.gap("absent_intermediate", "existing intermediate property")),
                }
            }
            "subscript_expression" => {
                let obj = site.get("object")?;
                let idx = site.get("index")?;
                let field = self.resolve_subscript_key(idx)?;
                if is_global_host_ident(obj) {
                    let target = resolve_global_mount(self, field, site)?;
                    return self.eval_target(target, awaiting);
                }
                let recv = self.eval_expr(obj, false)?;
                match self.project_value_set(recv, field, site)? {
                    Some(Ok(v)) => self.eval_expr(v, awaiting),
                    Some(Err(g)) => Err(g),
                    None => Err(site.gap("absent_intermediate", "existing intermediate property")),
                }
            }
            "call_expression" => self.eval_call(site, awaiting),
            "ternary_expression" => {
                let cond = site.get("condition")?;
                let cons = site.get("consequence")?;
                let alt = site.get("alternative")?;
                if let Some(truth) = static_truthiness(cond) {
                    return self.eval_expr(if truth { cons } else { alt }, awaiting);
                }
                let c_vs = self.eval_expr(cons, awaiting);
                let a_vs = self.eval_expr(alt, awaiting);
                let mut arms = Vec::new();
                match c_vs {
                    Ok(vs) => arms.extend(self.valueset_to_arms(vs, cons)?),
                    Err(g) => return Err(g),
                }
                match a_vs {
                    Ok(vs) => arms.extend(self.valueset_to_arms(vs, alt)?),
                    Err(g) => return Err(g),
                }
                Ok(arms_to_valueset(arms, site))
            }
            "binary_expression" => self.eval_binary(site, awaiting),
            "unary_expression" => {
                if parse_scalar_literal(site).is_some() {
                    Ok(ValueSet::Single(site))
                } else {
                    Err(site.gap("expr", "statically trackable object or scalar expression"))
                }
            }
            _ => Err(site.gap("expr", "statically trackable expression")),
        }
    }

    fn eval_binary(&mut self, site: Site<'a>, awaiting: bool) -> ResultAt<'a, ValueSet<'a>> {
        let op = site
            .node
            .child_by_field_name("operator")
            .map(|o| &site.src[o.byte_range()])
            .unwrap_or("");
        let left = site.get("left")?;
        let right = site.get("right")?;
        match op {
            "??" => {
                let l_vs = self.eval_expr(left, awaiting)?;
                let l_arms = self.valueset_to_arms(l_vs, left)?;
                let mut non_nullish = Vec::new();
                let mut may_be_nullish = false;
                for arm in l_arms {
                    match arm {
                        Arm::ImplicitUndefined(_) => {
                            may_be_nullish = true;
                        }
                        Arm::Expr(s) => {
                            let sv = self.classify_site_shallow(s);
                            match sv {
                                ScalarVal::Lit(ref lit) if is_lit_nullish(lit) => {
                                    may_be_nullish = true;
                                }
                                ScalarVal::Lit(_)
                                | ScalarVal::Object(_)
                                | ScalarVal::Array(_)
                                | ScalarVal::Function
                                | ScalarVal::NonEmptyTemplate => {
                                    non_nullish.push(arm);
                                }
                                ScalarVal::Unknown => {
                                    may_be_nullish = true;
                                    non_nullish.push(arm);
                                }
                            }
                        }
                    }
                }
                if !may_be_nullish && !non_nullish.is_empty() {
                    return Ok(arms_to_valueset(non_nullish, site));
                }
                let r_vs = self.eval_expr(right, awaiting)?;
                let r_arms = self.valueset_to_arms(r_vs, right)?;
                non_nullish.extend(r_arms);
                Ok(arms_to_valueset(non_nullish, site))
            }
            "||" => {
                let l_vs = self.eval_expr(left, awaiting)?;
                let l_arms = self.valueset_to_arms(l_vs, left)?;
                let mut truthy = Vec::new();
                let mut may_be_falsy = false;
                for arm in l_arms {
                    match arm {
                        Arm::ImplicitUndefined(_) => {
                            may_be_falsy = true;
                        }
                        Arm::Expr(s) => {
                            let sv = self.classify_site_shallow(s);
                            match sv {
                                ScalarVal::Lit(ref lit) if is_lit_falsy(lit) => {
                                    may_be_falsy = true;
                                }
                                ScalarVal::Lit(_)
                                | ScalarVal::Object(_)
                                | ScalarVal::Array(_)
                                | ScalarVal::Function
                                | ScalarVal::NonEmptyTemplate => {
                                    truthy.push(arm);
                                }
                                ScalarVal::Unknown => {
                                    may_be_falsy = true;
                                    truthy.push(arm);
                                }
                            }
                        }
                    }
                }
                if !may_be_falsy && !truthy.is_empty() {
                    return Ok(arms_to_valueset(truthy, site));
                }
                let r_vs = self.eval_expr(right, awaiting)?;
                let r_arms = self.valueset_to_arms(r_vs, right)?;
                truthy.extend(r_arms);
                Ok(arms_to_valueset(truthy, site))
            }
            "&&" => {
                let l_vs = self.eval_expr(left, awaiting)?;
                let l_arms = self.valueset_to_arms(l_vs, left)?;
                let mut falsy = Vec::new();
                let mut may_be_truthy = false;
                for arm in l_arms {
                    match arm {
                        Arm::ImplicitUndefined(_) => {
                            falsy.push(arm);
                        }
                        Arm::Expr(s) => {
                            let sv = self.classify_site_shallow(s);
                            match sv {
                                ScalarVal::Lit(ref lit) if is_lit_falsy(lit) => {
                                    falsy.push(arm);
                                }
                                ScalarVal::Lit(_)
                                | ScalarVal::Object(_)
                                | ScalarVal::Array(_)
                                | ScalarVal::Function
                                | ScalarVal::NonEmptyTemplate => {
                                    may_be_truthy = true;
                                }
                                ScalarVal::Unknown => {
                                    may_be_truthy = true;
                                    falsy.push(arm);
                                }
                            }
                        }
                    }
                }
                if !may_be_truthy && !falsy.is_empty() {
                    return Ok(arms_to_valueset(falsy, site));
                }
                let r_vs = self.eval_expr(right, awaiting)?;
                let r_arms = self.valueset_to_arms(r_vs, right)?;
                falsy.extend(r_arms);
                Ok(arms_to_valueset(falsy, site))
            }
            _ => Err(site.gap("binary_expr", "object or short-circuit expression")),
        }
    }

    fn apply_guards_to_valueset(
        &mut self,
        vs: ValueSet<'a>,
        guards: &[GuardRule],
        at: Site<'a>,
    ) -> ResultAt<'a, ValueSet<'a>> {
        match vs {
            ValueSet::Module { .. } => Ok(vs),
            ValueSet::Single(s) => {
                let kept = prune_arms_with_guards(self, vec![Arm::Expr(s)], guards, at)?;
                Ok(arms_to_valueset(kept, at))
            }
            ValueSet::Branches { at: b_at, arms } => {
                let kept = prune_arms_with_guards(self, arms, guards, b_at)?;
                Ok(arms_to_valueset(kept, b_at))
            }
        }
    }

    fn valueset_to_arms(&mut self, vs: ValueSet<'a>, at: Site<'a>) -> ResultAt<'a, Vec<Arm<'a>>> {
        match vs {
            ValueSet::Single(s) => Ok(vec![Arm::Expr(s)]),
            ValueSet::Branches { arms, .. } => Ok(arms),
            ValueSet::Module { .. } => {
                Err(at.gap("module_branch", "non-module expression in branch"))
            }
        }
    }

    fn resolve_subscript_key(&mut self, idx: Site<'a>) -> ResultAt<'a, &'a str> {
        let idx = unwrap_transparent(idx);
        if let Ok(lit) = static_index_literal(idx) {
            return Ok(lit);
        }
        if idx.kind() == "identifier" {
            let Ok((_, target)) = resolve_ident(self, idx) else {
                return Err(idx.gap("computed_key", "static string or number property key"));
            };
            if let Ok(ValueSet::Single(v)) = self.eval_target(target, false) {
                if let Ok(lit) = static_index_literal(v) {
                    return Ok(lit);
                }
            }
        }
        Err(idx.gap("computed_key", "static string or number property key"))
    }

    // Reject aliases, mutations and escapes: the only use of the rest array must be this spread.
    pub(super) fn forwarded_args(&mut self, call: Site<'a>) -> ResultAt<'a, Vec<Site<'a>>> {
        let raw = call.get("arguments")?.children();
        if !raw.iter().any(|s| s.kind()=="spread_element") { return Ok(raw); }
        let gap = call.gap("spread_args", "single-use rest parameter in the active frame");
        let mut out = Vec::new();
        for s in raw {
            if s.kind() != "spread_element" { out.push(s); continue; }
            let name = s.single()?;
            if name.kind() != "identifier" { return Err(gap); }
            let owner = crate::code_unit::ancestors(s.node).find(|n| is_fn_kind(n.kind())).ok_or(gap)?;
            let function = s.with(owner);
            let params = function.get("parameters")?.children();
            let rest = params.last().and_then(|p| unpack_formal_param(*p)).filter(|p| p.is_rest).ok_or(gap)?;
            let ident = rest.pattern.single()?;
            let frame = find_frame_for_fn(self, s.frame, function).ok_or(gap)?;
            if ident.kind()!="identifier" || ident.text()!=name.text() ||
                !Self::isolated_reference(function, ident, name) { return Err(gap); }
            self.step("forward-rest", s)?;
            out.extend(self.frames[frame - 1].args.iter().skip(params.len()-1).copied());
            if out.len()>256 { return Err(gap); }
        }
        Ok(out)
    }

    fn isolated_reference(scope: Site<'a>, decl: Site<'a>, use_at: Site<'a>) -> bool {
        let mut stack = vec![scope];
        let mut left = 8192usize;
        while let Some(s) = stack.pop() {
            if left == 0 { return false; }
            left -= 1;
            if matches!(s.kind(), "with_statement" | "ERROR") { return false; }
            if matches!(s.kind(), "identifier" | "shorthand_property_identifier" | "shorthand_property_identifier_pattern") &&
                (s.text()=="eval" || (s.text()==decl.text() && s.node!=decl.node && s.node!=use_at.node)) { return false; }
            stack.extend(s.children());
        }
        true
    }

    fn local_bound_target(&mut self, callee: Site<'a>, args: &mut Vec<Site<'a>>) -> ResultAt<'a, Site<'a>> {
        let bound = if callee.kind()=="identifier" {
            match resolve_ident(self, callee) {
                Ok((_,Target::Value(v))) if v.kind()=="call_expression" => v,
                _ => return Ok(callee),
            }
        } else { callee };
        if bound.kind()!="call_expression" { return Ok(callee); }
        let access = bound.get("function")?;
        if access.kind()!="member_expression" || access.get("property")?.text()!="bind" { return Ok(callee); }
        let gap = bound.gap("bind_target", "unmodified local function and explicit receiver");
        let receiver = unwrap_transparent(access.get("object")?);
        let target = if receiver.kind()=="identifier" {
            let (_,Target::Value(f)) = resolve_ident(self,receiver)? else { return Err(gap); };
            let name = f.field("name").filter(|n| n.text()==receiver.text()).or_else(|| {
                let parent = f.with(f.node.parent()?);
                (parent.kind()=="variable_declarator").then(||parent.field("name")).flatten()
            }).filter(|n| n.text()==receiver.text()).ok_or(gap)?;
            let scope = f.with(crate::code_unit::ancestors(f.node).last().ok_or(gap)?);
            if !Self::isolated_reference(scope,name,receiver) { return Err(gap); }
            f
        } else { receiver };
        if !is_fn_kind(target.kind()) { return Err(gap); }
        let mut prefix = self.forwarded_args(bound)?;
        if prefix.is_empty() || prefix.len()+args.len()>257 { return Err(gap); }
        prefix.remove(0); // this is never a positional argument.
        prefix.append(args);
        *args=prefix;
        self.step("bind-prefix",bound)?;
        Ok(target)
    }

    fn eval_call(&mut self, call: Site<'a>, awaiting: bool) -> ResultAt<'a, ValueSet<'a>> {
        if let Some(edge) = self.crossing.as_ref().filter(|e| !e.request && e.call.loc() == call.loc()).cloned() {
            if !awaiting { return Err(call.gap("async_promise", "await IPC response")); }
            if self.bridge_used { return Err(call.gap("bridge_budget", "single static crossing")); }
            self.step("bridge-return", edge.function)?;
            self.bridge_used = true;
            return self.eval_fn_invocation(edge.function, edge.args, call, true);
        }
        let callee = unwrap_transparent(call.get("function")?);
        let mut raw_args = self.forwarded_args(call)?;

        // CommonJS `require('./mod')`
        if callee.kind() == "identifier"
            && callee.text() == "require"
            && is_unshadowed_ident(callee, "require")
        {
            let Some(&arg0) = raw_args.first() else {
                return Err(call.gap("require", "static module specifier string"));
            };
            let _spec = binding::extract_plain_string(arg0)
                .ok_or_else(|| arg0.gap("dynamic_require", "static string literal"))?;
            let mod_root = resolve_module_root(self, call.file, arg0)?;
            return Ok(ValueSet::Module {
                root: mod_root,
                kind: ModKind::Cjs,
            });
        }

        // Built-in identity/wrapper helpers on `Object`: `Object.freeze/seal/preventExtensions`, `Object.assign({}, ...)`
        if callee.kind() == "member_expression" {
            if let (Some(obj), Some(prop)) = (callee.field("object"), callee.field("property")) {
                let obj = unwrap_transparent(obj);
                if obj.kind() == "identifier"
                    && obj.text() == "Object"
                    && is_unshadowed_ident(obj, "Object")
                {
                    let method = prop.text();
                    if matches!(method, "freeze" | "seal" | "preventExtensions") {
                        let Some(&arg0) = raw_args.first() else {
                            return Err(call.gap("object_helper", "target argument"));
                        };
                        return self.eval_expr(arg0, awaiting);
                    }
                    if method == "assign" && !raw_args.is_empty() {
                        let target0 = unwrap_transparent(raw_args[0]);
                        if target0.kind() == "object" && raw_args.len() >= 1 {
                            // Treat `Object.assign({ ... }, s1, s2)` as a synthetic single site handled by `project_single`.
                            return Ok(ValueSet::Single(call));
                        }
                    }
                }
            }
        }

        let callee = self.local_bound_target(callee, &mut raw_args)?;
        let callee_vs = self.eval_expr(callee, false)?;
        match callee_vs {
            ValueSet::Single(fn_site) => {
                self.eval_fn_invocation(fn_site, raw_args, call, awaiting)
            }
            ValueSet::Branches { arms, .. } => {
                let mut out_arms = Vec::new();
                for arm in arms {
                    match arm {
                        Arm::ImplicitUndefined(u) => {
                            return Err(u.gap("not_callable", "callable function target"));
                        }
                        Arm::Expr(fn_site) => {
                            let vs = self.eval_fn_invocation(fn_site, raw_args.clone(), call, awaiting)?;
                            out_arms.extend(self.valueset_to_arms(vs, call)?);
                        }
                    }
                }
                Ok(arms_to_valueset(out_arms, call))
            }
            ValueSet::Module { .. } => {
                Err(call.gap("not_callable", "callable function target"))
            }
        }
    }

    fn eval_fn_invocation(
        &mut self,
        fn_site0: Site<'a>,
        args: Vec<Site<'a>>,
        call: Site<'a>,
        awaiting: bool,
    ) -> ResultAt<'a, ValueSet<'a>> {
        let fn_site = unwrap_transparent(fn_site0);
        if !is_fn_kind(fn_site.kind()) {
            return Err(fn_site.gap("not_callable", "function declaration or expression"));
        }
        if is_generator_fn(fn_site) {
            return Err(fn_site.gap("generator", "non-generator function"));
        }
        let is_async = is_async_fn(fn_site);
        if is_async && !awaiting {
            return Err(call.gap("async_promise", "await before accessing resolved fields"));
        }

        let body = fn_site.get("body")?;
        let frame_idx = self.frames.len() + 1;
        self.frames.push(Frame {
            function: fn_site,
            args,
        });
        let body_in_frame = Site {
            frame: frame_idx,
            ..body
        };

        if body_in_frame.kind() != "statement_block" {
            // Concise arrow function `x => expr`
            return self.eval_expr(body_in_frame, false);
        }

        let rets = collect_block_returns(body_in_frame);
        if let Some(g) = rets.unsupported {
            return Err(g);
        }
        let mut arms: Vec<Arm<'a>> = Vec::new();
        for expr_opt in rets.exprs {
            match expr_opt {
                Some(expr_site) => {
                    let vs = self.eval_expr(expr_site, false)?;
                    arms.extend(self.valueset_to_arms(vs, expr_site)?);
                }
                None => {
                    arms.push(Arm::ImplicitUndefined(body_in_frame));
                }
            }
        }
        if rets.falls_through {
            arms.push(Arm::ImplicitUndefined(body_in_frame));
        }
        if arms.is_empty() {
            return Err(body_in_frame.gap("no_return", "normal return path"));
        }
        Ok(arms_to_valueset(arms, call))
    }

    fn project_value_set(
        &mut self,
        val: ValueSet<'a>,
        field: &'a str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        match val {
            ValueSet::Module { root, kind } => match kind {
                ModKind::Esm => {
                    let target = resolve_esm_export(self, root, field, at)?;
                    Ok(Some(self.trace_target_source(target)))
                }
                ModKind::Cjs => match binding::inspect_cjs_exports(root)? {
                    CjsExports::Whole(rhs) => {
                        let vs = self.eval_expr(rhs, false)?;
                        self.project_value_set(vs, field, at)
                    }
                    CjsExports::Props(map) => match map.get(field) {
                        Some(&rhs) => Ok(Some(self.trace_value_source(rhs))),
                        None => Ok(None),
                    },
                },
            },
            ValueSet::Single(s) => self.project_single(s, field, at),
            ValueSet::Branches { at: b_at, arms } => {
                let mut any_present = false;
                let mut any_absent = false;
                let mut any_unknown: Option<Gap<'a>> = None;
                let mut unique_src: Option<Site<'a>> = None;
                let mut multi_or_stopped: Option<Gap<'a>> = None;

                for arm in arms {
                    match arm {
                        Arm::ImplicitUndefined(u) => {
                            return Err(u.gap(
                                "nullish_receiver",
                                "non-nullish receiver on all paths",
                            ));
                        }
                        Arm::Expr(s) => match self.project_single(s, field, at) {
                            Ok(Some(Ok(src_site))) => {
                                any_present = true;
                                match unique_src {
                                    None => unique_src = Some(src_site),
                                    Some(prev) => {
                                        if prev.file != src_site.file
                                            || prev.node.byte_range() != src_site.node.byte_range()
                                        {
                                            if multi_or_stopped.is_none() {
                                                multi_or_stopped = Some(b_at.gap(
                                                    "branch",
                                                    "single provenance across branches",
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(Some(Err(g))) => {
                                any_present = true;
                                if multi_or_stopped.is_none() {
                                    multi_or_stopped = Some(g);
                                }
                            }
                            Ok(None) => {
                                any_absent = true;
                            }
                            Err(g) => {
                                if any_unknown.is_none() {
                                    any_unknown = Some(g);
                                }
                            }
                        },
                    }
                }

                if let Some(g) = any_unknown {
                    return Err(g);
                }
                if any_present && any_absent {
                    return Err(b_at.gap("branch", "property present on all reachable branches"));
                }
                if any_present {
                    if let Some(g) = multi_or_stopped {
                        return Ok(Some(Err(g)));
                    }
                    if let Some(src) = unique_src {
                        return Ok(Some(Ok(src)));
                    }
                    return Ok(Some(Err(b_at.gap("branch", "resolved property value"))));
                }
                Ok(None)
            }
        }
    }

    fn project_single(
        &mut self,
        site0: Site<'a>,
        field: &'a str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        let site = unwrap_transparent(site0);
        match site.kind() {
            "object" => self.project_object_literal(site, field, at),
            "array" => self.project_array_literal(site, field, at),
            "call_expression" => self.project_object_assign_call(site, field, at),
            "null" | "undefined" => Err(site.gap("nullish_receiver", "non-nullish object receiver")),
            "identifier" if site.text() == "undefined" => {
                Err(site.gap("nullish_receiver", "non-nullish object receiver"))
            }
            "true" | "false" | "number" | "string" | "template_string" | "regex" => {
                Err(site.gap("primitive_receiver", "object literal receiver"))
            }
            k if is_fn_kind(k) => Err(site.gap("function_receiver", "plain object literal")),
            _ => Err(site.gap("receiver", "statically analyzable object literal")),
        }
    }

    fn project_object_assign_call(
        &mut self,
        call: Site<'a>,
        field: &'a str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        let args = call.get("arguments")?.children();
        let mut later_override: Option<Gap<'a>> = None;
        for &arg in args.iter().rev() {
            match self.eval_expr(arg, false) {
                Ok(vs) => match self.project_value_set(vs, field, at) {
                    Ok(Some(res)) => {
                        return if let Some(g) = later_override {
                            Ok(Some(Err(g)))
                        } else {
                            Ok(Some(res))
                        };
                    }
                    Ok(None) => {}
                    Err(g) => {
                        if later_override.is_none() {
                            later_override = Some(g);
                        }
                    }
                },
                Err(g) => {
                    if later_override.is_none() {
                        later_override = Some(g);
                    }
                }
            }
        }
        if let Some(g) = later_override {
            Err(g)
        } else {
            Ok(None)
        }
    }

    fn project_object_literal(
        &mut self,
        obj: Site<'a>,
        field: &'a str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        let mut later_override: Option<Gap<'a>> = None;
        let children = obj.children();
        for ch in children.into_iter().rev() {
            match ch.kind() {
                "pair" => {
                    let key_node = ch.get("key")?;
                    match static_prop_name(key_node) {
                        Ok(k) if k == field => {
                            if let Some(g) = later_override {
                                return Ok(Some(Err(g)));
                            }
                            let val = ch.get("value")?;
                            return Ok(Some(self.trace_value_source(val)));
                        }
                        Ok(_) => {}
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                "shorthand_property_identifier" => {
                    if ch.text() == field {
                        if let Some(g) = later_override {
                            return Ok(Some(Err(g)));
                        }
                        return Ok(Some(self.trace_value_source(ch)));
                    }
                }
                "method_definition" => {
                    let name_node = ch.get("name")?;
                    match static_prop_name(name_node) {
                        Ok(k) if k == field => {
                            if is_accessor_method(ch) {
                                return Err(ch.gap("accessor", "plain data property"));
                            }
                            if let Some(g) = later_override {
                                return Ok(Some(Err(g)));
                            }
                            return Ok(Some(Ok(ch)));
                        }
                        Ok(_) => {}
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                "spread_element" => {
                    let spread_expr = ch.single()?;
                    match self.eval_expr(spread_expr, false) {
                        Ok(vs) => match self.project_value_set(vs, field, at) {
                            Ok(Some(res)) => {
                                return if let Some(g) = later_override {
                                    Ok(Some(Err(g)))
                                } else {
                                    Ok(Some(res))
                                };
                            }
                            Ok(None) => {}
                            Err(g) => {
                                if later_override.is_none() {
                                    later_override = Some(g);
                                }
                            }
                        },
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                _ => {
                    if later_override.is_none() {
                        later_override = Some(ch.gap("object_member", "static object property"));
                    }
                }
            }
        }
        if let Some(g) = later_override {
            Err(g)
        } else {
            Ok(None)
        }
    }

    fn project_array_literal(
        &mut self,
        arr: Site<'a>,
        field: &'a str,
        _at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        if field == "length" {
            return Ok(Some(Err(arr.gap("array_length", "computed array length scalar"))));
        }
        let Ok(want_idx) = field.parse::<usize>() else {
            return Ok(None);
        };
        let elems = arr.children();
        if elems.iter().any(|e| e.kind() == "spread_element") {
            return Err(arr.gap("array_spread", "non-spread array literal"));
        }
        match elems.get(want_idx) {
            Some(&elem) => Ok(Some(self.trace_value_source(elem))),
            None => Ok(None),
        }
    }

    fn trace_target_source(&mut self, target: Target<'a>) -> Expr<'a> {
        let vs = self.eval_target(target, false)?;
        self.collapse_value_source(vs)
    }

    fn trace_value_source(&mut self, expr: Site<'a>) -> Expr<'a> {
        let expr = unwrap_transparent(expr);
        match expr.kind() {
            "object" | "array" | "string" | "number" | "true" | "false" | "null" | "undefined"
            | "template_string" | "regex" => Ok(expr),
            k if is_fn_kind(k) => Ok(expr),
            "unary_expression" if parse_scalar_literal(expr).is_some() => Ok(expr),
            _ => {
                let vs = self.eval_expr(expr, false)?;
                self.collapse_value_source(vs)
            }
        }
    }

    fn collapse_value_source(&mut self, val: ValueSet<'a>) -> Expr<'a> {
        match val {
            ValueSet::Single(s) => Ok(s),
            ValueSet::Branches { at, arms } => {
                let mut uniq: Option<Site<'a>> = None;
                for arm in arms {
                    match arm {
                        Arm::ImplicitUndefined(u) => {
                            return Err(u.gap("branch", "defined value on all branches"));
                        }
                        Arm::Expr(s) => match uniq {
                            None => uniq = Some(s),
                            Some(prev) => {
                                if prev.file != s.file
                                    || prev.node.byte_range() != s.node.byte_range()
                                {
                                    return Err(at.gap(
                                        "branch",
                                        "single value provenance across branches",
                                    ));
                                }
                            }
                        },
                    }
                }
                uniq.ok_or_else(|| at.gap("branch", "at least one value provenance"))
            }
            ValueSet::Module { root, .. } => Ok(root),
        }
    }

    /// Classifies an arm (or a static sub-property path of an arm) into a conservative `ScalarVal`.
    /// Returns `ScalarVal::Unknown` on any ambiguity or budget exhaustion so guard refutation stays 100% sound.
    pub(crate) fn classify_arm_subpath(&mut self, arm: Arm<'a>, subpath: &[String]) -> ScalarVal<'a> {
        match arm {
            Arm::ImplicitUndefined(_) => {
                if subpath.is_empty() {
                    ScalarVal::Lit(ScalarLit::Undefined)
                } else {
                    ScalarVal::Unknown
                }
            }
            Arm::Expr(site) => {
                if subpath.is_empty() {
                    return self.classify_site_deep(site);
                }
                let Ok(mut cur_vs) = self.eval_expr(site, false) else {
                    return ScalarVal::Unknown;
                };
                for (idx, seg) in subpath.iter().enumerate() {
                    if idx + 1 == subpath.len() && seg == "length" {
                        if let ValueSet::Single(s0) = cur_vs {
                            let s = unwrap_transparent(s0);
                            if s.kind() == "array" {
                                return classify_array_literal_length(s);
                            }
                        }
                    }
                    // `project_value_set` expects `&'a str` for `field`; leak-free lookup via local slice
                    // is avoided by matching against AST node text inside `project_value_set_str`.
                    match self.project_value_set_str(cur_vs, seg.as_str(), site) {
                        Ok(Some(Ok(prop_site))) => {
                            if idx + 1 == subpath.len() {
                                return self.classify_site_deep(prop_site);
                            }
                            let Ok(next_vs) = self.eval_expr(prop_site, false) else {
                                return ScalarVal::Unknown;
                            };
                            cur_vs = next_vs;
                        }
                        Ok(None) => {
                            if !is_object_prototype_prop(seg.as_str()) {
                                return if idx + 1 == subpath.len() {
                                    ScalarVal::Lit(ScalarLit::Undefined)
                                } else {
                                    ScalarVal::Unknown
                                };
                            }
                            return ScalarVal::Unknown;
                        }
                        Ok(Some(Err(_))) | Err(_) => return ScalarVal::Unknown,
                    }
                }
                ScalarVal::Unknown
            }
        }
    }

    /// Lifetime-agnostic wrapper for `project_value_set` used during guard sub-property checks.
    fn project_value_set_str(
        &mut self,
        val: ValueSet<'a>,
        field: &str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        match val {
            ValueSet::Module { root, kind } => match kind {
                ModKind::Esm => {
                    let target = resolve_esm_export(self, root, field, at)?;
                    Ok(Some(self.trace_target_source(target)))
                }
                ModKind::Cjs => match binding::inspect_cjs_exports(root)? {
                    CjsExports::Whole(rhs) => {
                        let vs = self.eval_expr(rhs, false)?;
                        self.project_value_set_str(vs, field, at)
                    }
                    CjsExports::Props(map) => match map.get(field) {
                        Some(&rhs) => Ok(Some(self.trace_value_source(rhs))),
                        None => Ok(None),
                    },
                },
            },
            ValueSet::Single(s) => self.project_single_str(s, field, at),
            ValueSet::Branches { at: b_at, arms } => {
                let mut any_present = false;
                let mut any_absent = false;
                let mut any_unknown: Option<Gap<'a>> = None;
                let mut unique_src: Option<Site<'a>> = None;
                let mut multi_or_stopped: Option<Gap<'a>> = None;

                for arm in arms {
                    match arm {
                        Arm::ImplicitUndefined(u) => {
                            return Err(u.gap("nullish_receiver", "non-nullish receiver"));
                        }
                        Arm::Expr(s) => match self.project_single_str(s, field, at) {
                            Ok(Some(Ok(src_site))) => {
                                any_present = true;
                                match unique_src {
                                    None => unique_src = Some(src_site),
                                    Some(prev) => {
                                        if prev.file != src_site.file
                                            || prev.node.byte_range() != src_site.node.byte_range()
                                        {
                                            if multi_or_stopped.is_none() {
                                                multi_or_stopped = Some(b_at.gap(
                                                    "branch",
                                                    "single provenance across branches",
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(Some(Err(g))) => {
                                any_present = true;
                                if multi_or_stopped.is_none() {
                                    multi_or_stopped = Some(g);
                                }
                            }
                            Ok(None) => any_absent = true,
                            Err(g) => {
                                if any_unknown.is_none() {
                                    any_unknown = Some(g);
                                }
                            }
                        },
                    }
                }
                if let Some(g) = any_unknown {
                    return Err(g);
                }
                if any_present && any_absent {
                    return Err(b_at.gap("branch", "consistent property presence"));
                }
                if any_present {
                    if let Some(g) = multi_or_stopped {
                        return Ok(Some(Err(g)));
                    }
                    if let Some(src) = unique_src {
                        return Ok(Some(Ok(src)));
                    }
                    return Ok(Some(Err(b_at.gap("branch", "resolved property value"))));
                }
                Ok(None)
            }
        }
    }

    fn project_single_str(
        &mut self,
        site0: Site<'a>,
        field: &str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        let site = unwrap_transparent(site0);
        match site.kind() {
            "object" => self.project_object_literal_str(site, field, at),
            "array" => {
                if field == "length" {
                    return Ok(Some(Err(site.gap("array_length", "computed array length scalar"))));
                }
                let Ok(want_idx) = field.parse::<usize>() else {
                    return Ok(None);
                };
                let elems = site.children();
                if elems.iter().any(|e| e.kind() == "spread_element") {
                    return Err(site.gap("array_spread", "non-spread array literal"));
                }
                match elems.get(want_idx) {
                    Some(&elem) => Ok(Some(self.trace_value_source(elem))),
                    None => Ok(None),
                }
            }
            "call_expression" => {
                let args = site.get("arguments")?.children();
                let mut later_override: Option<Gap<'a>> = None;
                for &arg in args.iter().rev() {
                    match self.eval_expr(arg, false) {
                        Ok(vs) => match self.project_value_set_str(vs, field, at) {
                            Ok(Some(res)) => {
                                return if let Some(g) = later_override {
                                    Ok(Some(Err(g)))
                                } else {
                                    Ok(Some(res))
                                };
                            }
                            Ok(None) => {}
                            Err(g) => {
                                if later_override.is_none() {
                                    later_override = Some(g);
                                }
                            }
                        },
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                if let Some(g) = later_override {
                    Err(g)
                } else {
                    Ok(None)
                }
            }
            "null" | "undefined" => Err(site.gap("nullish_receiver", "non-nullish receiver")),
            "identifier" if site.text() == "undefined" => {
                Err(site.gap("nullish_receiver", "non-nullish receiver"))
            }
            _ => Err(site.gap("receiver", "object literal receiver")),
        }
    }

    fn project_object_literal_str(
        &mut self,
        obj: Site<'a>,
        field: &str,
        at: Site<'a>,
    ) -> ResultAt<'a, Option<Expr<'a>>> {
        let mut later_override: Option<Gap<'a>> = None;
        for ch in obj.children().into_iter().rev() {
            match ch.kind() {
                "pair" => {
                    let key_node = ch.get("key")?;
                    match static_prop_name(key_node) {
                        Ok(k) if k == field => {
                            if let Some(g) = later_override {
                                return Ok(Some(Err(g)));
                            }
                            let val = ch.get("value")?;
                            return Ok(Some(self.trace_value_source(val)));
                        }
                        Ok(_) => {}
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                "shorthand_property_identifier" => {
                    if ch.text() == field {
                        if let Some(g) = later_override {
                            return Ok(Some(Err(g)));
                        }
                        return Ok(Some(self.trace_value_source(ch)));
                    }
                }
                "method_definition" => {
                    let name_node = ch.get("name")?;
                    match static_prop_name(name_node) {
                        Ok(k) if k == field => {
                            if is_accessor_method(ch) {
                                return Err(ch.gap("accessor", "plain data property"));
                            }
                            if let Some(g) = later_override {
                                return Ok(Some(Err(g)));
                            }
                            return Ok(Some(Ok(ch)));
                        }
                        Ok(_) => {}
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                "spread_element" => {
                    let spread_expr = ch.single()?;
                    match self.eval_expr(spread_expr, false) {
                        Ok(vs) => match self.project_value_set_str(vs, field, at) {
                            Ok(Some(res)) => {
                                return if let Some(g) = later_override {
                                    Ok(Some(Err(g)))
                                } else {
                                    Ok(Some(res))
                                };
                            }
                            Ok(None) => {}
                            Err(g) => {
                                if later_override.is_none() {
                                    later_override = Some(g);
                                }
                            }
                        },
                        Err(g) => {
                            if later_override.is_none() {
                                later_override = Some(g);
                            }
                        }
                    }
                }
                _ => {
                    if later_override.is_none() {
                        later_override = Some(ch.gap("object_member", "static object property"));
                    }
                }
            }
        }
        if let Some(g) = later_override {
            Err(g)
        } else {
            Ok(None)
        }
    }

    fn classify_site_shallow(&self, site0: Site<'a>) -> ScalarVal<'a> {
        let s = unwrap_transparent(site0);
        if let Some(lit) = parse_scalar_literal(s) {
            return ScalarVal::Lit(lit);
        }
        match s.kind() {
            "object" => ScalarVal::Object(s),
            "array" => ScalarVal::Array(s),
            k if is_fn_kind(k) => ScalarVal::Function,
            "template_string" => {
                let has_non_empty_frag = s
                    .children()
                    .into_iter()
                    .any(|c| c.kind() == "string_fragment" && !c.text().is_empty());
                if has_non_empty_frag {
                    ScalarVal::NonEmptyTemplate
                } else {
                    ScalarVal::Unknown
                }
            }
            _ => ScalarVal::Unknown,
        }
    }

    fn classify_site_deep(&mut self, site0: Site<'a>) -> ScalarVal<'a> {
        let shallow = self.classify_site_shallow(site0);
        if !matches!(shallow, ScalarVal::Unknown) {
            return shallow;
        }
        let Ok(vs) = self.eval_expr(site0, false) else {
            return ScalarVal::Unknown;
        };
        match vs {
            ValueSet::Single(resolved) => self.classify_site_shallow(resolved),
            ValueSet::Branches { arms, .. } => {
                let mut common_lit: Option<ScalarLit> = None;
                for arm in arms {
                    let sv = match arm {
                        Arm::ImplicitUndefined(_) => ScalarVal::Lit(ScalarLit::Undefined),
                        Arm::Expr(s) => self.classify_site_shallow(s),
                    };
                    match sv {
                        ScalarVal::Lit(lit) => match &common_lit {
                            None => common_lit = Some(lit),
                            Some(prev) if prev == &lit => {}
                            Some(_) => return ScalarVal::Unknown,
                        },
                        _ => return ScalarVal::Unknown,
                    }
                }
                common_lit.map_or(ScalarVal::Unknown, ScalarVal::Lit)
            }
            ValueSet::Module { .. } => ScalarVal::Unknown,
        }
    }
}

fn arms_to_valueset<'a>(arms: Vec<Arm<'a>>, at: Site<'a>) -> ValueSet<'a> {
    if arms.len() == 1 {
        if let Arm::Expr(s) = arms[0] {
            return ValueSet::Single(s);
        }
    }
    ValueSet::Branches { at, arms }
}

fn is_definitely_non_undefined(s0: Site<'_>) -> bool {
    let s = unwrap_transparent(s0);
    if let Some(lit) = parse_scalar_literal(s) {
        return !matches!(lit, ScalarLit::Undefined);
    }
    matches!(s.kind(), "object" | "array" | "template_string" | "regex") || is_fn_kind(s.kind())
}

fn static_truthiness(cond: Site<'_>) -> Option<bool> {
    let s = unwrap_transparent(cond);
    if let Some(lit) = parse_scalar_literal(s) {
        return Some(!is_lit_falsy(&lit));
    }
    match s.kind() {
        "object" | "array" | "regex" => Some(true),
        k if is_fn_kind(k) => Some(true),
        _ => None,
    }
}

fn classify_array_literal_length<'a>(arr: Site<'a>) -> ScalarVal<'a> {
    let elems = arr.children();
    if elems.iter().any(|e| e.kind() == "spread_element") {
        return ScalarVal::Unknown;
    }
    let mut c = arr.node.walk();
    let mut comma_count = 0usize;
    for ch in arr.node.children(&mut c) {
        if !ch.is_named() && &arr.src[ch.byte_range()] == "," {
            comma_count += 1;
        }
    }
    let n = elems.len();
    let sparse = if n == 0 {
        comma_count > 0
    } else {
        comma_count != n - 1 && comma_count != n
    };
    if sparse {
        return ScalarVal::Unknown;
    }
    ScalarVal::Lit(ScalarLit::Num(n.to_string()))
}

fn is_object_prototype_prop(name: &str) -> bool {
    matches!(
        name,
        "toString"
            | "valueOf"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "constructor"
            | "__proto__"
    )
}

pub(crate) fn is_write_target(site: Site<'_>) -> bool {
    let Some(p) = site.node.parent() else {
        return false;
    };
    match p.kind() {
        "assignment_expression" | "augmented_assignment_expression" => {
            p.child_by_field_name("left").is_some_and(|l| l.id() == site.node.id())
        }
        "update_expression" => true,
        "unary_expression" => {
            let op = p
                .child_by_field_name("operator")
                .map(|o| &site.src[o.byte_range()])
                .unwrap_or("");
            op == "delete"
        }
        _ => false,
    }
}

fn enclosing_object_pattern_for_prop<'a>(prop: Site<'a>) -> Expr<'a> {
    let mut cur = prop.node.parent();
    while let Some(n) = cur {
        if n.kind() == "object_pattern" {
            return Ok(prop.with(n));
        }
        if n.kind() != "pair_pattern" && n.kind() != "object_assignment_pattern" {
            break;
        }
        cur = n.parent();
    }
    Err(prop.gap("destructure", "enclosing object_pattern"))
}

fn contains_nested_object_pattern(s: Site<'_>) -> bool {
    match s.kind() {
        "object_pattern" => true,
        "assignment_pattern" => s
            .field("left")
            .is_some_and(contains_nested_object_pattern),
        _ => false,
    }
}

fn is_async_fn(fn_site: Site<'_>) -> bool {
    let mut c = fn_site.node.walk();
    let found = fn_site
        .node
        .children(&mut c)
        .any(|n| !n.is_named() && &fn_site.src[n.byte_range()] == "async");
    found
}

fn is_generator_fn(fn_site: Site<'_>) -> bool {
    matches!(
        fn_site.kind(),
        "generator_function" | "generator_function_declaration"
    )
}

fn is_accessor_method(method_site: Site<'_>) -> bool {
    let mut c = method_site.node.walk();
    let found = method_site
        .node
        .children(&mut c)
        .any(|n| !n.is_named() && matches!(&method_site.src[n.byte_range()], "get" | "set"));
    found
}

/// Returns true if `stmt` unconditionally transfers control out of its enclosing block
/// (`return`, `throw`, `break`, `continue`), so following sibling statements cannot be reached.
pub(crate) fn stmt_definitely_exits(stmt: Site<'_>) -> bool {
    match stmt.kind() {
        "return_statement" | "throw_statement" | "break_statement" | "continue_statement" => true,
        "statement_block" => {
            for ch in stmt.children() {
                if stmt_definitely_exits(ch) {
                    return true;
                }
            }
            false
        }
        "if_statement" => {
            let Some(cons) = stmt.field("consequence") else {
                return false;
            };
            let Some(alt0) = stmt.field("alternative") else {
                return false;
            };
            let alt = if alt0.kind() == "else_clause" {
                alt0.single().unwrap_or(alt0)
            } else {
                alt0
            };
            stmt_definitely_exits(cons) && stmt_definitely_exits(alt)
        }
        "try_statement" => {
            if let Some(fin) = stmt.field("finalizer") {
                if stmt_definitely_exits(fin) {
                    return true;
                }
            }
            let body_exits = stmt.field("body").is_some_and(stmt_definitely_exits);
            if !body_exits {
                return false;
            }
            match stmt.field("handler") {
                Some(h) => h.field("body").is_some_and(stmt_definitely_exits),
                None => true,
            }
        }
        "labeled_statement" => stmt.field("body").is_some_and(stmt_definitely_exits),
        _ => false,
    }
}

fn collect_block_returns<'a>(block: Site<'a>) -> BlockReturns<'a> {
    let mut out = BlockReturns {
        exprs: Vec::new(),
        falls_through: true,
        unsupported: None,
    };
    for stmt in block.children() {
        if !out.falls_through || out.unsupported.is_some() {
            break;
        }
        collect_stmt_returns(stmt, &mut out);
    }
    out
}

fn collect_stmt_returns<'a>(stmt: Site<'a>, out: &mut BlockReturns<'a>) {
    if !out.falls_through || out.unsupported.is_some() {
        return;
    }
    match stmt.kind() {
        "return_statement" => {
            let expr = stmt.children().into_iter().next();
            out.exprs.push(expr);
            out.falls_through = false;
        }
        "throw_statement" => {
            out.falls_through = false;
        }
        "statement_block" => {
            let sub = collect_block_returns(stmt);
            out.exprs.extend(sub.exprs);
            if out.unsupported.is_none() {
                out.unsupported = sub.unsupported;
            }
            if !sub.falls_through {
                out.falls_through = false;
            }
        }
        "if_statement" => {
            let Some(cons) = stmt.field("consequence") else {
                return;
            };
            let mut c_out = BlockReturns {
                exprs: Vec::new(),
                falls_through: true,
                unsupported: None,
            };
            collect_stmt_returns(cons, &mut c_out);
            out.exprs.extend(c_out.exprs);
            if out.unsupported.is_none() {
                out.unsupported = c_out.unsupported;
            }
            if let Some(alt0) = stmt.field("alternative") {
                let alt = if alt0.kind() == "else_clause" {
                    alt0.single().unwrap_or(alt0)
                } else {
                    alt0
                };
                let mut a_out = BlockReturns {
                    exprs: Vec::new(),
                    falls_through: true,
                    unsupported: None,
                };
                collect_stmt_returns(alt, &mut a_out);
                out.exprs.extend(a_out.exprs);
                if out.unsupported.is_none() {
                    out.unsupported = a_out.unsupported;
                }
                if !c_out.falls_through && !a_out.falls_through {
                    out.falls_through = false;
                }
            }
        }
        "switch_statement" => {
            let Some(body) = stmt.field("body") else {
                return;
            };
            let mut has_default = false;
            let mut any_case_breaks_or_falls = false;
            let mut prev_fell_through = false;
            for clause in body.children() {
                let kind = clause.kind();
                if kind != "switch_case" && kind != "switch_default" {
                    continue;
                }
                if kind == "switch_default" {
                    has_default = true;
                }
                let mut clause_out = BlockReturns {
                    exprs: Vec::new(),
                    falls_through: true,
                    unsupported: None,
                };
                let mut hit_break = false;
                for ch in clause.children() {
                    if clause.field("value").is_some_and(|v| v.node.id() == ch.node.id()) {
                        continue;
                    }
                    if ch.kind() == "break_statement" {
                        hit_break = true;
                        break;
                    }
                    if contains_unscoped_break(ch) {
                        hit_break = true;
                    }
                    collect_stmt_returns(ch, &mut clause_out);
                    if !clause_out.falls_through || clause_out.unsupported.is_some() {
                        break;
                    }
                }
                out.exprs.extend(clause_out.exprs);
                if out.unsupported.is_none() {
                    out.unsupported = clause_out.unsupported;
                }
                if hit_break {
                    any_case_breaks_or_falls = true;
                    prev_fell_through = false;
                } else {
                    prev_fell_through = clause_out.falls_through;
                }
            }
            if prev_fell_through {
                any_case_breaks_or_falls = true;
            }
            if has_default && !any_case_breaks_or_falls {
                out.falls_through = false;
            }
        }
        "try_statement" => {
            if let Some(body) = stmt.field("body") {
                let b = collect_block_returns(body);
                out.exprs.extend(b.exprs);
                if out.unsupported.is_none() {
                    out.unsupported = b.unsupported;
                }
                let mut all_exit = !b.falls_through;
                if let Some(handler) = stmt.field("handler") {
                    if let Some(hb) = handler.field("body") {
                        let h = collect_block_returns(hb);
                        out.exprs.extend(h.exprs);
                        if out.unsupported.is_none() {
                            out.unsupported = h.unsupported;
                        }
                        all_exit = all_exit && !h.falls_through;
                    }
                }
                if let Some(fin) = stmt.field("finalizer") {
                    let f = collect_block_returns(fin);
                    if !f.exprs.is_empty() {
                        out.unsupported = Some(fin.gap("finally_return", "no return in finally"));
                        return;
                    }
                    if !f.falls_through {
                        all_exit = true;
                    }
                }
                if all_exit {
                    out.falls_through = false;
                }
            }
        }
        "for_statement" | "for_in_statement" | "while_statement" | "do_statement" => {
            if let Some(body) = stmt.field("body") {
                let mut l_out = BlockReturns {
                    exprs: Vec::new(),
                    falls_through: true,
                    unsupported: None,
                };
                collect_stmt_returns(body, &mut l_out);
                out.exprs.extend(l_out.exprs);
                if out.unsupported.is_none() {
                    out.unsupported = l_out.unsupported;
                }
            }
        }
        "labeled_statement" => {
            if let Some(body) = stmt.field("body") {
                collect_stmt_returns(body, out);
            }
        }
        "lexical_declaration"
        | "variable_declaration"
        | "expression_statement"
        | "empty_statement"
        | "function_declaration"
        | "class_declaration"
        | "type_alias_declaration"
        | "interface_declaration"
        | "debugger_statement" => {}
        _ => {}
    }
}

fn contains_unscoped_break(s: Site<'_>) -> bool {
    match s.kind() {
        "break_statement" => true,
        "for_statement" | "for_in_statement" | "while_statement" | "do_statement"
        | "switch_statement" => false,
        k if is_fn_kind(k) => false,
        _ => s.children().into_iter().any(contains_unscoped_break),
    }
}
