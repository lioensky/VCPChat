//! Local + cross-file Python structural facts for `code_unit`.
//! Implements Python LEGB scoping (`global` / `nonlocal`), type-annotation isolation,
//! `Class.method` targeting, and cross-file module/re-export resolution.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tree_sitter::Parser;

use super::resolve::{
    build_call_match, parse_python_from_import, CallResolutionKind, ResolveCtx, TargetRef,
};
use super::{
    ancestors, collect_ast_nodes, has_trailing_comma, kids, site, text, ExtractOptions,
    MAX_BINDINGS, MAX_SITES, N,
};
use crate::lang::Lang;

fn is_fn(n: N<'_>) -> bool {
    matches!(n.kind(), "function_definition" | "lambda")
}

fn is_scope(n: N<'_>) -> bool {
    matches!(
        n.kind(),
        "module"
            | "function_definition"
            | "lambda"
            | "class_definition"
            | "list_comprehension"
            | "dictionary_comprehension"
            | "set_comprehension"
            | "generator_expression"
    )
}

fn is_comprehension(n: N<'_>) -> bool {
    matches!(
        n.kind(),
        "list_comprehension"
            | "dictionary_comprehension"
            | "set_comprehension"
            | "generator_expression"
    )
}

fn enclosing_scope<'a>(n: N<'a>, root: N<'a>) -> N<'a> {
    ancestors(n).find(|p| is_scope(*p)).unwrap_or(root)
}

/// Walrus operator (`:=`) binds in the enclosing non-comprehension scope.
fn walrus_scope<'a>(n: N<'a>, root: N<'a>) -> N<'a> {
    ancestors(n)
        .find(|p| is_scope(*p) && !is_comprehension(*p))
        .unwrap_or(root)
}

fn fn_simple_name<'a>(n: N<'a>, src: &'a str) -> Option<&'a str> {
    if n.kind() != "function_definition" {
        return None;
    }
    n.child_by_field_name("name").map(|v| text(v, src))
}

fn fn_qualified_name(n: N<'_>, src: &str) -> Option<String> {
    let simple = fn_simple_name(n, src)?;
    let mut parts = vec![simple.to_string()];
    for p in ancestors(n) {
        if p.kind() == "class_definition" {
            if let Some(cname) = p.child_by_field_name("name") {
                parts.push(text(cname, src).to_string());
            }
        } else if p.kind() == "function_definition" {
            if let Some(fname) = p.child_by_field_name("name") {
                parts.push(text(fname, src).to_string());
            }
        }
    }
    parts.reverse();
    Some(parts.join("."))
}

fn matches_symbol(n: N<'_>, src: &str, symbol: &str) -> bool {
    if n.kind() != "function_definition" {
        return false;
    }
    if symbol.contains('.') {
        fn_qualified_name(n, src).as_deref() == Some(symbol)
    } else {
        fn_simple_name(n, src) == Some(symbol)
    }
}

fn in_type_context(n: N<'_>) -> bool {
    let mut cur = n;
    while let Some(p) = cur.parent() {
        match p.kind() {
            "type" => return true,
            "function_definition" if p.child_by_field_name("return_type") == Some(cur) => {
                return true;
            }
            "typed_parameter" | "typed_default_parameter" | "assignment"
                if p.child_by_field_name("type") == Some(cur) =>
            {
                return true;
            }
            _ => {}
        }
        cur = p;
    }
    false
}

fn is_non_value_identifier(n: N<'_>) -> bool {
    let Some(p) = n.parent() else {
        return false;
    };
    match p.kind() {
        "attribute" => p.child_by_field_name("attribute") == Some(n),
        "keyword_argument" => p.child_by_field_name("name") == Some(n),
        "import_statement"
        | "import_from_statement"
        | "dotted_name"
        | "aliased_import"
        | "relative_import"
        | "global_statement"
        | "nonlocal_statement" => true,
        "function_definition" | "class_definition" => p.child_by_field_name("name") == Some(n),
        _ => false,
    }
}

