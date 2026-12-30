use std::collections::{BTreeMap, HashSet};

use tree_sitter::Node;

use super::*;

#[derive(Clone)]
pub(crate) enum ModKind {
    Esm,
    Cjs,
}

#[derive(Clone)]
pub(crate) enum Target<'a> {
    Value(Site<'a>),
    Project {
        base: Box<Target<'a>>,
        field: &'a str,
        at: Site<'a>,
    },
    Module {
        root: Site<'a>,
        kind: ModKind,
    },
}

/// Immutable lexical declaration identity `(file, decl_pattern_node_id, lexical_frame)`
/// used by `guard.rs` to match dominating predicates across variable aliases without shadowing confusion.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct BindingAnchor<'a> {
    pub file: &'a str,
    pub decl_id: usize,
    pub frame: usize,
}

pub(crate) fn is_fn_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "function"
            | "generator_function"
            | "arrow_function"
            | "method_definition"
    )
}

/// Peels parentheses and TypeScript compile-time type wrappers that preserve runtime identity.
pub(crate) fn unwrap_transparent<'a>(mut s: Site<'a>) -> Site<'a> {
    use crate::ast_util::{unwrap_step, UnwrapFlags, UnwrapPick};
    loop {
        let Some(pick) = unwrap_step(s.kind(), UnwrapFlags::TRANSPARENT) else {
            break;
        };
        let next = match pick {
            UnwrapPick::SingleNamed => s.single().ok(),
            UnwrapPick::FirstNamed | UnwrapPick::ValueFieldOrFirst => {
                s.children().into_iter().next()
            }
            UnwrapPick::LastNamed => s.children().into_iter().last(),
        };
        match next {
            Some(inner) => s = inner,
            None => break,
        }
    }
    s
}

pub(crate) fn static_prop_name<'a>(key: Site<'a>) -> ResultAt<'a, &'a str> {
    match key.kind() {
        "property_identifier"
        | "identifier"
        | "shorthand_property_identifier"
        | "shorthand_property_identifier_pattern"
        | "number" => Ok(key.text()),
        "string" => extract_plain_string(key)
            .ok_or_else(|| key.gap("escaped_key", "plain unescaped string property key")),
        "computed_property_name" => {
            let inner = unwrap_transparent(key.single()?);
            static_index_literal(inner)
        }
        _ => Err(key.gap("computed_key", "static property name")),
    }
}

pub(crate) fn static_index_literal<'a>(idx: Site<'a>) -> ResultAt<'a, &'a str> {
    let idx = unwrap_transparent(idx);
    match idx.kind() {
        "string" => extract_plain_string(idx)
            .ok_or_else(|| idx.gap("escaped_key", "plain unescaped string key")),
        "number" => Ok(idx.text()),
        _ => Err(idx.gap("computed_key", "static string or number property key")),
    }
}

pub(crate) fn extract_plain_string<'a>(s: Site<'a>) -> Option<&'a str> {
    let s = unwrap_transparent(s);
    if s.kind() != "string" {
        return None;
    }
    let raw = s.text();
    if raw.len() >= 2
        && !raw.contains('\\')
        && ((raw.starts_with('"') && raw.ends_with('"'))
            || (raw.starts_with('\'') && raw.ends_with('\'')))
    {
        Some(&raw[1..raw.len() - 1])
    } else {
        None
    }
}

fn normalize_rel_path(base_file: &str, spec: &str) -> Option<String> {
    let base_norm = base_file.replace('\\', "/");
    let spec_norm = spec.replace('\\', "/");
    let combined = if let Some(stripped) = spec_norm.strip_prefix('/') {
        stripped.to_string()
    } else {
        let dir = crate::path_util::posix_dirname(&base_norm);
        if dir.is_empty() {
            spec_norm
        } else {
            format!("{dir}/{spec_norm}")
        }
    };
    Some(crate::path_util::fold_strict_rel_segments(&combined)?.join("/"))
}

pub(crate) fn resolve_module_root<'a>(
    q: &mut Query<'a, '_>,
    from_file: &'a str,
    spec_site: Site<'a>,
) -> Expr<'a> {
    let spec = extract_plain_string(spec_site)
        .ok_or_else(|| spec_site.gap("dynamic_import", "static string module specifier"))?;
    let spec_clean = spec.strip_prefix("node:").unwrap_or(spec);
    if !(spec.starts_with("./") || spec.starts_with("../") || spec.starts_with('/')) {
        if q.file_exists(spec_clean) {
            return q.load(spec_clean, spec_site.loc());
        }
        return Err(spec_site.gap("module", "matching source file in snapshot or workspace"));
    }
    let Some(norm) = normalize_rel_path(from_file, spec) else {
        return Err(spec_site.gap("module", "valid relative module path"));
    };
    if q.file_exists(&norm) {
        return q.load(&norm, spec_site.loc());
    }
    const SUFFIXES: &[&str] = &[
        ".js",
        ".mjs",
        ".cjs",
        ".ts",
        ".tsx",
        ".jsx",
        ".vue",
        ".svelte",
        "/index.js",
        "/index.mjs",
        "/index.cjs",
        "/index.ts",
        "/index.tsx",
    ];
    for suf in SUFFIXES {
        let candidate = format!("{norm}{suf}");
        if q.file_exists(&candidate) {
            return q.load(&candidate, spec_site.loc());
        }
    }
    // Compatibility fallback for TS ESM imports written as `./foo.js` pointing to `./foo.ts`.
    if let Some(stem) = norm.strip_suffix(".js") {
        for ts_suf in [".ts", ".tsx"] {
            let candidate = format!("{stem}{ts_suf}");
            if q.file_exists(&candidate) {
                return q.load(&candidate, spec_site.loc());
            }
        }
    }
    Err(spec_site.gap("module", "matching source file in snapshot or workspace"))
}

pub(crate) fn pattern_binds_name<'a>(
    pat: Site<'a>,
    target_name: &str,
    base: Target<'a>,
) -> Option<ResultAt<'a, Target<'a>>> {
    match pat.kind() {
        "identifier" => (pat.text() == target_name).then_some(Ok(base)),
        "shorthand_property_identifier_pattern" => (pat.text() == target_name).then(|| {
            Ok(Target::Project {
                base: Box::new(base),
                field: pat.text(),
                at: pat,
            })
        }),
        "object_assignment_pattern" | "assignment_pattern" => {
            let left = pat.field("left")?;
            if pattern_mentions_name(left, target_name) {
                Some(Err(pat.gap(
                    "default_value",
                    "non-undefined guarantee for default value binding",
                )))
            } else {
                None
            }
        }
        "rest_pattern" => {
            if pattern_mentions_name(pat, target_name) {
                Some(Err(pat.gap("rest_pattern", "explicit named binding")))
            } else {
                None
            }
        }
        "object_pattern" => {
            for child in pat.children() {
                match child.kind() {
                    "shorthand_property_identifier_pattern"
                    | "object_assignment_pattern"
                    | "rest_pattern" => {
                        if let Some(found) = pattern_binds_name(child, target_name, base.clone()) {
                            return Some(found);
                        }
                    }
                    "pair_pattern" => {
                        let Some(val) = child.field("value") else {
                            continue;
                        };
                        if !pattern_mentions_name(val, target_name) {
                            continue;
                        }
                        let Some(key) = child.field("key") else {
                            return Some(Err(child.gap("syntax", "pair_pattern key")));
                        };
                        let field = match static_prop_name(key) {
                            Ok(f) => f,
                            Err(g) => return Some(Err(g)),
                        };
                        let projected = Target::Project {
                            base: Box::new(base),
                            field,
                            at: child,
                        };
                        return pattern_binds_name(val, target_name, projected);
                    }
                    _ => {}
                }
            }
            None
        }
        "array_pattern" => {
            if pattern_mentions_name(pat, target_name) {
                Some(Err(pat.gap("array_pattern", "object or identifier binding")))
            } else {
                None
            }
        }
        "required_parameter" | "optional_parameter" => {
            let inner = pat.field("pattern")?;
            if pat.field("value").is_some() && pattern_mentions_name(inner, target_name) {
                return Some(Err(pat.gap(
                    "default_value",
                    "non-undefined guarantee for default parameter",
                )));
            }
            pattern_binds_name(inner, target_name, base)
        }
        _ => None,
    }
}

