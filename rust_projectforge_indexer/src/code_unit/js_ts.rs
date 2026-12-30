//! JavaScript / TypeScript / TSX structural unit extractor (V2).
//! Preserves exact UTF-8 byte spans, isolates TypeScript type positions from runtime bindings,
//! supports qualified method selectors, ESM/CJS/namespace imports, expression unwrapping,
//! function definition/parameter spans, and cross-file target resolution.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tree_sitter::Parser;

use crate::ast_util::{unwrap_node, UnwrapFlags};
use super::resolve::{
    build_call_match, collect_cjs_pat_imports, extract_require_spec, unquote, CallResolutionKind,
    ResolveCtx, TargetRef,
};
use super::{
    ancestors, has_trailing_comma, kids, site, text, ExtractOptions, N,
    MAX_AST_DEPTH, MAX_AST_NODES, MAX_BINDINGS, MAX_SITES,
};

fn function(n: N<'_>) -> bool {
    matches!(
        n.kind(),
        "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "method_definition"
            | "arrow_function"
    )
}

fn scope(n: N<'_>) -> bool {
    function(n)
        || matches!(
            n.kind(),
            "program"
                | "statement_block"
                | "for_statement"
                | "for_in_statement"
                | "switch_body"
                | "catch_clause"
                | "class"
                | "class_declaration"
                | "abstract_class_declaration"
                | "class_static_block"
        )
}

fn is_type_only_container(kind: &str) -> bool {
    matches!(
        kind,
        "type_annotation"
            | "opting_type_annotation"
            | "type_alias_declaration"
            | "interface_declaration"
            | "type_parameters"
            | "type_arguments"
            | "implements_clause"
            | "extends_type_clause"
            | "ambient_declaration"
            | "index_signature"
            | "property_signature"
            | "method_signature"
            | "abstract_method_signature"
            | "call_signature"
            | "construct_signature"
            | "object_type"
            | "function_type"
            | "constructor_type"
            | "type_predicate"
            | "type_predicate_annotation"
            | "asserts"
            | "as_type"
            | "declare"
            | "module"
    )
}

#[allow(dead_code)]
fn is_in_type_position(n: N<'_>) -> bool {
    let mut cur = n;
    while let Some(p) = cur.parent() {
        let pk = p.kind();
        if is_type_only_container(pk) {
            return true;
        }
        if matches!(pk, "as_expression" | "satisfies_expression") {
            // Right-hand side of `expr as Type` / `expr satisfies Type` is a type, not a runtime read.
            if p.child_by_field_name("value").is_some_and(|v| v.id() != cur.id()) {
                return true;
            }
        }
        if pk == "type_assertion" {
            // `<Type>expr`: everything except the trailing expression is type-only.
            if let Some(last) = kids(p).last().copied() {
                if last.id() != cur.id() {
                    return true;
                }
            }
        }
        if pk == "import_statement" && has_keyword(p, "type") {
            return true;
        }
        if pk == "import_specifier" && has_keyword(p, "type") {
            return true;
        }
        if pk == "export_statement" && has_keyword(p, "type") {
            return true;
        }
        cur = p;
    }
    false
}

fn has_keyword(n: N<'_>, kw: &str) -> bool {
    let mut cur = n.walk();
    let hit = n.children(&mut cur).any(|c| !c.is_named() && c.kind() == kw);
    hit
}

fn assignment_container_name(node: N<'_>, src: &str) -> Option<String> {
    let assign = node
        .parent()
        .filter(|gp| gp.kind() == "assignment_expression")?;
    if assign.child_by_field_name("right") != Some(node) {
        return None;
    }
    let left = assign.child_by_field_name("left")?;
    if !matches!(left.kind(), "identifier" | "member_expression") {
        return None;
    }
    let lhs: String = text(left, src).split_whitespace().collect();
    if lhs.is_empty() || lhs.starts_with("this.") {
        return None;
    }
    Some(lhs)
}

fn owner_container_name(n: N<'_>, src: &str) -> Option<String> {
    for p in ancestors(n) {
        match p.kind() {
            "class_declaration" | "abstract_class_declaration" | "class" => {
                if let Some(name) = p.child_by_field_name("name") {
                    return Some(text(name, src).to_string());
                }
                if let Some(vd) = p.parent().filter(|gp| gp.kind() == "variable_declarator") {
                    if let Some(name) = vd.child_by_field_name("name") {
                        return Some(text(name, src).to_string());
                    }
                }
                return assignment_container_name(p, src);
            }
            "object" => {
                if let Some(vd) = p.parent().filter(|gp| gp.kind() == "variable_declarator") {
                    if let Some(name) = vd.child_by_field_name("name") {
                        if name.kind() == "identifier" {
                            return Some(text(name, src).to_string());
                        }
                    }
                }
                return assignment_container_name(p, src);
            }
            _ if function(p) => return None,
            _ => {}
        }
    }
    None
}

pub(crate) fn fn_names<'a>(n: N<'_>, src: &'a str) -> Option<(String, String)> {
    let short = if let Some(name) = n.child_by_field_name("name") {
        text(name, src).to_string()
    } else if let Some(p) = n.parent() {
        match p.kind() {
            "variable_declarator" => {
                let id = p.child_by_field_name("name")?;
                if id.kind() != "identifier" {
                    return None;
                }
                text(id, src).to_string()
            }
            "pair" => {
                let k = p.child_by_field_name("key")?;
                unquote(text(k, src)).unwrap_or(text(k, src)).to_string()
            }
            "assignment_expression" => {
                if p.child_by_field_name("right") != Some(n) {
                    return None;
                }
                let left = p.child_by_field_name("left")?;
                if left.kind() != "member_expression" {
                    return None;
                }
                let path: String = text(left, src).split_whitespace().collect();
                if path.is_empty() || path.starts_with("this.") {
                    return None;
                }
                let prop = left.child_by_field_name("property")?;
                return Some((text(prop, src).to_string(), path));
            }
            _ => return None,
        }
    } else {
        return None;
    };
    let qualified = if let Some(owner) = owner_container_name(n, src) {
        format!("{owner}.{short}")
    } else {
        short.clone()
    };
    Some((short, qualified))
}