fn extract_pattern_ids<'a>(n: N<'a>, out: &mut Vec<N<'a>>) {
    match n.kind() {
        "identifier" => out.push(n),
        "typed_parameter" | "default_parameter" | "typed_default_parameter" => {
            if let Some(name) = n.child_by_field_name("name") {
                extract_pattern_ids(name, out);
            } else {
                for c in kids(n) {
                    if c.kind() != "type" {
                        extract_pattern_ids(c, out);
                        break;
                    }
                }
            }
        }
        "list_splat_pattern"
        | "dictionary_splat_pattern"
        | "splat_pattern"
        | "pattern_list"
        | "tuple_pattern"
        | "list_pattern"
        | "parenthesized_expression"
        | "as_pattern_target" => {
            for c in kids(n) {
                extract_pattern_ids(c, out);
            }
        }
        "as_pattern" => {
            if let Some(alias) = n.child_by_field_name("alias") {
                extract_pattern_ids(alias, out);
            }
        }
        "parameters" | "lambda_parameters" => {
            for c in kids(n) {
                if !matches!(c.kind(), "positional_separator" | "keyword_separator") {
                    extract_pattern_ids(c, out);
                }
            }
        }
        _ => {}
    }
}

fn unwrap_value_expr<'a>(mut n: N<'a>) -> N<'a> {
    loop {
        match n.kind() {
            "parenthesized_expression" | "await" => {
                if let Some(inner) = kids(n).into_iter().next() {
                    n = inner;
                    continue;
                }
                break;
            }
            "assignment" => {
                if let Some(rhs) = n.child_by_field_name("right") {
                    n = rhs;
                    continue;
                }
                break;
            }
            _ => break,
        }
    }
    n
}

#[derive(Clone, Debug)]
struct ImportMeta {
    spec: String,
    imported: String, // "*" for module/submodule namespace import
    syntax_tag: &'static str,
    aliased: bool,
    target: Option<TargetRef>,
}

struct PyNames<'a> {
    src: &'a str,
    root_id: usize,
    slots: HashMap<(usize, &'a str), usize>,
    globals: HashMap<usize, HashSet<&'a str>>,
    nonlocals: HashMap<usize, HashSet<&'a str>>,
    decls: HashSet<usize>,
    rows: Vec<Value>,
    imports_meta: HashMap<usize, ImportMeta>,
}

impl<'a> PyNames<'a> {
    fn resolve_target_scope(&self, owner: N<'_>, name: &'a str) -> Option<usize> {
        if self
            .globals
            .get(&owner.id())
            .is_some_and(|s| s.contains(name))
        {
            return Some(self.root_id);
        }
        if self
            .nonlocals
            .get(&owner.id())
            .is_some_and(|s| s.contains(name))
        {
            for p in ancestors(owner).filter(|p| is_scope(*p) && p.id() != self.root_id) {
                if self.slots.contains_key(&(p.id(), name)) {
                    return Some(p.id());
                }
            }
            return None;
        }
        Some(owner.id())
    }

    fn ensure(
        &mut self,
        owner: N<'_>,
        id: N<'_>,
        kind: &str,
        import: Option<String>,
        meta: Option<ImportMeta>,
        top: bool,
    ) -> Option<usize> {
        let name = text(id, self.src);
        let scope_id = self.resolve_target_scope(owner, name)?;
        if let Some(&idx) = self.slots.get(&(scope_id, name)) {
            return Some(idx);
        }
        let idx = self.rows.len();
        self.slots.insert((scope_id, name), idx);
        let scope_start = if scope_id == self.root_id {
            0
        } else {
            owner.start_byte()
        };
        let is_top = if scope_id == owner.id() { top } else { false };
        let target_val = meta
            .as_ref()
            .and_then(|m| m.target.as_ref())
            .and_then(|t| serde_json::to_value(t).ok())
            .unwrap_or(Value::Null);
        self.rows.push(json!({
            "id": id.start_byte(),
            "name": name,
            "scope": scope_start,
            "top": is_top,
            "kind": kind,
            "import": import,
            "target": target_val,
            "line": id.start_position().row + 1,
            "writes": [],
            "reads": [],
        }));
        if let Some(m) = meta {
            self.imports_meta.insert(idx, m);
        }
        Some(idx)
    }

    fn resolve(&self, id: N<'_>) -> Option<usize> {
        let name = text(id, self.src);
        let mut cur_scope = ancestors(id).find(|p| is_scope(*p));
        while let Some(sc) = cur_scope {
            if self.globals.get(&sc.id()).is_some_and(|s| s.contains(name)) {
                return self.slots.get(&(self.root_id, name)).copied();
            }
            if !self
                .nonlocals
                .get(&sc.id())
                .is_some_and(|s| s.contains(name))
            {
                if let Some(&idx) = self.slots.get(&(sc.id(), name)) {
                    return Some(idx);
                }
            }
            // In Python LEGB, methods inside a class do not see the enclosing class body scope.
            cur_scope = ancestors(sc).find(|p| is_scope(*p) && p.kind() != "class_definition");
        }
        None
    }
}

