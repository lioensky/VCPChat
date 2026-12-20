//! Demand-driven dominating guard back-projection & 100% sound candidate-branch refutation.
//!
//! Instead of building a whole-program forward CFG/SSA, we walk outward from a variable's consumption
//! site up to its enclosing function boundary, extracting predicates that MUST hold whenever execution
//! reaches that AST node:
//! 1. Enclosing conditional branches (`if`, `?:`, `&&`, `||`, `while`).
//! 2. Preceding sibling early-exit `if` statements in the same block whose exit arm never falls through
//!    (`return`, `throw`, `break`, `continue`).
//! 3. De Morgan propositional decomposition (`!`, `Boolean()`, `&&`, `||`, `===`/`!==`/`==`/`!=`, `typeof`, `in`, `Array.isArray`).
//!
//! Candidate arms are pruned ONLY when definitely refuted by a static contradiction; unknown/dynamic
//! properties are conservatively kept (preserving 0 false positives).

use super::binding::{
    extract_plain_string, is_fn_kind, is_unshadowed_ident, resolve_lexical_anchor,
    static_index_literal, static_prop_name, unwrap_transparent, BindingAnchor,
};
use super::solve::{stmt_definitely_exits, Arm, ScalarVal};
use super::*;

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ScalarLit {
    Null,
    Undefined,
    Bool(bool),
    Num(String),
    Str(String),
}

#[derive(Clone, Debug)]
pub(crate) enum Predicate {
    Truthy,
    Falsy,
    NotNull,
    NotUndefined,
    EqualsLit(ScalarLit),
    NotEqualsLit(ScalarLit),
    TypeOf { eq: bool, tag: String },
    HasProp(String),
    LacksProp(String),
    IsArray(bool),
}

#[derive(Clone, Debug)]
pub(crate) struct GuardRule {
    /// Sub-property path relative to the target `BindingAnchor` (empty `[]` means the variable itself).
    pub subpath: Vec<String>,
    pub pred: Predicate,
}