fn pattern<'a>(n: N<'a>, out: &mut Vec<N<'a>>) {
    match n.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => out.push(n),
        "required_parameter" | "optional_parameter" => {
            if let Some(p) = n.child_by_field_name("pattern") {
                pattern(p, out);
            } else {
                for v in kids(n) {
                    if !is_type_only_container(v.kind())
                        && !matches!(
                            v.kind(),
                            "accessibility_modifier" | "override_modifier" | "readonly" | "decorator"
                        )
                    {
                        pattern(v, out);
                        break;
                    }
                }
            }
        }
        "pair_pattern" => {
            if let Some(v) = n.child_by_field_name("value") {
                pattern(v, out);
            }
        }
        "assignment_pattern" | "object_assignment_pattern" => {
            if let Some(v) = n.child_by_field_name("left") {
                pattern(v, out);
            }
        }
        "formal_parameters"
        | "array_pattern"
        | "object_pattern"
        | "rest_pattern"
        | "parenthesized_expression" => {
            for v in kids(n) {
                pattern(v, out);
            }
        }
        _ => {}
    }
}

fn parse_import_ref(spec: &str) -> Option<(&str, &str)> {
    let idx = spec.rfind('#')?;
    Some((&spec[..idx], &spec[idx + 1..]))
}

#[derive(Clone, Debug)]
struct JsImportMeta {
    syntax_tag: &'static str,
    imported: String,
    aliased: bool,
    target: Option<TargetRef>,
}

struct Names<'a> {
    src: &'a str,
    slots: HashMap<(usize, &'a str), Option<usize>>,
    decls: HashSet<usize>,
    rows: Vec<Value>,
    imports_meta: HashMap<usize, JsImportMeta>,
}

impl<'a> Names<'a> {
    fn add_one(
        &mut self,
        owner: N<'_>,
        id: N<'_>,
        kind: &str,
        import: Option<String>,
        target: Option<TargetRef>,
        top: bool,
    ) -> Option<usize> {
        self.decls.insert(id.id());
        let name = text(id, self.src);
        let idx = self.rows.len();
        let slot = self
            .slots
            .entry((owner.id(), name))
            .or_insert(Some(idx));
        if *slot != Some(idx) {
            if let Some(i) = slot.take() {
                self.rows[i]["ambiguous"] = json!(true);
            }
            return None;
        }
        let target_val = target
            .and_then(|t| serde_json::to_value(t).ok())
            .unwrap_or(Value::Null);
        self.rows.push(json!({
            "id": id.start_byte(),
            "name": name,
            "scope": owner.start_byte(),
            "top": top,
            "kind": kind,
            "import": import,
            "target": target_val,
            "line": id.start_position().row + 1,
            "writes": [],
            "reads": []
        }));
        Some(idx)
    }

    fn add_import(
        &mut self,
        owner: N<'_>,
        id: N<'_>,
        import: Option<String>,
        meta: JsImportMeta,
        top: bool,
    ) {
        let target = meta.target.clone();
        if let Some(idx) = self.add_one(owner, id, "import", import, target, top) {
            self.imports_meta.insert(idx, meta);
        }
    }

    fn add(
        &mut self,
        owner: N<'_>,
        pat: N<'_>,
        kind: &str,
        import: Option<String>,
        target: Option<TargetRef>,
        top: bool,
    ) {
        let mut ids = vec![];
        pattern(pat, &mut ids);
        for id in ids {
            self.add_one(owner, id, kind, import.clone(), target.clone(), top);
        }
    }

    fn resolve_in(
        &self,
        id: N<'_>,
        start_scope: usize,
        scope_parent: &HashMap<usize, usize>,
    ) -> Option<usize> {
        let name = text(id, self.src);
        let mut cur = Some(start_scope);
        while let Some(sc) = cur {
            if let Some(i) = self.slots.get(&(sc, name)) {
                return *i;
            }
            cur = scope_parent.get(&sc).copied();
        }
        None
    }
}

struct JsEntry<'a> {
    node: N<'a>,
    parent_kind: &'static str,
    decl_kind: Option<&'a str>,
    enclosing_scope: usize,
    enclosing_fn_scope: usize,
    fn_depth: u16,
    import_source: Option<&'a str>,
}