fn build_def_info(target: N<'_>, src: &str, short: &str, qualified: &str) -> Value {
    let outer = target
        .parent()
        .filter(|p| p.kind() == "decorated_definition")
        .unwrap_or(target);
    let params_node = target.child_by_field_name("parameters");
    let mut param_rows = Vec::new();
    let (param_list_start, param_list_end, params_trailing_comma) = if let Some(pn) = params_node {
        for child in kids(pn) {
            if matches!(child.kind(), "positional_separator" | "keyword_separator") {
                continue;
            }
            let mut ids = Vec::new();
            extract_pattern_ids(child, &mut ids);
            let pname = if ids.len() == 1 {
                Some(text(ids[0], src).to_string())
            } else {
                None
            };
            let mut row = site(child);
            row["name"] = pname.map(Value::String).unwrap_or(Value::Null);
            param_rows.push(row);
        }
        let ends_paren = src.as_bytes().get(pn.end_byte().saturating_sub(1)) == Some(&b')');
        if ends_paren {
            (
                Some(pn.start_byte()),
                Some(pn.end_byte()),
                has_trailing_comma(pn, ")"),
            )
        } else {
            (None, None, false)
        }
    } else {
        (None, None, false)
    };

    json!({
        "id": outer.start_byte(),
        "kind": target.kind(),
        "name": short,
        "qualified": qualified,
        "line": outer.start_position().row + 1,
        "start": outer.start_byte(),
        "end": outer.end_byte(),
        "paramListStart": param_list_start,
        "paramListEnd": param_list_end,
        "paramsTrailingComma": params_trailing_comma,
        "params": param_rows,
    })
}