/// Collects all dominating guard rules for `target` at `use_site` within the innermost enclosing function.
pub(crate) fn collect_guards_for_anchor<'a>(
    q: &Query<'a, '_>,
    use_site: Site<'a>,
    target: BindingAnchor<'a>,
) -> Vec<GuardRule> {
    let mut raw_conds: Vec<(Site<'a>, bool)> = Vec::new();
    let mut child_node = use_site.node;
    let mut cur_parent = child_node.parent();

    while let Some(p_node) = cur_parent {
        if is_fn_kind(p_node.kind()) {
            break;
        }
        let parent = use_site.with(p_node);
        match parent.kind() {
            "if_statement" => {
                if let Some(cond) = parent.field("condition") {
                    if parent
                        .field("consequence")
                        .is_some_and(|c| c.node.id() == child_node.id())
                    {
                        raw_conds.push((cond, true));
                    } else if parent
                        .field("alternative")
                        .is_some_and(|a| a.node.id() == child_node.id())
                    {
                        raw_conds.push((cond, false));
                    }
                }
            }
            "ternary_expression" => {
                if let Some(cond) = parent.field("condition") {
                    if parent
                        .field("consequence")
                        .is_some_and(|c| c.node.id() == child_node.id())
                    {
                        raw_conds.push((cond, true));
                    } else if parent
                        .field("alternative")
                        .is_some_and(|a| a.node.id() == child_node.id())
                    {
                        raw_conds.push((cond, false));
                    }
                }
            }
            "binary_expression" => {
                let op = parent
                    .node
                    .child_by_field_name("operator")
                    .map(|o| &parent.src[o.byte_range()])
                    .unwrap_or("");
                if matches!(op, "&&" | "||") {
                    if let (Some(left), Some(right)) =
                        (parent.field("left"), parent.field("right"))
                    {
                        if right.node.id() == child_node.id() {
                            raw_conds.push((left, op == "&&"));
                        }
                    }
                }
            }
            "while_statement" => {
                if let (Some(cond), Some(body)) =
                    (parent.field("condition"), parent.field("body"))
                {
                    if body.node.id() == child_node.id() {
                        raw_conds.push((cond, true));
                    }
                }
            }
            "statement_block" | "program" | "switch_case" | "switch_default" => {
                for sibling in parent.children() {
                    if sibling.node.id() == child_node.id() {
                        break;
                    }
                    if sibling.kind() == "if_statement" {
                        if let (Some(cond), Some(cons)) =
                            (sibling.field("condition"), sibling.field("consequence"))
                        {
                            let then_exits = stmt_definitely_exits(cons);
                            let alt_opt = sibling.field("alternative").map(|a| {
                                if a.kind() == "else_clause" {
                                    a.single().unwrap_or(a)
                                } else {
                                    a
                                }
                            });
                            let else_exits = alt_opt.is_some_and(stmt_definitely_exits);
                            if then_exits && !else_exits {
                                raw_conds.push((cond, false));
                            } else if !then_exits && else_exits {
                                raw_conds.push((cond, true));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        child_node = p_node;
        cur_parent = p_node.parent();
    }

    let mut rules = Vec::new();
    for (cond, polarity) in raw_conds {
        decompose_condition(q, cond, polarity, target, &mut rules, 0);
    }
    rules
}

fn decompose_condition<'a>(
    q: &Query<'a, '_>,
    expr0: Site<'a>,
    polarity: bool,
    target: BindingAnchor<'a>,
    out: &mut Vec<GuardRule>,
    depth: u8,
) {
    if depth > 12 {
        return;
    }
    let expr = unwrap_transparent(expr0);

    // 1. Unary `!inner`
    if expr.kind() == "unary_expression" {
        let op = expr
            .node
            .child_by_field_name("operator")
            .map(|o| &expr.src[o.byte_range()])
            .unwrap_or("");
        if op == "!" {
            if let Some(arg) = expr.field("argument") {
                decompose_condition(q, arg, !polarity, target, out, depth + 1);
                return;
            }
        }
    }

    // 2. `Boolean(inner)` or `Array.isArray(subj)`
    if expr.kind() == "call_expression" {
        if let (Some(callee), Some(args)) = (expr.field("function"), expr.field("arguments")) {
            let callee_u = unwrap_transparent(callee);
            let arg_list = args.children();
            if callee_u.kind() == "identifier"
                && callee_u.text() == "Boolean"
                && is_unshadowed_ident(callee_u, "Boolean")
            {
                if let Some(&first) = arg_list.first() {
                    decompose_condition(q, first, polarity, target, out, depth + 1);
                    return;
                }
            }
            if callee_u.kind() == "member_expression" {
                if let (Some(o), Some(p)) = (callee_u.field("object"), callee_u.field("property"))
                {
                    if o.kind() == "identifier"
                        && o.text() == "Array"
                        && p.text() == "isArray"
                        && is_unshadowed_ident(o, "Array")
                    {
                        if let Some(&first) = arg_list.first() {
                            if let Some(subpath) = extract_subject_path(q, first, target) {
                                out.push(GuardRule {
                                    subpath,
                                    pred: Predicate::IsArray(polarity),
                                });
                                return;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Binary logical / comparison / `in`
    if expr.kind() == "binary_expression" {
        let op = expr
            .node
            .child_by_field_name("operator")
            .map(|o| &expr.src[o.byte_range()])
            .unwrap_or("");
        let (Some(left), Some(right)) = (expr.field("left"), expr.field("right")) else {
            return;
        };

        if op == "&&" && polarity {
            decompose_condition(q, left, true, target, out, depth + 1);
            decompose_condition(q, right, true, target, out, depth + 1);
            return;
        }
        if op == "||" && !polarity {
            decompose_condition(q, left, false, target, out, depth + 1);
            decompose_condition(q, right, false, target, out, depth + 1);
            return;
        }

        if op == "in" {
            if let Some(prop) = extract_plain_string(left) {
                if let Some(subpath) = extract_subject_path(q, right, target) {
                    out.push(GuardRule {
                        subpath,
                        pred: if polarity {
                            Predicate::HasProp(prop.to_string())
                        } else {
                            Predicate::LacksProp(prop.to_string())
                        },
                    });
                    return;
                }
            }
        }

        if matches!(op, "===" | "!==" | "==" | "!=") {
            let is_strict = matches!(op, "===" | "!==");
            let is_eq_op = matches!(op, "===" | "==");
            let effective_eq = if polarity { is_eq_op } else { !is_eq_op };

            // `typeof subj === "tag"`
            if let Some((subj, tag)) =
                match_typeof_cmp(left, right).or_else(|| match_typeof_cmp(right, left))
            {
                if let Some(subpath) = extract_subject_path(q, subj, target) {
                    out.push(GuardRule {
                        subpath,
                        pred: Predicate::TypeOf {
                            eq: effective_eq,
                            tag: tag.to_string(),
                        },
                    });
                    return;
                }
            }

            // `subj === lit` / `lit === subj`
            if let Some((subj, lit)) =
                match_lit_cmp(left, right).or_else(|| match_lit_cmp(right, left))
            {
                if let Some(subpath) = extract_subject_path(q, subj, target) {
                    if !is_strict && matches!(lit, ScalarLit::Null | ScalarLit::Undefined) {
                        if !effective_eq {
                            out.push(GuardRule {
                                subpath: subpath.clone(),
                                pred: Predicate::NotNull,
                            });
                            out.push(GuardRule {
                                subpath,
                                pred: Predicate::NotUndefined,
                            });
                        } else {
                            // `x == null` means null OR undefined; we don't emit a single exact lit,
                            // instead `Falsy` safely refutes all plain object/truthy arms!
                            out.push(GuardRule {
                                subpath,
                                pred: Predicate::Falsy,
                            });
                        }
                        return;
                    }
                    if is_strict {
                        let pred = match (&lit, effective_eq) {
                            (ScalarLit::Null, false) => Predicate::NotNull,
                            (ScalarLit::Undefined, false) => Predicate::NotUndefined,
                            (_, true) => Predicate::EqualsLit(lit),
                            (_, false) => Predicate::NotEqualsLit(lit),
                        };
                        out.push(GuardRule { subpath, pred });
                        return;
                    }
                }
            }
        }
    }

    // 4. Direct truthiness / falsiness of `subj` or `subj.a.b`
    if let Some(subpath) = extract_subject_path(q, expr, target) {
        out.push(GuardRule {
            subpath,
            pred: if polarity {
                Predicate::Truthy
            } else {
                Predicate::Falsy
            },
        });
    }
}

fn match_typeof_cmp<'a>(a: Site<'a>, b: Site<'a>) -> Option<(Site<'a>, &'a str)> {
    let a = unwrap_transparent(a);
    if a.kind() != "unary_expression" {
        return None;
    }
    let op = a
        .node
        .child_by_field_name("operator")
        .map(|o| &a.src[o.byte_range()])
        .unwrap_or("");
    if op != "typeof" {
        return None;
    }
    let arg = a.field("argument")?;
    let tag = extract_plain_string(b)?;
    Some((arg, tag))
}

fn match_lit_cmp<'a>(a: Site<'a>, b: Site<'a>) -> Option<(Site<'a>, ScalarLit)> {
    let lit = parse_scalar_literal(b)?;
    Some((a, lit))
}

pub(crate) fn parse_scalar_literal(s0: Site<'_>) -> Option<ScalarLit> {
    let s = unwrap_transparent(s0);
    match s.kind() {
        "null" => Some(ScalarLit::Null),
        "undefined" => Some(ScalarLit::Undefined),
        "identifier" if s.text() == "undefined" && is_unshadowed_ident(s, "undefined") => {
            Some(ScalarLit::Undefined)
        }
        "true" => Some(ScalarLit::Bool(true)),
        "false" => Some(ScalarLit::Bool(false)),
        "number" => normalize_num_text(s.text()).map(ScalarLit::Num),
        "string" => extract_plain_string(s).map(|v| ScalarLit::Str(v.to_string())),
        "unary_expression" => {
            let op = s
                .node
                .child_by_field_name("operator")
                .map(|o| &s.src[o.byte_range()])
                .unwrap_or("");
            let arg = unwrap_transparent(s.field("argument")?);
            if (op == "-" || op == "+") && arg.kind() == "number" {
                let n = normalize_num_text(arg.text())?;
                if op == "+" || n == "0" {
                    Some(ScalarLit::Num(n))
                } else if let Some(stripped) = n.strip_prefix('-') {
                    Some(ScalarLit::Num(stripped.to_string()))
                } else {
                    Some(ScalarLit::Num(format!("-{n}")))
                }
            } else if op == "void" {
                Some(ScalarLit::Undefined)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(crate) fn normalize_num_text(raw: &str) -> Option<String> {
    let clean: String = raw.chars().filter(|&c| c != '_').collect();
    if clean.ends_with('n') || clean.ends_with('N') {
        return None;
    }
    let val: f64 = if let Some(hex) = clean.strip_prefix("0x").or_else(|| clean.strip_prefix("0X")) {
        u128::from_str_radix(hex, 16).ok()? as f64
    } else if let Some(bin) = clean.strip_prefix("0b").or_else(|| clean.strip_prefix("0B")) {
        u128::from_str_radix(bin, 2).ok()? as f64
    } else if let Some(oct) = clean.strip_prefix("0o").or_else(|| clean.strip_prefix("0O")) {
        u128::from_str_radix(oct, 8).ok()? as f64
    } else {
        clean.parse::<f64>().ok()?
    };
    if !val.is_finite() {
        return None;
    }
    if val == 0.0 {
        Some("0".to_string())
    } else if val.fract() == 0.0 && val.abs() < 9_007_199_254_740_991.0 {
        Some(format!("{:.0}", val))
    } else {
        Some(format!("{}", val))
    }
}

fn extract_subject_path<'a>(
    q: &Query<'a, '_>,
    expr0: Site<'a>,
    target: BindingAnchor<'a>,
) -> Option<Vec<String>> {
    let mut cur = unwrap_transparent(expr0);
    let mut rev_props: Vec<String> = Vec::new();
    loop {
        match cur.kind() {
            "identifier" => {
                let anchor = resolve_lexical_anchor(q, cur)?;
                if anchor == target {
                    rev_props.reverse();
                    return Some(rev_props);
                }
                return None;
            }
            "member_expression" => {
                // Note: if the guard itself uses optional chaining `x?.action === 'compact'`,
                // `x == null` evaluates to `undefined === 'compact'` (false), so when true it STILL
                // guarantees `x` is non-nullish and `x.action === 'compact'`; when false (`!==`)
                // we remain sound because `extract_subject_path` still identifies `x.action` (whose
                // value on a null receiver is `undefined`).
                let prop = cur.field("property")?;
                let name = static_prop_name(prop).ok()?;
                rev_props.push(name.to_string());
                cur = unwrap_transparent(cur.field("object")?);
            }
            "subscript_expression" => {
                let idx = cur.field("index")?;
                let name = static_index_literal(idx).ok()?;
                rev_props.push(name.to_string());
                cur = unwrap_transparent(cur.field("object")?);
            }
            _ => return None,
        }
        if rev_props.len() > 4 {
            return None;
        }
    }
}

/// Filters candidate arms against dominating `guards`, pruning ONLY arms proven unreachable.
pub(crate) fn prune_arms_with_guards<'a>(
    q: &mut Query<'a, '_>,
    arms: Vec<Arm<'a>>,
    guards: &[GuardRule],
    at: Site<'a>,
) -> ResultAt<'a, Vec<Arm<'a>>> {
    if guards.is_empty() || arms.is_empty() || q.guard_depth >= 2 {
        return Ok(arms);
    }

    q.guard_depth += 1;
    let mut kept = Vec::with_capacity(arms.len());
    for arm in arms {
        if is_arm_definitely_refuted(q, arm, guards) {
            q.guard_pruned += 1;
        } else {
            kept.push(arm);
        }
    }
    q.guard_depth -= 1;

    if kept.is_empty() {
        return Err(at.gap(
            "unreachable_branch",
            "reachable execution path under active dominating guards",
        ));
    }
    Ok(kept)
}

fn is_arm_definitely_refuted<'a>(
    q: &mut Query<'a, '_>,
    arm: Arm<'a>,
    guards: &[GuardRule],
) -> bool {
    for rule in guards {
        let val = q.classify_arm_subpath(arm, &rule.subpath);
        if predicate_refutes_value(&rule.pred, &val) {
            return true;
        }
    }
    false
}

fn predicate_refutes_value(pred: &Predicate, val: &ScalarVal<'_>) -> bool {
    match val {
        ScalarVal::Unknown => false,
        ScalarVal::Lit(lit) => match pred {
            Predicate::Truthy => is_lit_falsy(lit),
            Predicate::Falsy => !is_lit_falsy(lit),
            Predicate::NotNull => matches!(lit, ScalarLit::Null),
            Predicate::NotUndefined => matches!(lit, ScalarLit::Undefined),
            Predicate::EqualsLit(want) => lit != want,
            Predicate::NotEqualsLit(unwanted) => lit == unwanted,
            Predicate::TypeOf { eq, tag } => {
                let actual = lit_typeof(lit);
                if *eq {
                    actual != tag
                } else {
                    actual == tag
                }
            }
            Predicate::HasProp(_) => true,
            Predicate::LacksProp(_) => false,
            Predicate::IsArray(want_arr) => *want_arr,
        },
        ScalarVal::Object(obj_site) => match pred {
            Predicate::Truthy | Predicate::NotNull | Predicate::NotUndefined => false,
            Predicate::Falsy => true,
            Predicate::EqualsLit(_) => true,
            Predicate::NotEqualsLit(_) => false,
            Predicate::TypeOf { eq, tag } => {
                if *eq {
                    tag != "object"
                } else {
                    tag == "object"
                }
            }
            Predicate::IsArray(want_arr) => *want_arr,
            Predicate::HasProp(p) => object_definitely_lacks_prop(*obj_site, p),
            Predicate::LacksProp(p) => object_definitely_has_prop(*obj_site, p),
        },
        ScalarVal::Array(_) => match pred {
            Predicate::Truthy | Predicate::NotNull | Predicate::NotUndefined => false,
            Predicate::Falsy => true,
            Predicate::EqualsLit(_) => true,
            Predicate::NotEqualsLit(_) => false,
            Predicate::TypeOf { eq, tag } => {
                if *eq {
                    tag != "object"
                } else {
                    tag == "object"
                }
            }
            Predicate::IsArray(want_arr) => !*want_arr,
            Predicate::HasProp(_) | Predicate::LacksProp(_) => false,
        },
        ScalarVal::Function => match pred {
            Predicate::Truthy | Predicate::NotNull | Predicate::NotUndefined => false,
            Predicate::Falsy => true,
            Predicate::EqualsLit(_) => true,
            Predicate::NotEqualsLit(_) => false,
            Predicate::TypeOf { eq, tag } => {
                if *eq {
                    tag != "function"
                } else {
                    tag == "function"
                }
            }
            Predicate::IsArray(want_arr) => *want_arr,
            Predicate::HasProp(_) | Predicate::LacksProp(_) => false,
        },
        ScalarVal::NonEmptyTemplate => match pred {
            Predicate::Truthy | Predicate::NotNull | Predicate::NotUndefined => false,
            Predicate::Falsy => true,
            Predicate::TypeOf { eq, tag } => {
                if *eq {
                    tag != "string"
                } else {
                    tag == "string"
                }
            }
            Predicate::IsArray(want_arr) => *want_arr,
            _ => false,
        },
    }
}

pub(crate) fn is_lit_falsy(lit: &ScalarLit) -> bool {
    match lit {
        ScalarLit::Null | ScalarLit::Undefined | ScalarLit::Bool(false) => true,
        ScalarLit::Num(n) => n == "0" || n == "NaN",
        ScalarLit::Str(s) => s.is_empty(),
        ScalarLit::Bool(true) => false,
    }
}

pub(crate) fn is_lit_nullish(lit: &ScalarLit) -> bool {
    matches!(lit, ScalarLit::Null | ScalarLit::Undefined)
}

fn lit_typeof(lit: &ScalarLit) -> &'static str {
    match lit {
        ScalarLit::Null => "object", // JS `typeof null === "object"`
        ScalarLit::Undefined => "undefined",
        ScalarLit::Bool(_) => "boolean",
        ScalarLit::Num(_) => "number",
        ScalarLit::Str(_) => "string",
    }
}

fn object_definitely_has_prop(obj: Site<'_>, want: &str) -> bool {
    if want == "__proto__" {
        return false;
    }
    for prop in obj.children().into_iter().rev() {
        match prop.kind() {
            "pair" => {
                if let Some(k) = prop.field("key") {
                    match static_prop_name(k) {
                        Ok("__proto__") => return false,
                        Ok(name) if name == want => return true,
                        _ => {}
                    }
                }
            }
            "shorthand_property_identifier" => {
                if prop.text() == want {
                    return true;
                }
            }
            "method_definition" => {
                if let Some(k) = prop.field("name") {
                    if static_prop_name(k).ok() == Some(want) {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    false
}

fn object_definitely_lacks_prop(obj: Site<'_>, want: &str) -> bool {
    if matches!(
        want,
        "toString"
            | "valueOf"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "constructor"
            | "__proto__"
    ) {
        return false;
    }
    for prop in obj.children() {
        match prop.kind() {
            "spread_element" => return false,
            "pair" => {
                let Some(k) = prop.field("key") else {
                    return false;
                };
                match static_prop_name(k) {
                    Ok("__proto__") => return false,
                    Ok(name) if name == want => return false,
                    Ok(_) => {}
                    Err(_) => return false,
                }
            }
            "shorthand_property_identifier" => {
                if prop.text() == want {
                    return false;
                }
            }
            "method_definition" => {
                let Some(k) = prop.field("name") else {
                    return false;
                };
                match static_prop_name(k) {
                    Ok(name) if name == want => return false,
                    Ok(_) => {}
                    Err(_) => return false,
                }
            }
            _ => return false,
        }
    }
    true
}