/// Single top-down DFS that prunes TypeScript type-only subtrees and precomputes O(1) lexical
/// scope parents, function depth, and enclosing import sources (eliminating O(N*depth^2)
/// `tree_sitter::Node::parent()` walks).
fn collect_js_entries<'a>(
    root: N<'a>,
    src: &'a str,
) -> Result<(Vec<JsEntry<'a>>, HashMap<usize, usize>, HashMap<usize, N<'a>>), String> {
    let mut entries: Vec<JsEntry<'a>> = Vec::new();
    let mut scope_parent: HashMap<usize, usize> = HashMap::new();
    let mut scope_nodes: HashMap<usize, N<'a>> = HashMap::new();
    scope_nodes.insert(root.id(), root);

    let mut stack: Vec<(
        N<'a>,
        &'static str,
        Option<&'a str>,
        usize,
        usize,
        u16,
        usize,
        Option<&'a str>,
    )> = vec![(root, "", None, root.id(), root.id(), 0, 0, None)];

    while let Some((n, pkind, dkind, enc_scope, enc_fn_scope, fn_depth, depth, imp_src)) = stack.pop() {
        if entries.len() >= MAX_AST_NODES || depth > MAX_AST_DEPTH {
            return Err("unit structure limit".into());
        }
        let nk = n.kind();
        if nk == "with_statement"
            || (matches!(nk, "identifier" | "shorthand_property_identifier_pattern")
                && text(n, src).contains('\\'))
        {
            return Err("unsupported dynamic scope or escaped identifier".into());
        }
        if is_type_only_container(nk) {
            continue;
        }
        if matches!(nk, "import_statement" | "import_specifier" | "export_statement")
            && has_keyword(n, "type")
        {
            continue;
        }

        entries.push(JsEntry {
            node: n,
            parent_kind: pkind,
            decl_kind: dkind,
            enclosing_scope: enc_scope,
            enclosing_fn_scope: enc_fn_scope,
            fn_depth,
            import_source: imp_src,
        });

        let child_scope = if scope(n) {
            if n.id() != root.id() {
                scope_parent.insert(n.id(), enc_scope);
            }
            scope_nodes.insert(n.id(), n);
            n.id()
        } else {
            enc_scope
        };
        let child_fn_scope = if function(n) || nk == "class_static_block" {
            n.id()
        } else {
            enc_fn_scope
        };
        let child_fn_depth = if function(n) {
            fn_depth.saturating_add(1)
        } else {
            fn_depth
        };
        let child_decl_kind = if matches!(nk, "lexical_declaration" | "variable_declaration") {
            n.child(0).map(|k| text(k, src))
        } else {
            None
        };
        let child_imp_src = if nk == "import_statement" {
            n.child_by_field_name("source").and_then(|s| unquote(text(s, src)))
        } else {
            imp_src
        };

        if matches!(nk, "as_expression" | "satisfies_expression") {
            if let Some(val) = n
                .child_by_field_name("value")
                .or_else(|| kids(n).first().copied())
            {
                stack.push((
                    val,
                    nk,
                    None,
                    child_scope,
                    child_fn_scope,
                    child_fn_depth,
                    depth + 1,
                    child_imp_src,
                ));
            }
            continue;
        }
        if nk == "type_assertion" {
            if let Some(last) = kids(n).last().copied() {
                stack.push((
                    last,
                    nk,
                    None,
                    child_scope,
                    child_fn_scope,
                    child_fn_depth,
                    depth + 1,
                    child_imp_src,
                ));
            }
            continue;
        }

        let children = kids(n);
        for ch in children.into_iter().rev() {
            stack.push((
                ch,
                nk,
                child_decl_kind,
                child_scope,
                child_fn_scope,
                child_fn_depth,
                depth + 1,
                child_imp_src,
            ));
        }
    }

    Ok((entries, scope_parent, scope_nodes))
}

fn resolve_target(
    ctx: Option<&ResolveCtx>,
    from_file: Option<&str>,
    spec: &str,
    exported: &str,
) -> Option<TargetRef> {
    let (ctx, from_file) = (ctx?, from_file?);
    ctx.resolve_js_ts(from_file, spec, exported)
}