fn collect_exports(root: N<'_>, src: &str) -> Vec<Value> {
    let mut explicit_all: Option<HashSet<String>> = None;
    let mut top_defs: Vec<(String, String, usize)> = Vec::new();
    for child in kids(root) {
        let actual = if child.kind() == "decorated_definition" {
            child.child_by_field_name("definition").unwrap_or(child)
        } else {
            child
        };
        match actual.kind() {
            "function_definition" => {
                if let Some(name) = actual.child_by_field_name("name") {
                    top_defs.push((
                        text(name, src).to_string(),
                        "function".to_string(),
                        actual.start_position().row + 1,
                    ));
                }
            }
            "class_definition" => {
                if let Some(name) = actual.child_by_field_name("name") {
                    top_defs.push((
                        text(name, src).to_string(),
                        "class".to_string(),
                        actual.start_position().row + 1,
                    ));
                }
            }
            "expression_statement" => {
                if let Some(assign) = kids(actual)
                    .into_iter()
                    .next()
                    .filter(|c| c.kind() == "assignment")
                {
                    if let Some(lhs) = assign.child_by_field_name("left") {
                        if lhs.kind() == "identifier" {
                            let name = text(lhs, src);
                            if name == "__all__" {
                                if let Some(rhs) = assign.child_by_field_name("right") {
                                    let mut set = HashSet::new();
                                    for elem in kids(rhs) {
                                        if elem.kind() == "string" {
                                            let raw = text(elem, src)
                                                .trim_matches(|c| c == '\'' || c == '"');
                                            if !raw.is_empty() {
                                                set.insert(raw.to_string());
                                            }
                                        }
                                    }
                                    explicit_all = Some(set);
                                }
                            } else {
                                top_defs.push((
                                    name.to_string(),
                                    "variable".to_string(),
                                    actual.start_position().row + 1,
                                ));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (name, kind, line) in top_defs {
        let allowed = match &explicit_all {
            Some(set) => set.contains(&name),
            None => !name.starts_with('_'),
        };
        if allowed && seen.insert(name.clone()) {
            out.push(json!({"name": name, "kind": kind, "line": line}));
        }
    }
    out
}

fn resolve_py_target(
    ctx: Option<&ResolveCtx>,
    from_file: Option<&str>,
    module_spec: &str,
    name: &str,
) -> Option<TargetRef> {
    ctx?.resolve_python(from_file?, module_spec, name)
}

pub(crate) fn extract(
    parser: &mut Parser,
    src: &str,
    opts: &ExtractOptions<'_>,
) -> Result<Value, String> {
    parser
        .set_language(&Lang::Python.ts_language())
        .map_err(|e| e.to_string())?;
    let tree = parser.parse(src, None).ok_or("parse cancelled")?;
    let root = tree.root_node();
    if root.has_error() {
        return Err("unit requires syntax-clean Python".into());
    }
    let nodes = collect_ast_nodes(root, |_| None)?;

    let mut def_info = Value::Null;
    let target = if let Some(s) = opts.symbol {
        let mut hits: Vec<N<'_>> = nodes
            .iter()
            .copied()
            .filter(|n| matches_symbol(*n, src, s))
            .collect();
        if hits.is_empty() {
            return Err(format!("function not found: {s}"));
        }
        if hits.len() > 1 {
            let cands: Vec<String> = hits
                .iter()
                .map(|n| fn_qualified_name(*n, src).unwrap_or_else(|| s.to_string()))
                .take(6)
                .collect();
            return Err(format!("ambiguous function: {s} (candidates: {})", cands.join(", ")));
        }
        let first = hits.remove(0);
        let short = fn_simple_name(first, src).unwrap_or(s);
        let qual = fn_qualified_name(first, src).unwrap_or_else(|| short.to_string());
        def_info = build_def_info(first, src, short, &qual);
        first
    } else {
        root
    };

    let local_scope = |s: N<'_>| s == target;
    let mut names = PyNames {
        src,
        root_id: root.id(),
        slots: HashMap::new(),
        globals: HashMap::new(),
        nonlocals: HashMap::new(),
        decls: HashSet::new(),
        rows: vec![],
        imports_meta: HashMap::new(),
    };

    // Pass 1: collect `global` and `nonlocal` declarations per scope.
    for &n in &nodes {
        if n.kind() == "global_statement" {
            let owner = enclosing_scope(n, root);
            let entry = names.globals.entry(owner.id()).or_default();
            for c in kids(n) {
                if c.kind() == "identifier" {
                    entry.insert(text(c, src));
                }
            }
        } else if n.kind() == "nonlocal_statement" {
            let owner = enclosing_scope(n, root);
            let entry = names.nonlocals.entry(owner.id()).or_default();
            for c in kids(n) {
                if c.kind() == "identifier" {
                    entry.insert(text(c, src));
                }
            }
        }
    }

    // Pass 2: collect all bindings & imports.
    let mut imports_out: Vec<Value> = Vec::new();
    for &n in &nodes {
        let owner = enclosing_scope(n, root);
        match n.kind() {
            "function_definition" => {
                if let Some(id) = n.child_by_field_name("name") {
                    names.decls.insert(id.id());
                    names.ensure(owner, id, "function", None, None, local_scope(owner));
                }
                if let Some(params) = n.child_by_field_name("parameters") {
                    let mut ids = vec![];
                    extract_pattern_ids(params, &mut ids);
                    for id in ids {
                        names.decls.insert(id.id());
                        names.ensure(n, id, "param", None, None, local_scope(n));
                    }
                }
            }
            "lambda" => {
                if let Some(params) = n.child_by_field_name("parameters") {
                    let mut ids = vec![];
                    extract_pattern_ids(params, &mut ids);
                    for id in ids {
                        names.decls.insert(id.id());
                        names.ensure(n, id, "param", None, None, local_scope(n));
                    }
                }
            }
            "class_definition" => {
                if let Some(id) = n.child_by_field_name("name") {
                    names.decls.insert(id.id());
                    names.ensure(owner, id, "class", None, None, local_scope(owner));
                }
            }
            "import_statement" => {
                for item in kids(n) {
                    match item.kind() {
                        "dotted_name" => {
                            let full = text(item, src).trim();
                            let first_id = kids(item)
                                .into_iter()
                                .find(|c| c.kind() == "identifier")
                                .unwrap_or(item);
                            let local_name = text(first_id, src);
                            let resolved =
                                resolve_py_target(opts.resolve_ctx, opts.path, full, "*");
                            let meta = ImportMeta {
                                spec: full.to_string(),
                                imported: "*".to_string(),
                                syntax_tag: "py-import",
                                aliased: false,
                                target: resolved.clone(),
                            };
                            let label = format!("{full}#*");
                            names.decls.insert(first_id.id());
                            names.ensure(
                                owner,
                                first_id,
                                "import",
                                Some(label),
                                Some(meta),
                                local_scope(owner),
                            );
                            imports_out.push(json!({
                                "local": local_name,
                                "imported": "*",
                                "source": full,
                                "kind": "import",
                                "line": n.start_position().row + 1,
                                "target": resolved,
                            }));
                        }
                        "aliased_import" => {
                            let Some(mod_node) = item.child_by_field_name("name") else {
                                continue;
                            };
                            let Some(alias_node) = item.child_by_field_name("alias") else {
                                continue;
                            };
                            let full = text(mod_node, src).trim();
                            let local_name = text(alias_node, src);
                            let resolved =
                                resolve_py_target(opts.resolve_ctx, opts.path, full, "*");
                            let meta = ImportMeta {
                                spec: full.to_string(),
                                imported: "*".to_string(),
                                syntax_tag: "py-import",
                                aliased: local_name != full.rsplit('.').next().unwrap_or(full),
                                target: resolved.clone(),
                            };
                            let label = format!("{full}#*");
                            names.decls.insert(alias_node.id());
                            names.ensure(
                                owner,
                                alias_node,
                                "import",
                                Some(label),
                                Some(meta),
                                local_scope(owner),
                            );
                            imports_out.push(json!({
                                "local": local_name,
                                "imported": "*",
                                "source": full,
                                "kind": "import",
                                "line": n.start_position().row + 1,
                                "target": resolved,
                            }));
                        }
                        _ => {}
                    }
                }
            }
            "import_from_statement" => {
                let Some((base_mod, pairs)) = parse_python_from_import(n, src) else {
                    continue;
                };
                // Walk AST children after `import` to retain exact byte span for each binding node
                let mut cur = n.walk();
                let mut after_import = false;
                let mut bind_nodes: Vec<N<'_>> = Vec::new();
                for child in n.children(&mut cur) {
                    if child.kind() == "import" {
                        after_import = true;
                        continue;
                    }
                    if !after_import || child.is_extra() {
                        continue;
                    }
                    match child.kind() {
                        "dotted_name" | "identifier" => bind_nodes.push(child),
                        "aliased_import" => {
                            if let Some(a) = child
                                .child_by_field_name("alias")
                                .or_else(|| child.child_by_field_name("name"))
                            {
                                bind_nodes.push(a);
                            }
                        }
                        "wildcard_import" => bind_nodes.push(child),
                        _ => {}
                    }
                }
                for ((orig_name, local_name), bind_node) in pairs.into_iter().zip(bind_nodes) {
                    if orig_name == "*" {
                        imports_out.push(json!({
                            "local": "*",
                            "imported": "*",
                            "source": base_mod,
                            "kind": "from-wildcard",
                            "line": n.start_position().row + 1,
                            "target": Value::Null,
                        }));
                        continue;
                    }
                    let resolved =
                        resolve_py_target(opts.resolve_ctx, opts.path, &base_mod, &orig_name);
                    let is_submodule = resolved.as_ref().is_some_and(|r| r.symbol == "*");
                    let effective_spec = if is_submodule {
                        if base_mod.ends_with('.') {
                            format!("{base_mod}{orig_name}")
                        } else {
                            format!("{base_mod}.{orig_name}")
                        }
                    } else {
                        base_mod.clone()
                    };
                    let imported_label = if is_submodule {
                        "*".to_string()
                    } else {
                        orig_name.clone()
                    };
                    let label = format!("{base_mod}#{orig_name}");
                    let meta = ImportMeta {
                        spec: effective_spec,
                        imported: imported_label,
                        syntax_tag: "py-from-import",
                        aliased: local_name != orig_name,
                        target: resolved.clone(),
                    };
                    let bind_id = if bind_node.kind() == "dotted_name" {
                        kids(bind_node)
                            .into_iter()
                            .find(|c| c.kind() == "identifier")
                            .unwrap_or(bind_node)
                    } else {
                        bind_node
                    };
                    names.decls.insert(bind_id.id());
                    names.ensure(
                        owner,
                        bind_id,
                        "import",
                        Some(label),
                        Some(meta),
                        local_scope(owner),
                    );
                    imports_out.push(json!({
                        "local": local_name,
                        "imported": orig_name,
                        "source": base_mod,
                        "kind": "from-import",
                        "line": n.start_position().row + 1,
                        "target": resolved,
                    }));
                }
            }
            "assignment" => {
                if let Some(lhs) = n.child_by_field_name("left") {
                    let mut ids = vec![];
                    extract_pattern_ids(lhs, &mut ids);
                    for id in ids {
                        names.ensure(owner, id, "var", None, None, local_scope(owner));
                    }
                }
            }
            "named_expression" => {
                if let Some(lhs) = n.child_by_field_name("name") {
                    let ws = walrus_scope(n, root);
                    let mut ids = vec![];
                    extract_pattern_ids(lhs, &mut ids);
                    for id in ids {
                        names.ensure(ws, id, "walrus", None, None, local_scope(ws));
                    }
                }
            }
            "for_statement" | "for_in_clause" => {
                if let Some(lhs) = n.child_by_field_name("left") {
                    let mut ids = vec![];
                    extract_pattern_ids(lhs, &mut ids);
                    for id in ids {
                        names.ensure(owner, id, "for", None, None, local_scope(owner));
                    }
                }
            }
            "as_pattern" => {
                if let Some(alias) = n.child_by_field_name("alias") {
                    let mut ids = vec![];
                    extract_pattern_ids(alias, &mut ids);
                    for id in ids {
                        names.ensure(owner, id, "as", None, None, local_scope(owner));
                    }
                }
            }
            _ => {}
        }
        if names.rows.len() > MAX_BINDINGS {
            return Err("unit binding limit".into());
        }
    }

    // Pass 3: collect writes, reads, calls, returns within target (excluding nested functions).
    let mut calls = vec![];
    let mut returns = vec![];
    let mut controls = super::Controls::default();
    let mut reads = super::ReadSites::default();
    let mut touched = HashSet::new();
    let mut plain_writes = HashSet::new();
    let mut unresolved = 0usize;

    for &n in &nodes {
        if n.start_byte() < target.start_byte() || n.end_byte() > target.end_byte() {
            continue;
        }
        if !opts.include_nested && n != target && ancestors(n).take_while(|p| *p != target).any(is_fn) {
            continue;
        }
        controls.visit(n, is_fn)?;
        match n.kind() {
            "assignment" | "augmented_assignment" | "named_expression" | "for_statement" => {
                let lhs = if n.kind() == "named_expression" {
                    n.child_by_field_name("name")
                } else {
                    n.child_by_field_name("left")
                };
                let rhs = match n.kind() {
                    "named_expression" => n.child_by_field_name("value"),
                    "for_statement" => None,
                    _ => n.child_by_field_name("right"),
                };
                if n.kind() == "assignment" && rhs.is_none() {
                    continue;
                }
                if let Some(lhs) = lhs {
                    let mut ids = vec![];
                    extract_pattern_ids(lhs, &mut ids);
                    for id in ids {
                        if matches!(n.kind(), "assignment" | "named_expression" | "for_statement") {
                            plain_writes.insert(id.id());
                        }
                        if let Some(i) = names.resolve(id) {
                            touched.insert(i);
                            let call = rhs
                                .map(unwrap_value_expr)
                                .filter(|v| {
                                    v.kind() == "call"
                                        && v.child_by_field_name("arguments")
                                            .is_some_and(|a| a.kind() == "argument_list")
                                        && lhs == id
                                        && matches!(n.kind(), "assignment" | "named_expression")
                                })
                                .map(|v| v.end_byte());
                            let row = json!({
                                "line": id.start_position().row + 1,
                                "kind": n.kind(),
                                "call": call,
                                "branchId": super::owner(id, is_fn),
                                "value": rhs.map(site),
                            });
                            names.rows[i]["writes"].as_array_mut().unwrap().push(row);
                        } else {
                            unresolved += 1;
                        }
                    }
                }
            }
            "identifier"
                if !names.decls.contains(&n.id())
                    && !plain_writes.contains(&n.id())
                    && !in_type_context(n)
                    && !is_non_value_identifier(n) =>
            {
                if let Some(i) = names.resolve(n) {
                    touched.insert(i);
                    reads.record(&mut names.rows[i], n, src, is_fn, opts.read_sites)?;
                }
            }
            "call" => {
                let (Some(f), Some(args)) = (
                    n.child_by_field_name("function"),
                    n.child_by_field_name("arguments"),
                ) else {
                    continue;
                };
                if args.kind() != "argument_list" {
                    continue;
                }
                let mut resolved_binding: Option<usize> = None;
                let mut import_label = Value::Null;
                let mut target_val = Value::Null;
                let mut call_match: Option<(&'static str, Vec<&'static str>)> = None;

                if f.kind() == "identifier" {
                    resolved_binding = names.resolve(f);
                    if let Some(i) = resolved_binding {
                        touched.insert(i);
                        import_label = names.rows[i]["import"].clone();
                        if let Some(meta) = names.imports_meta.get(&i) {
                            if let Some(t) = &meta.target {
                                let kind = if meta.aliased {
                                    CallResolutionKind::ImportAlias
                                } else {
                                    CallResolutionKind::ImportDirect
                                };
                                call_match = Some(build_call_match(
                                    kind,
                                    t,
                                    Some(meta.syntax_tag),
                                    meta.aliased,
                                ));
                                target_val = serde_json::to_value(t).unwrap_or(Value::Null);
                            }
                        } else if let Some(rel) = opts.path {
                            let kind = names.rows[i]["kind"].as_str().unwrap_or("");
                            if matches!(kind, "function" | "class")
                                && names.rows[i]["scope"].as_u64() == Some(0)
                            {
                                let sym_name = names.rows[i]["name"].as_str().unwrap_or("");
                                let t = TargetRef::new(
                                    rel.to_string(),
                                    sym_name.to_string(),
                                    vec![],
                                    true,
                                );
                                target_val = serde_json::to_value(&t).unwrap_or(Value::Null);
                                call_match = Some(build_call_match(
                                    CallResolutionKind::SameFileBinding,
                                    &t,
                                    None,
                                    false,
                                ));
                            }
                        }
                    }
                } else if f.kind() == "attribute" {
                    if let (Some(obj), Some(prop)) = (
                        f.child_by_field_name("object"),
                        f.child_by_field_name("attribute"),
                    ) {
                        if obj.kind() == "identifier" {
                            if let Some(i) = names.resolve(obj) {
                                touched.insert(i);
                                resolved_binding = Some(i);
                                if let Some(meta) = names.imports_meta.get(&i) {
                                    if meta.imported == "*" {
                                        let prop_name = text(prop, src);
                                        import_label = json!(format!("{}#{prop_name}", meta.spec));
                                        if let Some(t) = resolve_py_target(
                                            opts.resolve_ctx,
                                            opts.path,
                                            &meta.spec,
                                            prop_name,
                                        ) {
                                            call_match = Some(build_call_match(
                                                CallResolutionKind::NamespaceMember,
                                                &t,
                                                Some(meta.syntax_tag),
                                                meta.aliased,
                                            ));
                                            target_val =
                                                serde_json::to_value(t).unwrap_or(Value::Null);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let mut row = super::local_site(n, is_fn);
                row["id"] = json!(n.end_byte());
                row["callee"] = json!(text(f, src).chars().take(96).collect::<String>());
                row["binding"] = resolved_binding
                    .map(|i| names.rows[i]["id"].clone())
                    .unwrap_or(Value::Null);
                row["import"] = import_label;
                row["target"] = target_val;
                if let Some((resolution, evidence)) = call_match {
                    row["resolution"] = json!(resolution);
                    row["evidence"] = json!(evidence);
                }
                row["args"] = Value::Array(kids(args).into_iter().map(site).collect());
                row["argListEnd"] = json!(args.end_byte());
                row["trailingComma"] = json!(has_trailing_comma(args, ")"));
                calls.push(row);
            }
            "return_statement" => returns.push(super::local_site(n, is_fn)),
            _ => {}
        }
        if calls.len() + returns.len() > MAX_SITES {
            return Err("unit site limit".into());
        }
    }

    let bindings: Vec<_> = names
        .rows
        .into_iter()
        .enumerate()
        .filter_map(|(i, r)| {
            let at = r["id"].as_u64()? as usize;
            (touched.contains(&i)
                || (at >= target.start_byte() && at < target.end_byte() && r["top"] == true))
                .then_some(r)
        })
        .collect();

    Ok(json!({
        "lang": "python",
        "def": def_info,
        "bindings": bindings,
        "calls": calls,
        "returns": returns,
        "branches": controls.branches,
        "throws": controls.throws,
        "imports": imports_out,
        "exports": collect_exports(root, src),
        "unresolvedWrites": unresolved,
        "nestedFunctions": opts.include_nested,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_legb_global_nonlocal_and_cross_file() {
        let ctx = ResolveCtx::from_virtual([
            ("pkg/__init__.py", "from .impl import run\n"),
            ("pkg/impl.py", "def run(x: int) -> int:\n    return x\n"),
            ("pkg/util.py", "def helper(v):\n    return v\n"),
        ]);
        let src = r#"
from . import run as f
import pkg.util as u

counter = 0

class Service:
    def work(self, flag: bool, count: int = 1) -> int:
        global counter
        plan: int = 0
        if flag:
            plan = f(count)
        counter = u.helper(plan)
        def sub():
            plan = f(999)
        return plan
"#;
        let opts = ExtractOptions {
            lang: Lang::Python,
            path: Some("pkg/worker.py"),
            symbol: Some("Service.work"),
            resolve_ctx: Some(&ctx),
            include_nested: false,
            read_sites: false,
        };
        let u = extract(&mut Parser::new(), src, &opts).unwrap();
        assert_eq!(u["lang"], "python");
        assert_eq!(u["def"]["qualified"], "Service.work");
        assert_eq!(u["def"]["params"].as_array().unwrap().len(), 3);
        let p_end = u["def"]["paramListEnd"].as_u64().unwrap() as usize;
        assert_eq!(src.as_bytes()[p_end - 1], b')');

        let bindings = u["bindings"].as_array().unwrap();
        assert!(!bindings.iter().any(|b| b["name"] == "bool" || b["name"] == "int"));
        let plan = bindings
            .iter()
            .find(|b| b["name"] == "plan" && b["top"] == true)
            .unwrap();
        assert_eq!(plan["writes"].as_array().unwrap().len(), 2);
        let counter = bindings.iter().find(|b| b["name"] == "counter").unwrap();
        assert_eq!(counter["top"], false);
        assert_eq!(counter["writes"].as_array().unwrap().len(), 1);

        let calls = u["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(counter["writes"][0]["call"], calls[1]["id"]);
        assert_eq!(calls[0]["target"]["file"], "pkg/impl.py");
        assert_eq!(calls[0]["target"]["symbol"], "run");
        assert_eq!(calls[1]["target"]["file"], "pkg/util.py");
        assert_eq!(calls[1]["target"]["symbol"], "helper");
    }

    #[test]
    fn python_nonlocal_and_walrus_scoping() {
        let src = r#"
def outer(items):
    acc = 0
    vals = [y for x in items if (y := x + 1) > 0]
    def bump():
        nonlocal acc
        acc += 1
        return acc
    return vals, acc
"#;
        let u_outer = extract(
            &mut Parser::new(),
            src,
            &ExtractOptions {
                lang: Lang::Python,
                path: Some("a.py"),
                symbol: Some("outer"),
                resolve_ctx: None,
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap();
        let outer_bindings = u_outer["bindings"].as_array().unwrap();
        // Walrus `y` inside list comprehension binds in `outer` (`top == true`)
        assert!(outer_bindings
            .iter()
            .any(|b| b["name"] == "y" && b["top"] == true && b["kind"] == "walrus"));
        // Nested `bump` write does NOT leak into `outer` when include_nested == false
        let acc_outer = outer_bindings.iter().find(|b| b["name"] == "acc").unwrap();
        assert_eq!(acc_outer["writes"].as_array().unwrap().len(), 1);

        let u_inner = extract(
            &mut Parser::new(),
            src,
            &ExtractOptions {
                lang: Lang::Python,
                path: Some("a.py"),
                symbol: Some("outer.bump"),
                resolve_ctx: None,
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap();
        let acc_inner = u_inner["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "acc")
            .unwrap();
        // `nonlocal acc` resolves to `outer`'s binding (`top == false` in `bump`)
        assert_eq!(acc_inner["top"], false);
        assert_eq!(acc_inner["writes"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn ambiguous_function_lists_qualified_candidates() {
        let src = "class A:\n    def run(self):\n        return 1\n\nclass B:\n    def run(self):\n        return 2\n";
        let err = extract(
            &mut Parser::new(),
            src,
            &ExtractOptions {
                lang: Lang::Python,
                path: Some("a.py"),
                symbol: Some("run"),
                resolve_ctx: None,
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap_err();
        assert_eq!(err, "ambiguous function: run (candidates: A.run, B.run)");
    }
}