pub(crate) fn pattern_mentions_name(pat: Site<'_>, target_name: &str) -> bool {
    match pat.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => pat.text() == target_name,
        "type_annotation" => false,
        "pair_pattern" => pat
            .field("value")
            .is_some_and(|v| pattern_mentions_name(v, target_name)),
        "required_parameter" | "optional_parameter" => pat
            .field("pattern")
            .is_some_and(|p| pattern_mentions_name(p, target_name)),
        _ => pat
            .children()
            .into_iter()
            .any(|c| pattern_mentions_name(c, target_name)),
    }
}

/// Ensures `name` is never reassigned and (when `check_obj_mutation` is true)
/// neither `name` nor any local alias derived from `name` has its properties mutated/deleted.
pub(crate) fn verify_binding_stability<'a>(
    scope: Site<'a>,
    decl_node_id: usize,
    name: &str,
    check_obj_mutation: bool,
) -> ResultAt<'a, ()> {
    let mut aliases: HashSet<String> = HashSet::new();
    aliases.insert(name.to_string());
    if check_obj_mutation {
        for _ in 0..6 {
            let prev_len = aliases.len();
            collect_object_aliases(scope, &mut aliases);
            if aliases.len() == prev_len {
                break;
            }
        }
    }

    let mut stack: Vec<(Site<'a>, bool, HashSet<String>)> = vec![(scope, true, aliases)];
    while let Some((cur, check_self, cur_aliases)) = stack.pop() {
        let k = cur.kind();
        match k {
            "assignment_expression" | "augmented_assignment_expression" => {
                if let Some(left) = cur.field("left") {
                    let left_u = unwrap_transparent(left);
                    if check_self
                        && pattern_mentions_name(left_u, name)
                        && left_u.kind() != "member_expression"
                        && left_u.kind() != "subscript_expression"
                    {
                        return Err(cur.gap("mutation", "single-assignment immutable binding"));
                    }
                    if check_obj_mutation
                        && root_object_ident(left_u).is_some_and(|r| cur_aliases.contains(r))
                    {
                        return Err(cur.gap("mutation", "object without local property write"));
                    }
                }
            }
            "update_expression" => {
                if let Some(arg) = cur.field("argument") {
                    let arg_u = unwrap_transparent(arg);
                    if (check_self && arg_u.kind() == "identifier" && arg_u.text() == name)
                        || (check_obj_mutation
                            && root_object_ident(arg_u).is_some_and(|r| cur_aliases.contains(r)))
                    {
                        return Err(cur.gap("mutation", "immutable binding without update"));
                    }
                }
            }
            "for_in_statement" => {
                if check_self {
                    if let Some(left) = cur.field("left") {
                        if left.node.id() != decl_node_id && pattern_mentions_name(left, name) {
                            return Err(cur.gap("mutation", "immutable binding outside loop target"));
                        }
                    }
                }
            }
            "unary_expression" if check_obj_mutation => {
                if cur.text().trim_start().starts_with("delete") {
                    if let Some(arg) = cur.field("argument") {
                        if root_object_ident(unwrap_transparent(arg))
                            .is_some_and(|r| cur_aliases.contains(r))
                        {
                            return Err(cur.gap("mutation", "object without delete operator"));
                        }
                    }
                }
            }
            "call_expression" if check_obj_mutation => {
                if let (Some(callee), Some(args)) = (cur.field("function"), cur.field("arguments"))
                {
                    let callee_u = unwrap_transparent(callee);
                    let fn_txt = callee_u.text().trim();
                    if matches!(
                        fn_txt,
                        "Object.assign"
                            | "Object.defineProperty"
                            | "Object.defineProperties"
                            | "Reflect.set"
                            | "Reflect.deleteProperty"
                    ) {
                        if let Some(first) = args.children().into_iter().next() {
                            let first_u = unwrap_transparent(first);
                            if root_object_ident(first_u).is_some_and(|r| cur_aliases.contains(r))
                            {
                                return Err(
                                    cur.gap("mutation", "object without reflective mutation")
                                );
                            }
                        }
                    } else if callee_u.kind() == "member_expression" {
                        if let (Some(obj), Some(prop)) =
                            (callee_u.field("object"), callee_u.field("property"))
                        {
                            let m_name = prop.text().trim();
                            if matches!(
                                m_name,
                                "push"
                                    | "pop"
                                    | "shift"
                                    | "unshift"
                                    | "splice"
                                    | "sort"
                                    | "reverse"
                                    | "fill"
                                    | "copyWithin"
                            ) && root_object_ident(unwrap_transparent(obj))
                                .is_some_and(|r| cur_aliases.contains(r))
                            {
                                return Err(
                                    cur.gap("mutation", "object without mutating method call")
                                );
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        for child in cur.children() {
            let next_self = check_self && !scope_shadows_name(child, name);
            let mut next_aliases = cur_aliases.clone();
            if check_obj_mutation {
                next_aliases.retain(|a| !scope_shadows_name(child, a));
            }
            if !next_self && next_aliases.is_empty() {
                continue;
            }
            stack.push((child, next_self, next_aliases));
        }
    }
    Ok(())
}

fn collect_object_aliases<'a>(scope: Site<'a>, aliases: &mut HashSet<String>) {
    let mut stack: Vec<(Site<'a>, HashSet<String>)> = vec![(scope, aliases.clone())];
    while let Some((cur, active)) = stack.pop() {
        match cur.kind() {
            "variable_declarator" => {
                if let (Some(pat), Some(val)) = (cur.field("name"), cur.field("value")) {
                    if expr_references_alias(val, &active) && pat.kind() == "identifier" {
                        aliases.insert(pat.text().to_string());
                    }
                }
            }
            "assignment_expression" => {
                if let (Some(left), Some(right)) = (cur.field("left"), cur.field("right")) {
                    let left_u = unwrap_transparent(left);
                    if left_u.kind() == "identifier" && expr_references_alias(right, &active) {
                        aliases.insert(left_u.text().to_string());
                    }
                }
            }
            _ => {}
        }
        for child in cur.children() {
            let mut next_active = active.clone();
            next_active.retain(|a| !scope_shadows_name(child, a));
            if !next_active.is_empty() {
                stack.push((child, next_active));
            }
        }
    }
}

fn expr_references_alias(expr: Site<'_>, active: &HashSet<String>) -> bool {
    let u = unwrap_transparent(expr);
    if let Some(r) = root_object_ident(u) {
        if active.contains(r) {
            return true;
        }
    }
    if u.kind() == "call_expression" {
        if let (Some(callee), Some(args)) = (u.field("function"), u.field("arguments")) {
            if matches!(unwrap_transparent(callee).text().trim(), "Object.assign") {
                if let Some(first) = args.children().into_iter().next() {
                    if root_object_ident(unwrap_transparent(first))
                        .is_some_and(|r| active.contains(r))
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn scope_shadows_name(node: Site<'_>, name: &str) -> bool {
    if is_fn_kind(node.kind()) {
        if let Some(params) = node.field("parameters").or_else(|| node.field("parameter")) {
            if pattern_mentions_name(params, name) {
                return true;
            }
        }
        let mut vars = Vec::new();
        collect_hoisted_vars(node, &mut vars);
        for v_stmt in vars {
            for d in v_stmt.children() {
                if d.field("name").is_some_and(|p| pattern_mentions_name(p, name)) {
                    return true;
                }
            }
        }
    }
    if node.kind() == "catch_clause" {
        if node
            .field("parameter")
            .is_some_and(|p| pattern_mentions_name(p, name))
        {
            return true;
        }
    }
    if node.kind() == "for_statement" {
        for ch in node.children() {
            if ch.kind() == "lexical_declaration" {
                for d in ch.children() {
                    if d.field("name").is_some_and(|p| pattern_mentions_name(p, name)) {
                        return true;
                    }
                }
            }
        }
    }
    if node.kind() == "for_in_statement" {
        if let Some(left) = node.field("left") {
            let is_lexical = {
                let mut c = node.node.walk();
                let has_kw = node
                    .node
                    .children(&mut c)
                    .any(|ch| matches!(ch.kind(), "const" | "let"));
                has_kw
            };
            if is_lexical && pattern_mentions_name(left, name) {
                return true;
            }
        }
    }
    if node.kind() == "statement_block" {
        for ch in node.children() {
            match ch.kind() {
                "function_declaration" | "generator_function_declaration" | "class_declaration" => {
                    if ch.field("name").is_some_and(|n| n.text() == name) {
                        return true;
                    }
                }
                "lexical_declaration" => {
                    for d in ch.children() {
                        if d.field("name").is_some_and(|p| pattern_mentions_name(p, name)) {
                            return true;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    false
}

fn root_object_ident<'a>(mut s: Site<'a>) -> Option<&'a str> {
    loop {
        s = unwrap_transparent(s);
        match s.kind() {
            "member_expression" | "subscript_expression" => {
                s = s.field("object")?;
            }
            "identifier" => return Some(s.text()),
            _ => return None,
        }
    }
}

pub(crate) fn enclosing_fn_of(n: Node<'_>) -> Option<usize> {
    let mut cur = n.parent();
    while let Some(p) = cur {
        if is_fn_kind(p.kind()) {
            return Some(p.id());
        }
        cur = p.parent();
    }
    None
}

fn lookup_in_var_decl<'a>(
    scope: Site<'a>,
    decl_stmt: Site<'a>,
    use_site: Site<'a>,
    name: &str,
) -> Option<ResultAt<'a, ( usize, Target<'a> )>> {
    for d in decl_stmt.children() {
        if d.kind() != "variable_declarator" {
            continue;
        }
        let Some(pat) = d.field("name") else {
            continue;
        };
        if !pattern_mentions_name(pat, name) {
            continue;
        }
        if use_site.node.start_byte() >= d.node.start_byte()
            && use_site.node.end_byte() <= d.node.end_byte()
        {
            return Some(Err(use_site.gap("tdz_order", "non-self-referential initializer")));
        }
        if enclosing_fn_of(use_site.node) == enclosing_fn_of(decl_stmt.node)
            && use_site.node.start_byte() < decl_stmt.node.start_byte()
        {
            return Some(Err(use_site.gap(
                "tdz_order",
                "declaration preceding direct execution read",
            )));
        }
        let Some(init) = d.field("value") else {
            return Some(Err(d.gap("uninitialized", "variable initializer expression")));
        };
        if let Err(g) = verify_binding_stability(scope, pat.node.id(), name, true) {
            return Some(Err(g));
        }
        return pattern_binds_name(pat, name, Target::Value(init)).map(|r| r.map(|t| (pat.node.id(), t)));
    }
    None
}

fn collect_hoisted_vars<'a>(container: Site<'a>, out: &mut Vec<Site<'a>>) {
    for child in container.children() {
        if is_fn_kind(child.kind()) {
            continue;
        }
        if child.kind() == "variable_declaration" {
            out.push(child);
        } else if child.kind() == "export_statement" {
            if let Some(d) = child.field("declaration") {
                if d.kind() == "variable_declaration" {
                    out.push(d);
                }
            }
        } else {
            collect_hoisted_vars(child, out);
        }
    }
}

pub(crate) fn find_frame_for_fn<'a>(
    q: &Query<'a, '_>,
    start_frame: usize,
    fn_site: Site<'a>,
) -> Option<usize> {
    let mut idx = start_frame;
    while idx > 0 {
        let fr = &q.frames[idx - 1];
        if fr.function.file == fn_site.file && fr.function.node.id() == fn_site.node.id() {
            return Some(idx);
        }
        idx = fr.function.frame;
    }
    None
}

/// Unpacks JS formal parameter nodes and TS `required_parameter` / `optional_parameter` nodes uniformly.
pub(crate) struct NormalizedParam<'a> {
    pub raw: Site<'a>,
    pub pattern: Site<'a>,
    pub default_val: Option<Site<'a>>,
    pub is_rest: bool,
}

pub(crate) fn unpack_formal_param<'a>(p: Site<'a>) -> Option<NormalizedParam<'a>> {
    match p.kind() {
        "required_parameter" | "optional_parameter" => {
            let pat = p.field("pattern")?;
            let def = p.field("value");
            let is_rest = pat.kind() == "rest_pattern";
            Some(NormalizedParam {
                raw: p,
                pattern: pat,
                default_val: def,
                is_rest,
            })
        }
        "assignment_pattern" => {
            let left = p.field("left")?;
            let right = p.field("right");
            Some(NormalizedParam {
                raw: p,
                pattern: left,
                default_val: right,
                is_rest: false,
            })
        }
        "rest_pattern" => Some(NormalizedParam {
            raw: p,
            pattern: p,
            default_val: None,
            is_rest: true,
        }),
        _ => Some(NormalizedParam {
            raw: p,
            pattern: p,
            default_val: None,
            is_rest: false,
        }),
    }
}

fn lookup_in_params<'a>(
    q: &Query<'a, '_>,
    fn_site: Site<'a>,
    use_site: Site<'a>,
    name: &str,
) -> Option<ResultAt<'a, (usize, Target<'a>)>> {
    let params_site = fn_site
        .field("parameters")
        .or_else(|| fn_site.field("parameter"))?;
    let param_items: Vec<Site<'a>> = if params_site.kind() == "identifier" {
        vec![params_site]
    } else {
        params_site.children()
    };
    for (p_idx, raw_p) in param_items.iter().copied().enumerate() {
        let Some(np) = unpack_formal_param(raw_p) else {
            continue;
        };
        if !pattern_mentions_name(np.pattern, name) {
            continue;
        }
        if let Err(g) = verify_binding_stability(fn_site, np.raw.node.id(), name, true) {
            return Some(Err(g));
        }
        if np.is_rest {
            return Some(Err(np.raw.gap("rest_param", "fixed positional parameter")));
        }
        let Some(frame_idx) = find_frame_for_fn(q, use_site.frame, fn_site) else {
            return Some(Err(np.raw.gap("parameter", "caller argument context")));
        };
        let args = &q.frames[frame_idx - 1].args;
        for a in args.iter().take(p_idx + 1) {
            if a.kind() == "spread_element" {
                return Some(Err(a.gap("spread_arg", "positional call arguments")));
            }
        }
        if let Some(def_val) = np.default_val {
            return match args.get(p_idx).copied() {
                None => pattern_binds_name(np.pattern, name, Target::Value(def_val))
                    .map(|r| r.map(|t| (np.raw.node.id(), t))),
                Some(arg) if is_definitely_defined_literal(arg) => {
                    pattern_binds_name(np.pattern, name, Target::Value(arg))
                        .map(|r| r.map(|t| (np.raw.node.id(), t)))
                }
                Some(_) => Some(Err(np.raw.gap(
                    "default_param",
                    "argument proven non-undefined for default parameter",
                ))),
            };
        }
        let Some(arg) = args.get(p_idx).copied() else {
            return Some(Err(np.raw.gap("missing_arg", "explicit argument at call site")));
        };
        return pattern_binds_name(np.pattern, name, Target::Value(arg))
            .map(|r| r.map(|t| (np.raw.node.id(), t)));
    }
    None
}

pub(crate) fn is_definitely_defined_literal(s: Site<'_>) -> bool {
    let s = unwrap_transparent(s);
    matches!(
        s.kind(),
        "object"
            | "array"
            | "string"
            | "template_string"
            | "number"
            | "true"
            | "false"
            | "null"
            | "arrow_function"
            | "function_expression"
            | "function"
    )
}

fn lookup_in_block<'a>(
    q: &mut Query<'a, '_>,
    block: Site<'a>,
    use_site: Site<'a>,
    name: &str,
) -> Option<ResultAt<'a, (usize, Target<'a>)>> {
    let mut hits: Vec<ResultAt<'a, (usize, Target<'a>)>> = Vec::new();
    for stmt in block.children() {
        let raw_stmt = stmt;
        let decl = if stmt.kind() == "export_statement" {
            match stmt.field("declaration") {
                Some(d) => d,
                None => continue,
            }
        } else {
            stmt
        };
        match decl.kind() {
            "function_declaration" | "generator_function_declaration" | "class_declaration" => {
                if decl.field("name").is_some_and(|n| n.text() == name) {
                    let check = verify_binding_stability(block, decl.node.id(), name, false);
                    hits.push(check.map(|()| (decl.node.id(), Target::Value(decl))));
                }
            }
            "lexical_declaration" => {
                if let Some(res) = lookup_in_var_decl(block, decl, use_site, name) {
                    hits.push(res);
                }
            }
            "import_statement" if block.kind() == "program" => {
                if let Some(res) = lookup_in_import(q, raw_stmt, name) {
                    hits.push(res.map(|t| (raw_stmt.node.id(), t)));
                }
            }
            _ => {}
        }
    }
    if matches!(block.kind(), "program")
        || block.node.parent().is_some_and(|p| is_fn_kind(p.kind()))
    {
        let mut vars = Vec::new();
        collect_hoisted_vars(block, &mut vars);
        for v_stmt in vars {
            if let Some(res) = lookup_in_var_decl(block, v_stmt, use_site, name) {
                hits.push(res);
            }
        }
    }
    match hits.len() {
        0 => None,
        1 => hits.into_iter().next(),
        _ => Some(Err(
            use_site.gap("duplicate_binding", "unique binding in lexical scope")
        )),
    }
}

fn lookup_in_import<'a>(
    q: &mut Query<'a, '_>,
    imp: Site<'a>,
    name: &str,
) -> Option<ResultAt<'a, Target<'a>>> {
    let spec_site = imp.field("source")?;
    for child in imp.children() {
        if child.kind() != "import_clause" {
            continue;
        }
        for part in child.children() {
            match part.kind() {
                "identifier" if part.text() == name => {
                    return Some(
                        resolve_module_root(q, imp.file, spec_site)
                            .and_then(|m| resolve_esm_export(q, m, "default", part)),
                    );
                }
                "namespace_import" => {
                    if part
                        .children()
                        .into_iter()
                        .any(|id| id.kind() == "identifier" && id.text() == name)
                    {
                        return Some(resolve_module_root(q, imp.file, spec_site).map(|root| {
                            Target::Module {
                                root,
                                kind: ModKind::Esm,
                            }
                        }));
                    }
                }
                "named_imports" => {
                    for sp in part.children() {
                        if sp.kind() != "import_specifier" {
                            continue;
                        }
                        let Some(orig) = sp.field("name") else {
                            continue;
                        };
                        let local = sp.field("alias").unwrap_or(orig);
                        if local.text() == name {
                            let export_name = match static_prop_name(orig) {
                                Ok(n) => n,
                                Err(g) => return Some(Err(g)),
                            };
                            return Some(
                                resolve_module_root(q, imp.file, spec_site)
                                    .and_then(|m| resolve_esm_export(q, m, export_name, sp)),
                            );
                        }
                    }
                }
                _ => {}
            }
        }
    }
    None
}

pub(crate) fn is_unshadowed_ident(id_site: Site<'_>, target: &str) -> bool {
    unshadowed_except(id_site, target, None)
}

// A protocol adapter may recognize a specific declaration, never a spelling alone.
pub(super) fn unshadowed_except<'a>(id_site: Site<'a>, target: &str,
    allow: Option<&dyn Fn(Site<'a>, Site<'a>) -> bool>) -> bool {
    let mut cur = id_site.node.parent();
    while let Some(p) = cur {
        let scope = id_site.with(p);
        if is_fn_kind(scope.kind()) && scope.field("parameters").or_else(|| scope.field("parameter"))
            .is_some_and(|params| pattern_mentions_name(params, target)) {
            return false;
        }
        if allow.is_some() {
            if matches!(scope.kind(), "catch_clause" | "for_statement") && scope_shadows_name(scope, target) {
                return false;
            }
            if matches!(scope.kind(), "class" | "class_declaration" | "function_expression" | "generator_function")
                && scope.field("name").is_some_and(|n| n.text() == target) { return false; }
            if scope.kind() == "program" || is_fn_kind(scope.kind()) {
                // `var` inside an unrelated block can still shadow the receiver here.
                let mut pending = scope.children();
                while let Some(s) = pending.pop() {
                    if is_fn_kind(s.kind()) || matches!(s.kind(), "class" | "class_declaration") { continue; }
                    if s.kind() == "variable_declaration" && s.children().iter().any(|d|
                        d.field("name").is_some_and(|pat| pattern_mentions_name(pat, target))) { return false; }
                    if s.kind() == "for_in_statement" && s.field("kind").is_some_and(|k| k.text() == "var")
                        && s.field("left").is_some_and(|pat| pattern_mentions_name(pat, target)) { return false; }
                    pending.extend(s.children());
                }
            }
        }
        if scope.kind() == "for_in_statement" {
            if scope
                .field("left")
                .is_some_and(|l| pattern_mentions_name(l, target))
            {
                return false;
            }
        }
        let switch = allow.is_some() && scope.kind() == "switch_body";
        if switch || matches!(scope.kind(), "statement_block" | "program") {
            let statements = if switch {
                scope.children().into_iter().flat_map(Site::children).collect()
            } else { scope.children() };
            for stmt in statements {
                let decl = if stmt.kind() == "export_statement" {
                    stmt.field("declaration").unwrap_or(stmt)
                } else {
                    stmt
                };
                match decl.kind() {
                    "function_declaration"
                    | "generator_function_declaration"
                    | "class_declaration" => {
                        if decl.field("name").is_some_and(|n| n.text() == target) {
                            return false;
                        }
                    }
                    "lexical_declaration" | "variable_declaration" => {
                        for d in decl.children() {
                            if d.field("name")
                                .is_some_and(|pat| pattern_mentions_name(pat, target)) && !allow.is_some_and(|ok| ok(decl, d))
                            {
                                return false;
                            }
                        }
                    }
                    "import_statement" => {
                        if pattern_mentions_name(decl, target) && !allow.is_some_and(|ok| ok(decl, decl)) {
                            return false;
                        }
                    }
                    _ => {}
                }
            }
        }
        cur = p.parent();
    }
    true
}