fn build_def_info(target: N<'_>, src: &str, short: &str, qualified: &str) -> Value {
    let params_node = target.child_by_field_name("parameters");
    let mut param_rows = Vec::new();
    let (param_list_start, param_list_end, params_trailing_comma) = if let Some(pn) = params_node {
        for child in kids(pn) {
            if child.kind() == "decorator" || is_type_only_container(child.kind()) {
                continue;
            }
            let mut ids = Vec::new();
            pattern(child, &mut ids);
            let pname = if ids.len() == 1 {
                Some(text(ids[0], src).to_string())
            } else {
                None
            };
            let mut row = site(child);
            let pattern_node = child.child_by_field_name("pattern").unwrap_or(child);
            match pattern_node.kind() {
                "rest_pattern" => row["rest"] = json!(true),
                "this" => row["thisParam"] = json!(true),
                _ => {}
            }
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
    } else if let Some(single) = target.child_by_field_name("parameter") {
        let mut row = site(single);
        row["name"] = json!(text(single, src));
        param_rows.push(row);
        (None, None, false)
    } else {
        (None, None, false)
    };

    json!({
        "id": target.start_byte(),
        "kind": target.kind(),
        "name": short,
        "qualified": qualified,
        "line": target.start_position().row + 1,
        "start": target.start_byte(),
        "end": target.end_byte(),
        "paramListStart": param_list_start,
        "paramListEnd": param_list_end,
        "paramsTrailingComma": params_trailing_comma,
        "params": param_rows,
    })
}

fn collect_exports(root: N<'_>, src: &str, ctx: Option<&ResolveCtx>, from_file: Option<&str>) -> Vec<Value> {
    let mut exports = Vec::new();
    for child in kids(root) {
        if child.kind() == "export_statement" {
            if has_keyword(child, "type") {
                continue;
            }
            let source_spec = child
                .child_by_field_name("source")
                .and_then(|s| unquote(text(s, src)));
            let is_default = has_keyword(child, "default");
            if let Some(spec) = source_spec {
                let mut cur = child.walk();
                let mut saw_star = false;
                for c in child.children(&mut cur) {
                    if c.kind() == "*" {
                        saw_star = true;
                    } else if c.kind() == "namespace_export" {
                        if let Some(id) = kids(c).into_iter().next() {
                            let alias = text(id, src);
                            let target = resolve_target(ctx, from_file, spec, "*");
                            exports.push(json!({
                                "name": alias,
                                "kind": "reexport-namespace",
                                "source": spec,
                                "line": child.start_position().row + 1,
                                "target": target,
                            }));
                            saw_star = false;
                        }
                    }
                }
                if saw_star {
                    let target = resolve_target(ctx, from_file, spec, "*");
                    exports.push(json!({
                        "name": "*",
                        "kind": "reexport-all",
                        "source": spec,
                        "line": child.start_position().row + 1,
                        "target": target,
                    }));
                }
                if let Some(clause) = kids(child).into_iter().find(|k| k.kind() == "export_clause") {
                    for sp in kids(clause) {
                        if sp.kind() == "export_specifier" && !has_keyword(sp, "type") {
                            if let Some(orig) = sp.child_by_field_name("name") {
                                let alias = sp.child_by_field_name("alias").unwrap_or(orig);
                                let orig_name = text(orig, src);
                                let target = resolve_target(ctx, from_file, spec, orig_name);
                                exports.push(json!({
                                    "name": text(alias, src),
                                    "local": orig_name,
                                    "kind": "reexport",
                                    "source": spec,
                                    "line": sp.start_position().row + 1,
                                    "target": target,
                                }));
                            }
                        }
                    }
                }
                continue;
            }
            if is_default {
                let local = child
                    .child_by_field_name("declaration")
                    .and_then(|d| d.child_by_field_name("name"))
                    .or_else(|| {
                        child
                            .child_by_field_name("value")
                            .filter(|v| v.kind() == "identifier")
                    })
                    .map(|n| text(n, src));
                exports.push(json!({
                    "name": "default",
                    "local": local,
                    "kind": "default",
                    "line": child.start_position().row + 1,
                }));
                continue;
            }
            if let Some(decl) = child.child_by_field_name("declaration") {
                match decl.kind() {
                    "function_declaration"
                    | "generator_function_declaration"
                    | "class_declaration"
                    | "abstract_class_declaration" => {
                        if let Some(n) = decl.child_by_field_name("name") {
                            exports.push(json!({
                                "name": text(n, src),
                                "kind": decl.kind(),
                                "line": n.start_position().row + 1,
                            }));
                        }
                    }
                    "lexical_declaration" | "variable_declaration" => {
                        for d in kids(decl) {
                            if d.kind() == "variable_declarator" {
                                if let Some(pat) = d.child_by_field_name("name") {
                                    let mut ids = Vec::new();
                                    pattern(pat, &mut ids);
                                    for id in ids {
                                        exports.push(json!({
                                            "name": text(id, src),
                                            "kind": "variable",
                                            "line": id.start_position().row + 1,
                                        }));
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Some(clause) = kids(child).into_iter().find(|k| k.kind() == "export_clause") {
                for sp in kids(clause) {
                    if sp.kind() == "export_specifier" && !has_keyword(sp, "type") {
                        if let Some(orig) = sp.child_by_field_name("name") {
                            let alias = sp.child_by_field_name("alias").unwrap_or(orig);
                            exports.push(json!({
                                "name": text(alias, src),
                                "local": text(orig, src),
                                "kind": "named",
                                "line": sp.start_position().row + 1,
                            }));
                        }
                    }
                }
            }
        } else if child.kind() == "expression_statement" {
            if let Some(expr) = kids(child).into_iter().next() {
                if expr.kind() == "assignment_expression" {
                    if let (Some(left), Some(right)) = (
                        expr.child_by_field_name("left"),
                        expr.child_by_field_name("right"),
                    ) {
                        let lhs: String = text(left, src).split_whitespace().collect();
                        if lhs == "module.exports" {
                            if right.kind() == "object" {
                                for prop in kids(right) {
                                    if prop.kind() == "shorthand_property_identifier" {
                                        exports.push(json!({
                                            "name": text(prop, src),
                                            "local": text(prop, src),
                                            "kind": "cjs",
                                            "line": prop.start_position().row + 1,
                                        }));
                                    } else if prop.kind() == "pair" {
                                        if let Some(k) = prop.child_by_field_name("key") {
                                            let ktxt = unquote(text(k, src)).unwrap_or(text(k, src));
                                            exports.push(json!({
                                                "name": ktxt,
                                                "kind": "cjs",
                                                "line": prop.start_position().row + 1,
                                            }));
                                        }
                                    }
                                }
                            } else {
                                exports.push(json!({
                                    "name": "default",
                                    "kind": "cjs",
                                    "line": expr.start_position().row + 1,
                                }));
                            }
                        } else if let Some(prop) = lhs
                            .strip_prefix("exports.")
                            .or_else(|| lhs.strip_prefix("module.exports."))
                        {
                            if !prop.is_empty() && !prop.contains('.') {
                                exports.push(json!({
                                    "name": prop,
                                    "kind": "cjs",
                                    "line": expr.start_position().row + 1,
                                }));
                            }
                        }
                    }
                }
            }
        }
    }
    exports
}

pub(crate) fn extract(
    parser: &mut Parser,
    src: &str,
    opts: &ExtractOptions<'_>,
) -> Result<Value, String> {
    parser
        .set_language(&opts.lang.ts_language())
        .map_err(|e| e.to_string())?;
    let tree = parser.parse(src, None).ok_or("parse cancelled")?;
    let root = tree.root_node();
    if root.has_error() {
        return Err(format!("unit requires syntax-clean {}", opts.lang.name()));
    }
    let (entries, scope_parent, scope_nodes) = collect_js_entries(root, src)?;

    let mut def_info = Value::Null;
    let (target, target_fn_depth) = if let Some(s) = opts.symbol {
        let wants_qualified = s.contains('.');
        let mut hits: Vec<(N<'_>, u16, String, String)> = Vec::new();
        for e in &entries {
            let n = e.node;
            if !function(n) {
                continue;
            }
            let Some((short, qual)) = fn_names(n, src) else {
                continue;
            };
            let matched = if wants_qualified {
                qual == s
            } else {
                short == s || qual == s
            };
            if matched {
                hits.push((n, e.fn_depth, short, qual));
            }
        }
        if hits.is_empty() {
            return Err(format!("function not found: {s}"));
        }
        if hits.len() > 1 {
            let cands: Vec<&str> = hits.iter().map(|(_, _, _, q)| q.as_str()).take(6).collect();
            return Err(format!("ambiguous function: {s} (candidates: {})", cands.join(", ")));
        }
        let (node, depth, short, qual) = hits.remove(0);
        def_info = build_def_info(node, src, &short, &qual);
        (node, depth.saturating_add(1))
    } else {
        (root, 0)
    };

    let body = target.child_by_field_name("body").unwrap_or(target);
    let local = |n: N<'_>| n == target || n == body;
    let mut names = Names {
        src,
        slots: HashMap::new(),
        decls: HashSet::new(),
        rows: vec![],
        imports_meta: HashMap::new(),
    };
    let mut imports_table: Vec<Value> = Vec::new();
    let mut cjs_import_decls: HashSet<usize> = HashSet::new();

    // Pass 1: Collect all lexical declarations and imports (TS type-only subtrees already pruned).
    for e in &entries {
        let n = e.node;
        let field = |k: &str| n.child_by_field_name(k);
        let outer_node = scope_nodes.get(&e.enclosing_scope).copied().unwrap_or(root);
        if function(n) {
            if let Some(p) = field("parameters").or_else(|| field("parameter")) {
                names.add(n, p, "param", None, None, local(n));
            }
        }
        match n.kind() {
            "variable_declarator" | "for_in_statement" => {
                let (pat, k_opt) = if n.kind() == "variable_declarator" {
                    (field("name"), e.decl_kind)
                } else {
                    (field("left"), field("kind").map(|k| text(k, src)))
                };
                if let (Some(pat_n), Some(k)) = (pat, k_opt) {
                    let s = if k == "var" {
                        scope_nodes.get(&e.enclosing_fn_scope).copied().unwrap_or(root)
                    } else if n.kind() == "for_in_statement" {
                        n
                    } else {
                        outer_node
                    };
                    // Detect CJS `const { run: f } = require('./m')` or `const m = require('./m')`
                    if n.kind() == "variable_declarator" {
                        if let Some(val) = field("value").map(|v| unwrap_node(v, UnwrapFlags::VALUE_WITH_AWAIT)) {
                            if let Some(req_spec) = extract_require_spec(val, src) {
                                let mut cjs_map = HashMap::new();
                                collect_cjs_pat_imports(pat_n, src, req_spec, &mut cjs_map);
                                if !cjs_map.is_empty() {
                                    cjs_import_decls.insert(n.id());
                                    let mut ids = Vec::new();
                                    pattern(pat_n, &mut ids);
                                    for id in ids {
                                        let local_name = text(id, src);
                                        if let Some((spec, orig)) = cjs_map.get(local_name) {
                                            let imp_str = format!("{spec}#{orig}");
                                            let t = resolve_target(
                                                opts.resolve_ctx,
                                                opts.path,
                                                spec,
                                                orig,
                                            );
                                            imports_table.push(json!({
                                                "local": local_name,
                                                "imported": orig,
                                                "source": spec,
                                                "kind": "cjs",
                                                "line": id.start_position().row + 1,
                                                "target": t,
                                            }));
                                            names.add_import(
                                                s,
                                                id,
                                                Some(imp_str),
                                                JsImportMeta {
                                                    syntax_tag: "cjs",
                                                    imported: orig.clone(),
                                                    aliased: orig != "*"
                                                        && orig != "default"
                                                        && local_name != orig.as_str(),
                                                    target: t,
                                                },
                                                local(s),
                                            );
                                        } else {
                                            names.add_one(s, id, k, None, None, local(s));
                                        }
                                    }
                                    if names.rows.len() > MAX_BINDINGS {
                                        return Err("unit binding limit".into());
                                    }
                                    continue;
                                }
                            }
                        }
                    }
                    names.add(s, pat_n, k, None, None, local(s));
                }
            }
            "catch_clause" => {
                if let Some(p) = field("parameter") {
                    names.add(n, p, "catch", None, None, false);
                }
            }
            "function_declaration"
            | "generator_function_declaration"
            | "class_declaration"
            | "abstract_class_declaration" => {
                if let Some(id) = field("name") {
                    names.add(outer_node, id, n.kind(), None, None, local(outer_node));
                }
            }
            "function_expression" | "generator_function" | "class" => {
                if let Some(id) = field("name") {
                    names.add(n, id, n.kind(), None, None, false);
                }
            }
            "import_specifier" => {
                if let Some(original) = field("name") {
                    let id = field("alias").unwrap_or(original);
                    names.decls.insert(original.id());
                    let raw_spec = e.import_source;
                    let orig_name = text(original, src);
                    let spec = raw_spec.map(|sp| format!("{sp}#{orig_name}"));
                    let target_ref = raw_spec.and_then(|sp| {
                        resolve_target(opts.resolve_ctx, opts.path, sp, orig_name)
                    });
                    let local_name = text(id, src);
                    if let Some(sp) = raw_spec {
                        imports_table.push(json!({
                            "local": local_name,
                            "imported": orig_name,
                            "source": sp,
                            "kind": "esm",
                            "line": id.start_position().row + 1,
                            "target": target_ref,
                        }));
                    }
                    names.add_import(
                        root,
                        id,
                        spec,
                        JsImportMeta {
                            syntax_tag: "esm",
                            imported: orig_name.to_string(),
                            aliased: orig_name != "default" && local_name != orig_name,
                            target: target_ref,
                        },
                        local(root),
                    );
                }
            }
            "import_clause" => {
                let raw_spec = e.import_source;
                for id in kids(n).into_iter().filter(|p| p.kind() == "identifier") {
                    let spec = raw_spec.map(|sp| format!("{sp}#default"));
                    let target_ref = raw_spec.and_then(|sp| {
                        resolve_target(opts.resolve_ctx, opts.path, sp, "default")
                    });
                    if let Some(sp) = raw_spec {
                        imports_table.push(json!({
                            "local": text(id, src),
                            "imported": "default",
                            "source": sp,
                            "kind": "esm-default",
                            "line": id.start_position().row + 1,
                            "target": target_ref,
                        }));
                    }
                    names.add_import(
                        root,
                        id,
                        spec,
                        JsImportMeta {
                            syntax_tag: "esm",
                            imported: "default".to_string(),
                            aliased: false,
                            target: target_ref,
                        },
                        local(root),
                    );
                }
            }
            "namespace_import" => {
                let raw_spec = e.import_source;
                for id in kids(n).into_iter().filter(|p| p.kind() == "identifier") {
                    let spec = raw_spec.map(|sp| format!("{sp}#*"));
                    let target_ref = raw_spec.and_then(|sp| {
                        resolve_target(opts.resolve_ctx, opts.path, sp, "*")
                    });
                    if let Some(sp) = raw_spec {
                        imports_table.push(json!({
                            "local": text(id, src),
                            "imported": "*",
                            "source": sp,
                            "kind": "esm-namespace",
                            "line": id.start_position().row + 1,
                            "target": target_ref,
                        }));
                    }
                    names.add_import(
                        root,
                        id,
                        spec,
                        JsImportMeta {
                            syntax_tag: "esm",
                            imported: "*".to_string(),
                            aliased: false,
                            target: target_ref,
                        },
                        local(root),
                    );
                }
            }
            _ => {}
        }
        if names.rows.len() > MAX_BINDINGS {
            return Err("unit binding limit".into());
        }
    }

    let mut calls = vec![];
    let mut returns = vec![];
    let mut controls = super::Controls::default();
    let mut reads = super::ReadSites::default();
    let mut touched = HashSet::new();
    let mut plain_writes = HashSet::new();
    let mut unresolved = 0;

    // Pass 2: Extract writes, reads, calls, and returns inside `target` (O(1) scope/depth checks).
    for e in &entries {
        let n = e.node;
        if n.start_byte() < target.start_byte() || n.end_byte() > target.end_byte() {
            continue;
        }
        if !opts.include_nested && n != target && e.fn_depth > target_fn_depth {
            continue;
        }
        controls.visit(n, function)?;
        let field = |k: &str| n.child_by_field_name(k);
        match n.kind() {
            "variable_declarator"
            | "assignment_expression"
            | "augmented_assignment_expression"
            | "update_expression"
            | "for_in_statement" => {
                if n.kind() == "variable_declarator" && cjs_import_decls.contains(&n.id()) {
                    continue;
                }
                let init = n.kind() == "variable_declarator";
                let lhs = if init {
                    field("name")
                } else {
                    field("left").or_else(|| field("argument"))
                };
                let rhs = if init {
                    field("value")
                } else if n.kind() == "for_in_statement" {
                    None
                } else {
                    field("right")
                };
                if init && rhs.is_none() {
                    continue;
                }
                let resolve_scope = if n.kind() == "for_in_statement" {
                    n.id()
                } else {
                    e.enclosing_scope
                };
                if let Some(lhs) = lhs {
                    let mut ids = vec![];
                    pattern(lhs, &mut ids);
                    for id in ids {
                        if init || matches!(n.kind(), "assignment_expression" | "for_in_statement") {
                            plain_writes.insert(id.id());
                        }
                        if let Some(i) = names.resolve_in(id, resolve_scope, &scope_parent) {
                            touched.insert(i);
                            let call = rhs
                                .map(|v| unwrap_node(v, UnwrapFlags::VALUE_WITH_AWAIT))
                                .filter(|v| {
                                    v.kind() == "call_expression"
                                        && v.child_by_field_name("arguments")
                                            .is_some_and(|a| a.kind() == "arguments")
                                        && lhs == id
                                        && matches!(
                                            n.kind(),
                                            "variable_declarator" | "assignment_expression"
                                        )
                                })
                                .map(|v| v.end_byte());
                            let row = json!({
                                "line": id.start_position().row + 1,
                                "kind": n.kind(),
                                "call": call,
                                "branchId": super::owner(id, function),
                                "value": rhs.map(site)
                            });
                            names.rows[i]["writes"].as_array_mut().unwrap().push(row);
                        } else {
                            unresolved += 1;
                        }
                    }
                }
            }
            "identifier" | "shorthand_property_identifier"
                if !names.decls.contains(&n.id()) && !plain_writes.contains(&n.id()) =>
            {
                if matches!(
                    e.parent_kind,
                    "export_specifier"
                        | "import_specifier"
                        | "labeled_statement"
                        | "break_statement"
                        | "continue_statement"
                ) {
                    continue;
                }
                if let Some(i) = names.resolve_in(n, e.enclosing_scope, &scope_parent) {
                    touched.insert(i);
                    reads.record(&mut names.rows[i], n, src, function, opts.read_sites)?;
                }
            }
            "call_expression" => {
                let (Some(f), Some(args)) = (field("function"), field("arguments")) else {
                    continue;
                };
                if args.kind() != "arguments" {
                    continue;
                }
                let f_unwrapped = unwrap_node(f, UnwrapFlags::VALUE_WITH_AWAIT);
                let mut call_match: Option<(&'static str, Vec<&'static str>)> = None;
                let (binding_val, import_val, target_val) = if f_unwrapped.kind() == "identifier" {
                    let resolved = names.resolve_in(f_unwrapped, e.enclosing_scope, &scope_parent);
                    if let Some(i) = resolved {
                        touched.insert(i);
                        let mut tgt = names.rows[i]["target"].clone();
                        if let Some(meta) = names.imports_meta.get(&i) {
                            if let Some(t) = &meta.target {
                                let kind = if meta.imported == "default" {
                                    CallResolutionKind::ImportDefault
                                } else if meta.aliased {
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
                            }
                        } else if tgt.is_null()
                            && names.rows[i]["kind"].as_str() != Some("import")
                            && names.rows[i]["scope"].as_u64() == Some(root.start_byte() as u64)
                        {
                            if let Some(rel) = opts.path {
                                let sym_name = names.rows[i]["name"].as_str().unwrap_or("");
                                let t = TargetRef::new(
                                    rel.to_string(),
                                    sym_name.to_string(),
                                    vec![],
                                    true,
                                );
                                tgt = serde_json::to_value(&t).unwrap_or(Value::Null);
                                call_match = Some(build_call_match(
                                    CallResolutionKind::SameFileBinding,
                                    &t,
                                    None,
                                    false,
                                ));
                            }
                        }
                        (
                            names.rows[i]["id"].clone(),
                            names.rows[i]["import"].clone(),
                            tgt,
                        )
                    } else {
                        (Value::Null, Value::Null, Value::Null)
                    }
                } else if f_unwrapped.kind() == "member_expression" {
                    let mut b_val = Value::Null;
                    let mut imp_val = Value::Null;
                    let mut tgt_val = Value::Null;
                    if let (Some(obj), Some(prop)) = (
                        f_unwrapped.child_by_field_name("object"),
                        f_unwrapped.child_by_field_name("property"),
                    ) {
                        if matches!(prop.kind(), "property_identifier" | "identifier") {
                            let obj_u = unwrap_node(obj, UnwrapFlags::VALUE_WITH_AWAIT);
                            let prop_name = text(prop, src);
                            if obj_u.kind() == "identifier" {
                                if let Some(i) =
                                    names.resolve_in(obj_u, e.enclosing_scope, &scope_parent)
                                {
                                    touched.insert(i);
                                    b_val = names.rows[i]["id"].clone();
                                    if let Some(base_imp) = names.rows[i]["import"].as_str() {
                                        if let Some((spec, exported)) = parse_import_ref(base_imp) {
                                            if exported == "*" || exported == "default" {
                                                imp_val = json!(format!("{spec}#{prop_name}"));
                                                if let Some(t) = resolve_target(
                                                    opts.resolve_ctx,
                                                    opts.path,
                                                    spec,
                                                    prop_name,
                                                ) {
                                                    let syntax_tag = names
                                                        .imports_meta
                                                        .get(&i)
                                                        .map(|m| m.syntax_tag);
                                                    let local_aliased = names
                                                        .imports_meta
                                                        .get(&i)
                                                        .is_some_and(|m| m.aliased);
                                                    call_match = Some(build_call_match(
                                                        CallResolutionKind::NamespaceMember,
                                                        &t,
                                                        syntax_tag,
                                                        local_aliased,
                                                    ));
                                                    tgt_val = serde_json::to_value(t)
                                                        .unwrap_or(Value::Null);
                                                }
                                            }
                                        }
                                    }
                                }
                            } else if let Some(req_spec) = extract_require_spec(obj_u, src) {
                                // Inline CJS call: `require('./queryUnit').createUnitStore()`
                                imp_val = json!(format!("{req_spec}#{prop_name}"));
                                if let Some(t) = resolve_target(
                                    opts.resolve_ctx,
                                    opts.path,
                                    req_spec,
                                    prop_name,
                                ) {
                                    call_match = Some(build_call_match(
                                        CallResolutionKind::InlineRequire,
                                        &t,
                                        Some("cjs"),
                                        false,
                                    ));
                                    tgt_val = serde_json::to_value(t).unwrap_or(Value::Null);
                                }
                            }
                        }
                    }
                    (b_val, imp_val, tgt_val)
                } else {
                    (Value::Null, Value::Null, Value::Null)
                };

                let mut row = super::local_site(n, function);
                // Chained calls f()() share start bytes: use end_byte as independent unique call ID.
                row["id"] = json!(n.end_byte());
                row["callee"] = json!(text(f, src).chars().take(96).collect::<String>());
                row["binding"] = binding_val;
                row["import"] = import_val;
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
            "return_statement" => returns.push(super::local_site(n, function)),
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
    let exports_table = collect_exports(root, src, opts.resolve_ctx, opts.path);

    Ok(json!({
        "lang": opts.lang.name(),
        "def": def_info,
        "bindings": bindings,
        "calls": calls,
        "returns": returns,
        "branches": controls.branches,
        "throws": controls.throws,
        "imports": imports_table,
        "exports": exports_table,
        "unresolvedWrites": unresolved,
        "nestedFunctions": opts.include_nested
    }))
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use crate::lang::Lang;

    fn unit(s: &str) -> Value {
        extract(&mut Parser::new(), s, Some("work")).unwrap()
    }

    #[test]
    fn shadow_and_alias() {
        let s = "import {run as f} from './m.js'; function work(x){let plan=null; plan=f('🐳', x, /* ok */); {let plan; plan=f(2);} {const f=()=>3;plan=f()} return plan}";
        let u = unit(s);
        let main = u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["top"] == true && b["name"] == "plan")
            .unwrap();
        let calls = u["calls"].as_array().unwrap();
        assert_eq!(main["writes"].as_array().unwrap().len(), 3);
        assert_eq!(main["writes"][1]["call"], calls[0]["id"]);
        assert_eq!(calls[0]["import"], "./m.js#run");
        assert_eq!(calls[0]["trailingComma"], true);
        assert_eq!(calls[2]["import"], Value::Null);
        assert_eq!(
            &s[calls[0]["start"].as_u64().unwrap() as usize
                ..calls[0]["end"].as_u64().unwrap() as usize],
            "f('🐳', x, /* ok */)"
        );
    }

    #[test]
    fn boundaries() {
        let u = unit(
            "function work(){let x; if(ok){x=foo()()} function sub(){x=other()} return x}",
        );
        assert_eq!(u["calls"].as_array().unwrap().len(), 2);
        assert_ne!(u["calls"][0]["id"], u["calls"][1]["id"]);
        let x = u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "x")
            .unwrap();
        assert_eq!(x["writes"][0]["call"], u["calls"][0]["id"]);
        for src in ["function work(){} function work(){}", "function work( {"] {
            assert!(extract(&mut Parser::new(), src, Some("work")).is_err());
        }
    }

    #[test]
    fn typescript_types_isolated_and_cross_file_resolved() {
        let core = "export async function plan(input: string, limit?: number): Promise<number> { return input.length + (limit ?? 0); }\n";
        let barrel = "export { plan as runPlan } from './core.js';\n";
        let caller = r#"
import type { Plan } from './types';
import * as api from './barrel.js';
import { runPlan as go } from './barrel.js';

export class Worker {
    async execute(name: string, extra?: Plan): Promise<number> {
        let out: number = 0;
        out = await go<string>(name) as number;
        const alt = await api.runPlan(name, 2);
        return out + alt;
    }
}
"#;
        let ctx = ResolveCtx::from_virtual([
            ("src/core.ts", core),
            ("src/barrel.ts", barrel),
            ("src/caller.ts", caller),
        ]);
        let u = extract_unit(
            &mut Parser::new(),
            caller,
            ExtractOptions {
                lang: Lang::TypeScript,
                path: Some("src/caller.ts"),
                symbol: Some("Worker.execute"),
                resolve_ctx: Some(&ctx),
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap();
        assert_eq!(u["lang"], "typescript");
        assert_eq!(u["def"]["qualified"], "Worker.execute");
        assert_eq!(u["def"]["params"].as_array().unwrap().len(), 2);
        assert_eq!(u["def"]["params"][0]["name"], "name");
        assert_eq!(u["def"]["params"][1]["name"], "extra");
        // Type-only `import type { Plan }` must not become a runtime binding
        assert!(!u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["name"] == "Plan"));
        let out = u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "out")
            .unwrap();
        let calls = u["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        // `await go<string>(name) as number` unwraps cleanly to the call ID
        assert_eq!(out["writes"][1]["call"], calls[0]["id"]);
        assert_eq!(calls[0]["target"]["file"], "src/core.ts");
        assert_eq!(calls[0]["target"]["symbol"], "plan");
        // Namespace call `api.runPlan(...)` also resolves across barrel
        assert_eq!(calls[1]["import"], "./barrel.js#runPlan");
        assert_eq!(calls[1]["target"]["file"], "src/core.ts");
        assert_eq!(calls[1]["target"]["symbol"], "plan");
    }

    #[test]
    fn tsx_and_cjs_require_cross_file() {
        let helper = "function fmt(s) { return s.trim(); }\nmodule.exports = { fmt };\n";
        let view = r#"
const { fmt: clean } = require('./helper');
export function Card({ label }: { label: string }) {
    const text = clean(label);
    return <section data-label={label}>{text}</section>;
}
"#;
        let ctx = ResolveCtx::from_virtual([
            ("ui/helper.js", helper),
            ("ui/Card.tsx", view),
        ]);
        let u = extract_unit(
            &mut Parser::new(),
            view,
            ExtractOptions {
                lang: Lang::Tsx,
                path: Some("ui/Card.tsx"),
                symbol: Some("Card"),
                resolve_ctx: Some(&ctx),
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap();
        assert_eq!(u["lang"], "tsx");
        let calls = u["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["import"], "./helper#fmt");
        assert_eq!(calls[0]["target"]["file"], "ui/helper.js");
        assert_eq!(calls[0]["target"]["symbol"], "fmt");
        let label = u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "label")
            .unwrap();
        // `label` read in clean(label) and data-label={label}, NOT in `{ label: string }` type annotation
        assert_eq!(label["reads"].as_array().unwrap().len(), 2);

        // Inline CJS member call: `require('./helper').fmt(s)`
        let inline_js = "function go(s) { return require('./helper').fmt(s); }\n";
        let u_inline = extract_unit(
            &mut Parser::new(),
            inline_js,
            ExtractOptions {
                lang: Lang::JavaScript,
                path: Some("ui/inline.js"),
                symbol: Some("go"),
                resolve_ctx: Some(&ctx),
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap();
        let icalls = u_inline["calls"].as_array().unwrap();
        let fmt_call = icalls
            .iter()
            .find(|c| c["import"] == "./helper#fmt")
            .expect("inline require().fmt() must resolve");
        assert_eq!(fmt_call["target"]["file"], "ui/helper.js");
        assert_eq!(fmt_call["target"]["symbol"], "fmt");
    }

    #[test]
    fn cjs_assignment_container_qualified_names_and_ambiguous_candidates() {
        let src = r#"
class VCPTavern {
  stripEphemeralBlocks(messages) {
    return messages;
  }
}
module.exports = {
  stripEphemeralBlocks: (messages) => messages,
};
module.exports.helper = (x) => x + 1;
exports . run = () => 1;
function setup() {
  this.ignoreMe = () => 0;
}
"#;
        let run = |sym| {
            extract_unit(
                &mut Parser::new(),
                src,
                ExtractOptions {
                    lang: Lang::JavaScript,
                    path: Some("Plugin/VCPTavern/VCPTavern.js"),
                    symbol: Some(sym),
                    resolve_ctx: None,
                    include_nested: false,
                    read_sites: false,
                },
            )
        };
        let err = run("stripEphemeralBlocks").unwrap_err();
        assert_eq!(
            err,
            "ambiguous function: stripEphemeralBlocks (candidates: VCPTavern.stripEphemeralBlocks, module.exports.stripEphemeralBlocks)"
        );
        assert_eq!(
            run("VCPTavern.stripEphemeralBlocks").unwrap()["def"]["qualified"],
            "VCPTavern.stripEphemeralBlocks"
        );
        assert_eq!(
            run("module.exports.stripEphemeralBlocks").unwrap()["def"]["qualified"],
            "module.exports.stripEphemeralBlocks"
        );
        assert_eq!(
            run("module.exports.helper").unwrap()["def"]["qualified"],
            "module.exports.helper"
        );
        assert_eq!(
            run("exports.run").unwrap()["def"]["qualified"],
            "exports.run"
        );
        assert_eq!(run("this.ignoreMe").unwrap_err(), "function not found: this.ignoreMe");
    }
}

#[cfg(test)]
#[test]
fn positional_parameter_markers() {
    let src = "function f(this: Object, x: number, ...args: string[]) {}";
    let mut parser = tree_sitter::Parser::new();
    let table = super::extract_unit(&mut parser, src, super::ExtractOptions {
        path: Some("a.ts"), lang: crate::lang::Lang::TypeScript, symbol: Some("f"),
        resolve_ctx: None, include_nested: false,
        read_sites: false,
    }).unwrap();
    let params = &table["def"]["params"];
    assert_eq!(params[0]["thisParam"], true, "{params}");
    assert_eq!(params[2]["rest"], true, "{params}");
}