/// Pure read-only lexical anchor resolution (does not load external modules or mutate query steps).
/// Follows trivial immutable single-identifier aliases (`const b = a;`) up to 4 hops so guards on
/// either `a` or `b` unify on the same declaration anchor.
pub(crate) fn resolve_lexical_anchor<'a>(
    q: &Query<'a, '_>,
    id_site: Site<'a>,
) -> Option<BindingAnchor<'a>> {
    resolve_lexical_anchor_bounded(q, id_site, 0)
}

fn resolve_lexical_anchor_bounded<'a>(
    q: &Query<'a, '_>,
    id_site: Site<'a>,
    depth: u8,
) -> Option<BindingAnchor<'a>> {
    if depth > 4 {
        return None;
    }
    let name = id_site.text();
    if matches!(name, "undefined" | "arguments" | "this") {
        return None;
    }
    let mut cur = id_site.node.parent();
    while let Some(p) = cur {
        let scope_frame = lexical_frame_for_scope(q, id_site, Some(p));
        let scope = Site {
            frame: scope_frame,
            ..id_site.with(p)
        };
        match scope.kind() {
            "for_in_statement" => {
                if scope
                    .field("left")
                    .is_some_and(|l| pattern_mentions_name(l, name))
                {
                    return None;
                }
            }
            "for_statement" => {
                for ch in scope.children() {
                    if matches!(ch.kind(), "lexical_declaration" | "variable_declaration") {
                        if let Some(res) = lookup_in_var_decl(scope, ch, id_site, name) {
                            let (decl_id, target) = res.ok()?;
                            return follow_alias_or_anchor(q, scope.file, decl_id, scope_frame, target, depth);
                        }
                    }
                }
            }
            "statement_block" | "program" => {
                for stmt in scope.children() {
                    let decl = if stmt.kind() == "export_statement" {
                        match stmt.field("declaration") {
                            Some(d) => d,
                            None => continue,
                        }
                    } else {
                        stmt
                    };
                    if decl.kind() == "lexical_declaration" {
                        if let Some(res) = lookup_in_var_decl(scope, decl, id_site, name) {
                            let (decl_id, target) = res.ok()?;
                            return follow_alias_or_anchor(q, scope.file, decl_id, scope_frame, target, depth);
                        }
                    }
                    if matches!(
                        decl.kind(),
                        "function_declaration" | "generator_function_declaration" | "class_declaration"
                    ) && decl.field("name").is_some_and(|n| n.text() == name)
                    {
                        verify_binding_stability(scope, decl.node.id(), name, false).ok()?;
                        return Some(BindingAnchor {
                            file: scope.file,
                            decl_id: decl.node.id(),
                            frame: scope_frame,
                        });
                    }
                }
                if matches!(scope.kind(), "program")
                    || scope.node.parent().is_some_and(|pp| is_fn_kind(pp.kind()))
                {
                    let mut vars = Vec::new();
                    collect_hoisted_vars(scope, &mut vars);
                    for v_stmt in vars {
                        if let Some(res) = lookup_in_var_decl(scope, v_stmt, id_site, name) {
                            let (decl_id, target) = res.ok()?;
                            return follow_alias_or_anchor(q, scope.file, decl_id, scope_frame, target, depth);
                        }
                    }
                }
            }
            "catch_clause" => {
                if scope
                    .field("parameter")
                    .is_some_and(|param| pattern_mentions_name(param, name))
                {
                    return None;
                }
            }
            k if is_fn_kind(k) => {
                if let Some(params_site) =
                    scope.field("parameters").or_else(|| scope.field("parameter"))
                {
                    let items = if params_site.kind() == "identifier" {
                        vec![params_site]
                    } else {
                        params_site.children()
                    };
                    for raw_p in items {
                        let Some(np) = unpack_formal_param(raw_p) else {
                            continue;
                        };
                        if pattern_mentions_name(np.pattern, name) {
                            verify_binding_stability(scope, np.raw.node.id(), name, true).ok()?;
                            return Some(BindingAnchor {
                                file: scope.file,
                                decl_id: np.raw.node.id(),
                                frame: scope_frame,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
        cur = p.parent();
    }
    None
}

fn follow_alias_or_anchor<'a>(
    q: &Query<'a, '_>,
    file: &'a str,
    decl_id: usize,
    frame: usize,
    target: Target<'a>,
    depth: u8,
) -> Option<BindingAnchor<'a>> {
    if let Target::Value(v) = target {
        let vu = unwrap_transparent(v);
        if vu.kind() == "identifier" {
            if let Some( deeper ) = resolve_lexical_anchor_bounded(q, vu, depth + 1) {
                return Some(deeper);
            }
        }
    }
    Some(BindingAnchor {
        file,
        decl_id,
        frame,
    })
}

pub(crate) fn resolve_ident<'a>(
    q: &mut Query<'a, '_>,
    id_site: Site<'a>,
) -> ResultAt<'a, (Option<BindingAnchor<'a>>, Target<'a>)> {
    let name = id_site.text();
    if name == "arguments" {
        return Err(id_site.gap("arguments", "explicit named parameters"));
    }
    let anchor_hint = resolve_lexical_anchor(q, id_site);
    let mut cur = id_site.node.parent();
    while let Some(p) = cur {
        let scope_frame = lexical_frame_for_scope(q, id_site, Some(p));
        let scope = Site {
            frame: scope_frame,
            ..id_site.with(p)
        };
        match scope.kind() {
            "statement_block" | "program" => {
                if let Some(found) = lookup_in_block(q, scope, id_site, name) {
                    let (_, target) = found?;
                    return Ok((anchor_hint, target));
                }
            }
            "for_in_statement" => {
                if let Some(left) = scope.field("left") {
                    if pattern_mentions_name(left, name) {
                        return Err(left.gap(
                            "collection_iter",
                            "element model for for-of / for-in loop binding",
                        ));
                    }
                }
            }
            "for_statement" => {
                for ch in scope.children() {
                    if matches!(ch.kind(), "lexical_declaration" | "variable_declaration") {
                        if let Some(found) = lookup_in_var_decl(scope, ch, id_site, name) {
                            let (_, target) = found?;
                            return Ok((anchor_hint, target));
                        }
                    }
                }
            }
            "catch_clause" => {
                if let Some(param) = scope.field("parameter") {
                    if pattern_mentions_name(param, name) {
                        return Err(param.gap("exception", "runtime caught error value"));
                    }
                }
            }
            k if is_fn_kind(k) => {
                if let Some(found) = lookup_in_params(q, scope, id_site, name) {
                    let (_, target) = found?;
                    return Ok((anchor_hint, target));
                }
                if matches!(k, "function_expression" | "function" | "generator_function") {
                    if scope.field("name").is_some_and(|n| n.text() == name) {
                        return Ok((anchor_hint, Target::Value(scope)));
                    }
                }
            }
            _ => {}
        }
        cur = p.parent();
    }

    if is_builtin_runtime_global(name) {
        return Err(id_site.gap("global", "lexical declaration or module import"));
    }
    let mounted = resolve_global_mount(q, name, id_site)?;
    Ok((None, mounted))
}

pub(crate) fn is_global_host_ident(s: Site<'_>) -> bool {
    let s = unwrap_transparent(s);
    s.kind() == "identifier"
        && matches!(s.text(), "window" | "globalThis" | "self")
        && is_unshadowed_ident(s, s.text())
}

fn is_builtin_runtime_global(name: &str) -> bool {
    matches!(
        name,
        "JSON"
            | "Math"
            | "Date"
            | "Reflect"
            | "Proxy"
            | "Promise"
            | "Object"
            | "Array"
            | "String"
            | "Number"
            | "Boolean"
            | "BigInt"
            | "RegExp"
            | "Symbol"
            | "Error"
            | "TypeError"
            | "RangeError"
            | "SyntaxError"
            | "Map"
            | "Set"
            | "WeakMap"
            | "WeakSet"
            | "console"
            | "process"
            | "Buffer"
            | "URL"
            | "URLSearchParams"
            | "setTimeout"
            | "clearTimeout"
            | "setInterval"
            | "clearInterval"
            | "fetch"
            | "document"
            | "navigator"
            | "localStorage"
            | "sessionStorage"
    )
}

/// Resolves cross-`<script>` global definitions (`window.X = rhs`, `globalThis.X = rhs`,
/// top-level IIFE `(function(g){ g.X = rhs })(window || globalThis)`, or classic non-module top-level bindings)
/// with a strict uniqueness gate (`global_ambiguous` if multiple or mutated).
pub(crate) fn resolve_global_mount<'a>(
    q: &mut Query<'a, '_>,
    global_name: &str,
    ask_at: Site<'a>,
) -> ResultAt<'a, Target<'a>> {
    if is_builtin_runtime_global(global_name) {
        return Err(ask_at.gap("global", "lexical declaration or module import"));
    }
    let cycle_key: Key<'a> = ("<global>", global_name.len(), hash_str_id(global_name));
    if !q.active.insert(cycle_key) {
        return Err(ask_at.gap("cycle", "acyclic global bridge dependency"));
    }

    let mut candidates = vec![ask_at.file.to_string()];
    for c in q.env.find_global_candidates(global_name, ask_at.file) {
        if !candidates.contains(&c) {
            candidates.push(c);
        }
    }

    let mut mounts: Vec<Site<'a>> = Vec::new();
    let mut mutated = false;

    for cand in candidates {
        let Ok(mod_root) = q.load(&cand, ask_at.loc()) else {
            if cand != ask_at.file {
                mutated = true;
                break;
            }
            continue;
        };
        match inspect_file_global_mounts(mod_root, global_name) {
            GlobalMountScan::None => {}
            GlobalMountScan::Mutated => {
                mutated = true;
                break;
            }
            GlobalMountScan::Unique(rhs) => {
                mounts.push(rhs);
                if mounts.len() > 1 {
                    break;
                }
            }
        }
    }

    q.active.remove(&cycle_key);

    if mutated || mounts.len() > 1 {
        return Err(ask_at.gap(
            "global_ambiguous",
            "single unambiguous global definition across scripts",
        ));
    }
    match mounts.into_iter().next() {
        Some(rhs) => {
            q.step("global_bridge", rhs)?;
            Ok(Target::Value(rhs))
        }
        None => Err(ask_at.gap("global", "lexical declaration or module import")),
    }
}

fn hash_str_id(s: &str) -> usize {
    let mut h: usize = 0xcbf2_9ce4;
    for b in s.bytes() {
        h ^= b as usize;
        h = h.wrapping_mul(0x0100_0193);
    }
    h | 0x2000_0000
}

enum GlobalMountScan<'a> {
    None,
    Unique(Site<'a>),
    Mutated,
}

fn inspect_file_global_mounts<'a>(mod_root: Site<'a>, global_name: &str) -> GlobalMountScan<'a> {
    let mut found: Vec<(usize, Site<'a>)> = Vec::new();
    let mut iife_global_params: Vec<(Site<'a>, &'a str)> = Vec::new();
    let mut is_es_module = false;

    for stmt in mod_root.children() {
        if matches!(stmt.kind(), "import_statement" | "export_statement") {
            is_es_module = true;
        }
        match stmt.kind() {
            "expression_statement" => {
                let Ok(expr0) = stmt.single() else { continue };
                let expr = unwrap_transparent(expr0);
                // 1. Direct top-level `window.X = rhs` / `globalThis.X = rhs` / `self.X = rhs`
                if let Some((assign_id, rhs)) =
                    match_host_prop_assign(expr, &["window", "globalThis", "self"], global_name)
                {
                    found.push((assign_id, Site { frame: 0, ..rhs }));
                }
                // 2. Top-level IIFE `(function(g){ ... })(typeof window !== 'undefined' ? window : globalThis)`
                if expr.kind() == "call_expression" {
                    if let (Some(callee), Some(args)) =
                        (expr.field("function"), expr.field("arguments"))
                    {
                        let callee_u = unwrap_transparent(callee);
                        if is_fn_kind(callee_u.kind()) {
                            if let Some(arg0) = args.children().into_iter().next() {
                                if expr_mentions_global_host(arg0) {
                                    if let Some(p_name) = first_plain_param_name(callee_u) {
                                        if verify_binding_stability(callee_u, callee_u.node.id(), p_name, false).is_ok() {
                                            iife_global_params.push((callee_u, p_name));
                                            if let Some(body) = callee_u.field("body") {
                                                for b_stmt in body.children() {
                                                    if b_stmt.kind() != "expression_statement" {
                                                        continue;
                                                    }
                                                    let Ok(be0) = b_stmt.single() else { continue };
                                                    let be = unwrap_transparent(be0);
                                                    if let Some((aid, rhs)) = match_host_prop_assign(
                                                        be,
                                                        &[p_name, "window", "globalThis", "self"],
                                                        global_name,
                                                    ) {
                                                        found.push((aid, Site { frame: 0, ..rhs }));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Classic non-module `<script>` top-level declaration (`const X = ...` or `function X() {}`).
    if !is_es_module {
        for stmt in mod_root.children() {
            match stmt.kind() {
                "function_declaration" | "generator_function_declaration" => {
                    if stmt.field("name").is_some_and(|n| n.text() == global_name) {
                        if verify_binding_stability(mod_root, stmt.node.id(), global_name, false)
                            .is_err()
                        {
                            return GlobalMountScan::Mutated;
                        }
                        found.push((stmt.node.id(), Site { frame: 0, ..stmt }));
                    }
                }
                "lexical_declaration" | "variable_declaration" => {
                    for d in stmt.children() {
                        if d.kind() != "variable_declarator" {
                            continue;
                        }
                        let Some(pat) = d.field("name") else { continue };
                        if pat.kind() == "identifier" && pat.text() == global_name {
                            if verify_binding_stability(mod_root, pat.node.id(), global_name, true)
                                .is_err()
                            {
                                return GlobalMountScan::Mutated;
                            }
                            let Some(init) = d.field("value") else {
                                return GlobalMountScan::Mutated;
                            };
                            found.push((d.node.id(), Site { frame: 0, ..init }));
                        }
                    }
                }
                _ => {}
            }
        }
    }

    if found.is_empty() {
        return GlobalMountScan::None;
    }
    if found.len() > 1 {
        return GlobalMountScan::Mutated;
    }
    let (allowed_id, rhs) = found[0];

    // Verify no nested/conditional secondary writes to `window.<name>` / `g.<name>` exist anywhere in the file.
    let mut host_names: Vec<&str> = vec!["window", "globalThis", "self"];
    for (_, pn) in &iife_global_params {
        if !host_names.contains(pn) {
            host_names.push(pn);
        }
    }
    let mut stack = vec![mod_root];
    while let Some(cur) = stack.pop() {
        if matches!(
            cur.kind(),
            "assignment_expression" | "augmented_assignment_expression"
        ) && cur.node.id() != allowed_id
        {
            if let Some(lhs) = cur.field("left") {
                if is_host_prop_target(lhs, &host_names, global_name) {
                    return GlobalMountScan::Mutated;
                }
            }
        }
        for ch in cur.children() {
            stack.push(ch);
        }
    }

    GlobalMountScan::Unique(rhs)
}

fn match_host_prop_assign<'a>(
    expr: Site<'a>,
    hosts: &[&str],
    prop_name: &str,
) -> Option<(usize, Site<'a>)> {
    if expr.kind() != "assignment_expression" {
        return None;
    }
    let is_plain_eq = expr
        .node
        .child_by_field_name("operator")
        .map_or(true, |op| &expr.src[op.byte_range()] == "=");
    if !is_plain_eq {
        return None;
    }
    let lhs = expr.field("left")?;
    let rhs = expr.field("right")?;
    is_host_prop_target(lhs, hosts, prop_name).then_some((expr.node.id(), rhs))
}

fn is_host_prop_target(lhs: Site<'_>, hosts: &[&str], prop_name: &str) -> bool {
    let lhs = unwrap_transparent(lhs);
    if !matches!(lhs.kind(), "member_expression" | "subscript_expression") {
        return false;
    }
    let Some(obj) = lhs.field("object").map(unwrap_transparent) else {
        return false;
    };
    if obj.kind() != "identifier" || !hosts.contains(&obj.text()) {
        return false;
    }
    let key_ok = if lhs.kind() == "member_expression" {
        lhs.field("property")
            .and_then(|p| static_prop_name(p).ok())
            .is_some_and(|n| n == prop_name)
    } else {
        lhs.field("index")
            .and_then(|i| static_index_literal(i).ok())
            .is_some_and(|n| n == prop_name)
    };
    key_ok
}

fn expr_mentions_global_host(s: Site<'_>) -> bool {
    let s = unwrap_transparent(s);
    if s.kind() == "identifier" && matches!(s.text(), "window" | "globalThis" | "self") {
        return true;
    }
    s.children().into_iter().any(expr_mentions_global_host)
}

fn first_plain_param_name<'a>(fn_site: Site<'a>) -> Option<&'a str> {
    let params = fn_site
        .field("parameters")
        .or_else(|| fn_site.field("parameter"))?;
    let first = if params.kind() == "identifier" {
        params
    } else {
        params.children().into_iter().next()?
    };
    let np = unpack_formal_param(first)?;
    (np.pattern.kind() == "identifier" && np.default_val.is_none() && !np.is_rest)
        .then(|| np.pattern.text())
}

pub(crate) fn lexical_frame_for_scope<'a>(
    q: &Query<'a, '_>,
    use_site: Site<'a>,
    start: Option<Node<'a>>,
) -> usize {
    let mut cur = start;
    while let Some(n) = cur {
        if is_fn_kind(n.kind()) {
            let fn_site = use_site.with(n);
            return find_frame_for_fn(q, use_site.frame, fn_site).unwrap_or(0);
        }
        cur = n.parent();
    }
    0
}

pub(crate) fn resolve_esm_export<'a>(
    q: &mut Query<'a, '_>,
    mod_root: Site<'a>,
    export_name: &str,
    ask_at: Site<'a>,
) -> ResultAt<'a, Target<'a>> {
    let cycle_key = (
        mod_root.file,
        mod_root.node.id(),
        hash_str_id(export_name) | 0x4000_0000,
    );
    if !q.active.insert(cycle_key) {
        return Err(ask_at.gap("cycle", "acyclic module re-export graph"));
    }
    let res = resolve_esm_export_inner(q, mod_root, export_name, ask_at);
    q.active.remove(&cycle_key);
    res
}

fn resolve_esm_export_inner<'a>(
    q: &mut Query<'a, '_>,
    mod_root: Site<'a>,
    export_name: &str,
    ask_at: Site<'a>,
) -> ResultAt<'a, Target<'a>> {
    let mut matches: Vec<Target<'a>> = Vec::new();
    let mut wildcard_sources: Vec<Site<'a>> = Vec::new();

    for stmt in mod_root.children() {
        if stmt.kind() != "export_statement" {
            continue;
        }
        let is_default = {
            let mut c = stmt.node.walk();
            let has_default = stmt.node.children(&mut c).any(|ch| ch.kind() == "default");
            has_default
        };
        if is_default {
            if export_name == "default" {
                if let Some(val) = stmt
                    .field("value")
                    .or_else(|| stmt.field("declaration"))
                    .or_else(|| stmt.children().into_iter().next())
                {
                    matches.push(Target::Value(Site { frame: 0, ..val }));
                }
            }
            continue;
        }
        if let Some(decl0) = stmt.field("declaration") {
            match decl0.kind() {
                "function_declaration"
                | "generator_function_declaration"
                | "class_declaration" => {
                    if decl0.field("name").is_some_and(|n| n.text() == export_name) {
                        verify_binding_stability(mod_root, decl0.node.id(), export_name, false)?;
                        matches.push(Target::Value(Site { frame: 0, ..decl0 }));
                    }
                }
                "lexical_declaration" | "variable_declaration" => {
                    for d in decl0.children() {
                        if d.kind() != "variable_declarator" {
                            continue;
                        }
                        let Some(pat) = d.field("name") else { continue };
                        if !pattern_mentions_name(pat, export_name) {
                            continue;
                        }
                        verify_binding_stability(mod_root, pat.node.id(), export_name, true)?;
                        let init = d.field("value").ok_or_else(|| {
                            d.gap("uninitialized", "exported variable initializer")
                        })?;
                        if let Some(t) = pattern_binds_name(
                            pat,
                            export_name,
                            Target::Value(Site { frame: 0, ..init }),
                        ) {
                            matches.push(t?);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let re_source = stmt.field("source");
        for part in stmt.children() {
            match part.kind() {
                "namespace_export" => {
                    if let Some(alias) = part.children().into_iter().next() {
                        if static_prop_name(alias).ok() == Some(export_name) {
                            let src =
                                re_source.ok_or_else(|| stmt.gap("syntax", "re-export source"))?;
                            let target_mod = resolve_module_root(q, mod_root.file, src)?;
                            matches.push(Target::Module {
                                root: target_mod,
                                kind: ModKind::Esm,
                            });
                        }
                    }
                }
                "export_clause" => {
                    for sp in part.children() {
                        if sp.kind() != "export_specifier" {
                            continue;
                        }
                        let Some(orig) = sp.field("name") else {
                            continue;
                        };
                        let pub_node = sp.field("alias").unwrap_or(orig);
                        if static_prop_name(pub_node)? != export_name {
                            continue;
                        }
                        let orig_name = static_prop_name(orig)?;
                        if let Some(src) = re_source {
                            let target_mod = resolve_module_root(q, mod_root.file, src)?;
                            matches.push(resolve_esm_export(q, target_mod, orig_name, sp)?);
                        } else if let Ok((_, t)) = resolve_ident(q, Site { frame: 0, ..orig }) {
                            matches.push(t);
                        }
                    }
                }
                _ => {}
            }
        }
        let mut c2 = stmt.node.walk();
        let has_star = stmt.node.children(&mut c2).any(|x| x.kind() == "*");
        let has_ns = stmt
            .children()
            .iter()
            .any(|x| x.kind() == "namespace_export");
        if has_star && !has_ns && export_name != "default" {
            if let Some(src) = re_source {
                wildcard_sources.push(src);
            }
        }
    }

    if matches.is_empty() {
        for src in wildcard_sources {
            let target_mod = resolve_module_root(q, mod_root.file, src)?;
            if let Ok(found) = resolve_esm_export(q, target_mod, export_name, ask_at) {
                matches.push(found);
            }
        }
    }

    match matches.len() {
        1 => Ok(matches.into_iter().next().unwrap()),
        0 => Err(ask_at.gap("missing_export", "matching named or default ESM export")),
        _ => Err(ask_at.gap("ambiguous_export", "unique ESM export definition")),
    }
}

pub(crate) enum CjsExports<'a> {
    Whole(Site<'a>),
    Props(BTreeMap<&'a str, Site<'a>>),
}

pub(crate) fn inspect_cjs_exports<'a>(mod_root: Site<'a>) -> ResultAt<'a, CjsExports<'a>> {
    let mut whole: Option<Site<'a>> = None;
    let mut props: BTreeMap<&'a str, Site<'a>> = BTreeMap::new();
    let mut top_assign_ids: HashSet<usize> = HashSet::new();

    for stmt in mod_root.children() {
        if stmt.kind() != "expression_statement" {
            continue;
        }
        let Ok(expr0) = stmt.single() else { continue };
        let expr = unwrap_transparent(expr0);
        if expr.kind() != "assignment_expression"
            || !expr
                .node
                .child_by_field_name("operator")
                .map_or(true, |op| &mod_root.src[op.byte_range()] == "=")
        {
            continue;
        }
        let (Some(lhs), Some(rhs)) = (expr.field("left"), expr.field("right")) else {
            continue;
        };
        if is_module_exports_node(lhs) {
            if whole.is_some() || !props.is_empty() {
                return Err(expr.gap("cjs_export", "single deterministic module.exports assignment"));
            }
            top_assign_ids.insert(expr.node.id());
            whole = Some(Site { frame: 0, ..rhs });
        } else if let Some(prop_name) = cjs_named_export_lhs(lhs)? {
            if whole.is_some() || props.contains_key(prop_name) {
                return Err(expr.gap("cjs_export", "non-conflicting CommonJS property exports"));
            }
            top_assign_ids.insert(expr.node.id());
            props.insert(prop_name, Site { frame: 0, ..rhs });
        }
    }

    let mut stack = vec![mod_root];
    while let Some(cur) = stack.pop() {
        if matches!(
            cur.kind(),
            "assignment_expression" | "augmented_assignment_expression"
        ) && !top_assign_ids.contains(&cur.node.id())
        {
            if let Some(lhs) = cur.field("left") {
                if touches_cjs_exports(lhs) {
                    return Err(cur.gap("cjs_export", "top-level unconditional CommonJS export"));
                }
            }
        }
        if cur.kind() == "call_expression" {
            if let (Some(callee), Some(args)) = (cur.field("function"), cur.field("arguments")) {
                if callee.text().trim() == "Object.assign" {
                    if let Some(first) = args.children().into_iter().next() {
                        if touches_cjs_exports(first) {
                            return Err(
                                cur.gap("cjs_export", "explicit CommonJS export without Object.assign")
                            );
                        }
                    }
                }
            }
        }
        for ch in cur.children() {
            stack.push(ch);
        }
    }

    if let Some(w) = whole {
        Ok(CjsExports::Whole(w))
    } else if !props.is_empty() {
        Ok(CjsExports::Props(props))
    } else {
        Err(mod_root.gap("cjs_export", "CommonJS module.exports or exports.<name>"))
    }
}

fn is_module_exports_node(s: Site<'_>) -> bool {
    let s = unwrap_transparent(s);
    if s.kind() != "member_expression" {
        return false;
    }
    let (Some(o), Some(p)) = (s.field("object"), s.field("property")) else {
        return false;
    };
    o.kind() == "identifier"
        && o.text() == "module"
        && p.text() == "exports"
        && is_unshadowed_ident(o, "module")
}

fn cjs_named_export_lhs<'a>(lhs: Site<'a>) -> ResultAt<'a, Option<&'a str>> {
    let lhs = unwrap_transparent(lhs);
    if !matches!(lhs.kind(), "member_expression" | "subscript_expression") {
        return Ok(None);
    }
    let Some(obj) = lhs.field("object") else {
        return Ok(None);
    };
    let is_exp = (obj.kind() == "identifier"
        && obj.text() == "exports"
        && is_unshadowed_ident(obj, "exports"))
        || is_module_exports_node(obj);
    if !is_exp {
        return Ok(None);
    }
    if lhs.kind() == "member_expression" {
        let prop = lhs.get("property")?;
        Ok(Some(static_prop_name(prop)?))
    } else {
        let idx = lhs.get("index")?;
        Ok(Some(static_index_literal(idx)?))
    }
}

fn touches_cjs_exports(mut s: Site<'_>) -> bool {
    loop {
        s = unwrap_transparent(s);
        if s.kind() == "identifier" {
            return (s.text() == "exports" && is_unshadowed_ident(s, "exports"))
                || (s.text() == "module" && is_unshadowed_ident(s, "module"));
        }
        match s.field("object") {
            Some(o) => s = o,
            None => return false,
        }
    }
}
