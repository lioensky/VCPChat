//! Local + cross-file Rust structural facts for `code_unit`.
//! Models sequential `let` shadowing faithfully, isolates type/field/macro contexts,
//! supports `Type::method` impl targeting, `use` tree & scoped path resolution, and implicit tail returns.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tree_sitter::Parser;

use super::resolve::{
    build_call_match, flatten_rust_use_bindings, CallResolutionKind, ResolveCtx, TargetRef,
};
use super::{
    ancestors, collect_ast_nodes, has_trailing_comma, kids, site, text, ExtractOptions,
    MAX_BINDINGS, MAX_SITES, N,
};
use crate::lang::Lang;

fn is_fn(n: N<'_>) -> bool {
    matches!(n.kind(), "function_item" | "closure_expression")
}

fn fn_simple_name<'a>(n: N<'a>, src: &'a str) -> Option<&'a str> {
    if n.kind() != "function_item" {
        return None;
    }
    n.child_by_field_name("name").map(|v| text(v, src))
}

fn impl_type_name(n: N<'_>, src: &str) -> Option<String> {
    let ty = n.child_by_field_name("type")?;
    let raw = text(ty, src);
    let head = raw.split('<').next().unwrap_or("").trim();
    let tail = head.rsplit("::").next().unwrap_or(head).trim();
    (!tail.is_empty()).then(|| tail.to_string())
}

fn fn_qualified_name(n: N<'_>, src: &str) -> Option<String> {
    let simple = fn_simple_name(n, src)?;
    let mut parts = vec![simple.to_string()];
    for p in ancestors(n) {
        match p.kind() {
            "impl_item" => {
                if let Some(t) = impl_type_name(p, src) {
                    parts.push(t);
                }
            }
            "trait_item" | "mod_item" => {
                if let Some(name) = p.child_by_field_name("name") {
                    parts.push(text(name, src).to_string());
                }
            }
            _ => {}
        }
    }
    parts.reverse();
    Some(parts.join("::"))
}

fn matches_symbol(n: N<'_>, src: &str, symbol: &str) -> bool {
    if n.kind() != "function_item" {
        return false;
    }
    if symbol.contains("::") || symbol.contains('.') {
        let normalized = symbol.replace('.', "::");
        fn_qualified_name(n, src).as_deref() == Some(normalized.as_str())
    } else {
        fn_simple_name(n, src) == Some(symbol)
    }
}

fn extract_pattern_ids<'a>(n: N<'a>, out: &mut Vec<N<'a>>) {
    match n.kind() {
        "identifier" => out.push(n),
        "mut_pattern" | "ref_pattern" | "reference_pattern" | "box_pattern" => {
            for c in kids(n) {
                extract_pattern_ids(c, out);
            }
        }
        "tuple_pattern" | "slice_pattern" | "tuple_struct_pattern" | "or_pattern" => {
            for c in kids(n) {
                if n.kind() == "tuple_struct_pattern" && n.child_by_field_name("type") == Some(c) {
                    continue;
                }
                extract_pattern_ids(c, out);
            }
        }
        "struct_pattern" => {
            for c in kids(n) {
                if c.kind() == "field_pattern" {
                    if let Some(pat) = c.child_by_field_name("pattern") {
                        extract_pattern_ids(pat, out);
                    } else if let Some(name) = c.child_by_field_name("name") {
                        if matches!(name.kind(), "shorthand_field_identifier" | "identifier") {
                            out.push(name);
                        }
                    }
                }
            }
        }
        "captured_pattern" | "at_pattern" => {
            for c in kids(n) {
                extract_pattern_ids(c, out);
            }
        }
        "parameter" => {
            if let Some(pat) = n.child_by_field_name("pattern") {
                extract_pattern_ids(pat, out);
            }
        }
        "self_parameter" => {
            if let Some(s) = kids(n).into_iter().find(|c| c.kind() == "self") {
                out.push(s);
            } else {
                out.push(n);
            }
        }
        _ => {}
    }
}

fn unwrap_value_expr<'a>(mut n: N<'a>) -> N<'a> {
    loop {
        match n.kind() {
            "parenthesized_expression" | "try_expression" | "await_expression" => {
                if let Some(inner) = kids(n).into_iter().next() {
                    n = inner;
                    continue;
                }
                break;
            }
            "reference_expression" => {
                if let Some(inner) = n.child_by_field_name("value") {
                    n = inner;
                    continue;
                }
                break;
            }
            _ => break,
        }
    }
    n
}

fn build_def_info(target: N<'_>, src: &str, short: &str, qualified: &str) -> Value {
    let params_node = target.child_by_field_name("parameters");
    let mut param_rows = Vec::new();
    let (param_list_start, param_list_end, params_trailing_comma) = if let Some(pn) = params_node {
        for child in kids(pn) {
            let mut ids = Vec::new();
            extract_pattern_ids(child, &mut ids);
            let pname = if child.kind() == "self_parameter" {
                Some("self".to_string())
            } else if ids.len() == 1 {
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

#[derive(Clone, Debug)]
struct RustImportMeta {
    full_path: String,
    aliased: bool,
    target: Option<TargetRef>,
}

struct RustWalker<'a> {
    src: &'a str,
    from_rel: Option<&'a str>,
    target: N<'a>,
    target_body: Option<N<'a>>,
    resolve_ctx: Option<&'a ResolveCtx>,
    include_nested: bool,
    frames: Vec<HashMap<String, usize>>,
    rows: Vec<Value>,
    imports_meta: HashMap<usize, RustImportMeta>,
    imports_out: Vec<Value>,
    calls: Vec<Value>,
    returns: Vec<Value>,
    touched: HashSet<usize>,
    unresolved: usize,
    limit_err: Option<String>,
    reads: super::ReadSites,
    read_sites: bool,
}

impl<'a> RustWalker<'a> {
    fn in_target(&self, n: N<'_>) -> bool {
        n.start_byte() >= self.target.start_byte() && n.end_byte() <= self.target.end_byte()
    }

    fn is_top_scope(&self, scope_node: N<'_>) -> bool {
        scope_node == self.target || self.target_body == Some(scope_node)
    }

    fn resolve_name(&self, name: &str) -> Option<usize> {
        for frame in self.frames.iter().rev() {
            if let Some(&idx) = frame.get(name) {
                return Some(idx);
            }
        }
        None
    }

    fn resolve_rs_target(&self, path_str: &str) -> Option<TargetRef> {
        self.resolve_ctx?.resolve_rust(self.from_rel?, path_str)
    }

    fn declare(
        &mut self,
        scope_node: N<'_>,
        id: N<'_>,
        kind: &str,
        import: Option<String>,
        meta: Option<RustImportMeta>,
    ) -> Option<usize> {
        if self.rows.len() >= MAX_BINDINGS {
            self.limit_err = Some("unit binding limit".into());
            return None;
        }
        let name = if id.kind() == "self_parameter" {
            "self"
        } else {
            text(id, self.src)
        };
        if name == "_" {
            return None;
        }
        let target_val = meta
            .as_ref()
            .and_then(|m| m.target.as_ref())
            .and_then(|t| serde_json::to_value(t).ok())
            .unwrap_or(Value::Null);
        let idx = self.rows.len();
        self.rows.push(json!({
            "id": id.start_byte(),
            "name": name,
            "scope": scope_node.start_byte(),
            "top": self.is_top_scope(scope_node),
            "kind": kind,
            "import": import,
            "target": target_val,
            "line": id.start_position().row + 1,
            "writes": [],
            "reads": [],
        }));
        if let Some(frame) = self.frames.last_mut() {
            frame.insert(name.to_string(), idx);
        }
        if let Some(m) = meta {
            self.imports_meta.insert(idx, m);
        }
        Some(idx)
    }

    fn hoist_items(&mut self, container: N<'a>) {
        for child in kids(container) {
            match child.kind() {
                "use_declaration" => {
                    if let Some(arg) = child.child_by_field_name("argument") {
                        let mut flat = Vec::new();
                        flatten_rust_use_bindings(self.src, "", arg, &mut flat);
                        for (local, full_path) in flat {
                            if local == "*" || local.is_empty() {
                                self.imports_out.push(json!({
                                    "local": "*",
                                    "imported": "*",
                                    "source": full_path,
                                    "kind": "use-wildcard",
                                    "line": child.start_position().row + 1,
                                    "target": Value::Null,
                                }));
                                continue;
                            }
                            let resolved = self.resolve_rs_target(&full_path);
                            let imported_sym = full_path
                                .rsplit("::")
                                .next()
                                .unwrap_or(&full_path)
                                .to_string();
                            let label = format!("{full_path}#{imported_sym}");
                            let target_val = resolved
                                .as_ref()
                                .and_then(|t| serde_json::to_value(t).ok())
                                .unwrap_or(Value::Null);
                            let meta = RustImportMeta {
                                full_path: full_path.clone(),
                                aliased: local != imported_sym,
                                target: resolved.clone(),
                            };
                            if self.rows.len() >= MAX_BINDINGS {
                                self.limit_err = Some("unit binding limit".into());
                                return;
                            }
                            let idx = self.rows.len();
                            self.rows.push(json!({
                                "id": child.start_byte() + idx,
                                "name": local,
                                "scope": container.start_byte(),
                                "top": self.is_top_scope(container),
                                "kind": "use",
                                "import": label,
                                "target": target_val,
                                "line": child.start_position().row + 1,
                                "writes": [],
                                "reads": [],
                            }));
                            if let Some(frame) = self.frames.last_mut() {
                                frame.insert(local.clone(), idx);
                            }
                            self.imports_meta.insert(idx, meta);
                            self.imports_out.push(json!({
                                "local": local,
                                "imported": imported_sym,
                                "source": full_path,
                                "kind": "use",
                                "line": child.start_position().row + 1,
                                "target": resolved,
                            }));
                        }
                    }
                }
                "function_item" => {
                    if let Some(name) = child.child_by_field_name("name") {
                        self.declare(container, name, "function", None, None);
                    }
                }
                "const_item" | "static_item" => {
                    if let Some(name) = child.child_by_field_name("name") {
                        self.declare(container, name, child.kind(), None, None);
                    }
                }
                _ => {}
            }
        }
    }

    fn walk_stmt_or_expr(&mut self, n: N<'a>, scope_node: N<'a>) {
        if self.limit_err.is_some() {
            return;
        }
        if !self.include_nested && n != self.target && is_fn(n) && self.in_target(n) {
            return;
        }
        if self.include_nested && n != self.target && is_fn(n) && self.in_target(n) {
            self.frames.push(HashMap::new());
            if let Some(params) = n.child_by_field_name("parameters") {
                for p in kids(params) {
                    let mut ids = vec![];
                    extract_pattern_ids(p, &mut ids);
                    for id in ids {
                        self.declare(n, id, "param", None, None);
                    }
                }
            }
            if let Some(body) = n.child_by_field_name("body") {
                self.walk_stmt_or_expr(body, n);
            }
            self.frames.pop();
            return;
        }
        if matches!(
            n.kind(),
            "attribute_item"
                | "inner_attribute_item"
                | "type_arguments"
                | "type_parameters"
                | "where_clause"
                | "use_declaration"
                | "struct_item"
                | "enum_item"
                | "type_item"
                | "trait_item"
                | "macro_definition"
                | "macro_invocation"
        ) {
            return;
        }

        match n.kind() {
            "block" => {
                self.frames.push(HashMap::new());
                self.hoist_items(n);
                let children = kids(n);
                let is_target_body = self.target_body == Some(n);
                for (idx, child) in children.iter().copied().enumerate() {
                    if is_target_body && idx + 1 == children.len() {
                        let is_tail_expr = !matches!(
                            child.kind(),
                            "expression_statement"
                                | "let_declaration"
                                | "return_expression"
                                | "function_item"
                                | "use_declaration"
                                | "const_item"
                                | "static_item"
                                | "struct_item"
                                | "enum_item"
                                | "type_item"
                                | "impl_item"
                                | "mod_item"
                                | "for_expression"
                                | "while_expression"
                                | "loop_expression"
                                | "empty_statement"
                        );
                        if is_tail_expr {
                            let mut ret = super::local_site(child, is_fn);
                            ret["implicit"] = json!(true);
                            self.returns.push(ret);
                        }
                    }
                    self.walk_stmt_or_expr(child, n);
                }
                self.frames.pop();
            }
            "let_declaration" => {
                let value = n.child_by_field_name("value");
                let alt = n.child_by_field_name("alternative");
                // Evaluate RHS *before* binding LHS (Rust sequential shadowing).
                if let Some(v) = value {
                    self.walk_stmt_or_expr(v, scope_node);
                }
                if let Some(a) = alt {
                    self.walk_stmt_or_expr(a, scope_node);
                }
                if let Some(pat) = n.child_by_field_name("pattern") {
                    let mut ids = vec![];
                    extract_pattern_ids(pat, &mut ids);
                    let unwrapped = value.map(unwrap_value_expr);
                    for id in ids.iter().copied() {
                        if let Some(i) = self.declare(scope_node, id, "let", None, None) {
                            if let Some(v) = value {
                                if self.in_target(n) {
                                    self.touched.insert(i);
                                    let call = unwrapped
                                        .filter(|u| {
                                            u.kind() == "call_expression"
                                                && u.child_by_field_name("arguments")
                                                    .is_some_and(|a| a.kind() == "arguments")
                                                && (pat == id
                                                    || (pat.kind() == "mut_pattern"
                                                        && ids.len() == 1))
                                        })
                                        .map(|u| u.end_byte());
                                    let row = json!({
                                        "line": id.start_position().row + 1,
                                        "kind": "let_declaration",
                                        "call": call,
                                        "branchId": super::owner(id, is_fn),
                                        "value": site(v),
                                    });
                                    self.rows[i]["writes"].as_array_mut().unwrap().push(row);
                                }
                            }
                        }
                    }
                }
            }
            "assignment_expression" | "compound_assignment_expr" => {
                let lhs = n.child_by_field_name("left");
                let rhs = n.child_by_field_name("right");
                if let Some(r) = rhs {
                    self.walk_stmt_or_expr(r, scope_node);
                }
                if let Some(l) = lhs {
                    if l.kind() == "identifier" {
                        if self.in_target(n) {
                            if let Some(i) = self.resolve_name(text(l, self.src)) {
                                self.touched.insert(i);
                                if n.kind() == "compound_assignment_expr" {
                                    self.record_read(l);
                                }
                                let unwrapped = rhs.map(unwrap_value_expr);
                                let call = unwrapped
                                    .filter(|u| {
                                        u.kind() == "call_expression"
                                            && u.child_by_field_name("arguments")
                                                .is_some_and(|a| a.kind() == "arguments")
                                            && n.kind() == "assignment_expression"
                                    })
                                    .map(|u| u.end_byte());
                                let row = json!({
                                    "line": l.start_position().row + 1,
                                    "kind": n.kind(),
                                    "call": call,
                                    "branchId": super::owner(l, is_fn),
                                    "value": rhs.map(site),
                                });
                                self.rows[i]["writes"].as_array_mut().unwrap().push(row);
                            } else {
                                self.unresolved += 1;
                            }
                        }
                    } else {
                        self.walk_stmt_or_expr(l, scope_node);
                    }
                }
            }
            "for_expression" => {
                if let Some(val) = n.child_by_field_name("value") {
                    self.walk_stmt_or_expr(val, scope_node);
                }
                self.frames.push(HashMap::new());
                if let Some(pat) = n.child_by_field_name("pattern") {
                    let mut ids = vec![];
                    extract_pattern_ids(pat, &mut ids);
                    for id in ids {
                        if let Some(i) = self.declare(n, id, "for", None, None) {
                            if self.in_target(n) {
                                self.touched.insert(i);
                                self.rows[i]["writes"].as_array_mut().unwrap().push(json!({
                                    "line": id.start_position().row + 1,
                                    "kind": "for_expression",
                                    "call": Value::Null,
                                    "branchId": super::owner(id, is_fn),
                                    "value": Value::Null,
                                }));
                            }
                        }
                    }
                }
                if let Some(body) = n.child_by_field_name("body") {
                    self.walk_stmt_or_expr(body, n);
                }
                self.frames.pop();
            }
            "if_expression" => {
                let cond = n.child_by_field_name("condition");
                if let Some(lc) = cond.filter(|c| c.kind() == "let_condition") {
                    if let Some(val) = lc.child_by_field_name("value") {
                        self.walk_stmt_or_expr(val, scope_node);
                    }
                    self.frames.push(HashMap::new());
                    if let Some(pat) = lc.child_by_field_name("pattern") {
                        let mut ids = vec![];
                        extract_pattern_ids(pat, &mut ids);
                        for id in ids {
                            self.declare(lc, id, "if_let", None, None);
                        }
                    }
                    if let Some(cons) = n.child_by_field_name("consequence") {
                        self.walk_stmt_or_expr(cons, lc);
                    }
                    self.frames.pop();
                    if let Some(alt) = n.child_by_field_name("alternative") {
                        self.walk_stmt_or_expr(alt, scope_node);
                    }
                } else {
                    if let Some(c) = cond {
                        self.walk_stmt_or_expr(c, scope_node);
                    }
                    if let Some(cons) = n.child_by_field_name("consequence") {
                        self.walk_stmt_or_expr(cons, scope_node);
                    }
                    if let Some(alt) = n.child_by_field_name("alternative") {
                        self.walk_stmt_or_expr(alt, scope_node);
                    }
                }
            }
            "while_expression" => {
                let cond = n.child_by_field_name("condition");
                if let Some(lc) = cond.filter(|c| c.kind() == "let_condition") {
                    if let Some(val) = lc.child_by_field_name("value") {
                        self.walk_stmt_or_expr(val, scope_node);
                    }
                    self.frames.push(HashMap::new());
                    if let Some(pat) = lc.child_by_field_name("pattern") {
                        let mut ids = vec![];
                        extract_pattern_ids(pat, &mut ids);
                        for id in ids {
                            self.declare(lc, id, "while_let", None, None);
                        }
                    }
                    if let Some(body) = n.child_by_field_name("body") {
                        self.walk_stmt_or_expr(body, lc);
                    }
                    self.frames.pop();
                } else {
                    if let Some(c) = cond {
                        self.walk_stmt_or_expr(c, scope_node);
                    }
                    if let Some(body) = n.child_by_field_name("body") {
                        self.walk_stmt_or_expr(body, scope_node);
                    }
                }
            }
            "match_arm" => {
                self.frames.push(HashMap::new());
                if let Some(pat) = n.child_by_field_name("pattern") {
                    let mut ids = vec![];
                    for child in kids(pat) {
                        if child.kind() != "if_expression" {
                            extract_pattern_ids(child, &mut ids);
                        }
                    }
                    for id in ids {
                        self.declare(n, id, "match", None, None);
                    }
                    if let Some(guard) = pat.child_by_field_name("condition") {
                        self.walk_stmt_or_expr(guard, n);
                    }
                }
                if let Some(val) = n.child_by_field_name("value") {
                    self.walk_stmt_or_expr(val, n);
                }
                self.frames.pop();
            }
            "call_expression" => {
                if self.in_target(n) {
                    self.record_call(n);
                }
                if let Some(f) = n.child_by_field_name("function") {
                    let inner_f = if f.kind() == "generic_function" {
                        f.child_by_field_name("function").unwrap_or(f)
                    } else {
                        f
                    };
                    if inner_f.kind() == "field_expression" {
                        if let Some(val) = inner_f.child_by_field_name("value") {
                            self.walk_stmt_or_expr(val, scope_node);
                        }
                    } else if inner_f.kind() == "identifier" {
                        self.record_read(inner_f);
                    }
                }
                if let Some(args) = n.child_by_field_name("arguments") {
                    for arg in kids(args) {
                        self.walk_stmt_or_expr(arg, scope_node);
                    }
                }
            }
            "return_expression" => {
                if self.in_target(n) {
                    if self.calls.len() + self.returns.len() >= MAX_SITES {
                        self.limit_err = Some("unit site limit".into());
                        return;
                    }
                    self.returns.push(super::local_site(n, is_fn));
                }
                for child in kids(n) {
                    self.walk_stmt_or_expr(child, scope_node);
                }
            }
            "field_expression" | "field_initializer" => {
                if let Some(val) = n.child_by_field_name("value") {
                    self.walk_stmt_or_expr(val, scope_node);
                }
            }
            "shorthand_field_initializer" => {
                for child in kids(n) {
                    if child.kind() == "identifier" {
                        self.record_read(child);
                    }
                }
            }
            "scoped_identifier" => {}
            "identifier" | "self" => {
                self.record_read(n);
            }
            _ => {
                for child in kids(n) {
                    self.walk_stmt_or_expr(child, scope_node);
                }
            }
        }
    }

    fn record_read(&mut self, id: N<'_>) {
        if !self.in_target(id) {
            return;
        }
        let name = text(id, self.src);
        if let Some(i) = self.resolve_name(name) {
            self.touched.insert(i);
            if let Err(e) = self.reads.record(&mut self.rows[i], id, self.src, is_fn, self.read_sites) {
                self.limit_err = Some(e);
            }
        }
    }

    fn record_call(&mut self, n: N<'_>) {
        if self.calls.len() + self.returns.len() >= MAX_SITES {
            self.limit_err = Some("unit site limit".into());
            return;
        }
        let (Some(raw_f), Some(args)) = (
            n.child_by_field_name("function"),
            n.child_by_field_name("arguments"),
        ) else {
            return;
        };
        if args.kind() != "arguments" {
            return;
        }
        let f = if raw_f.kind() == "generic_function" {
            raw_f.child_by_field_name("function").unwrap_or(raw_f)
        } else {
            raw_f
        };

        let mut resolved_binding: Option<usize> = None;
        let mut import_label = Value::Null;
        let mut target_val = Value::Null;
        let mut call_match: Option<(&'static str, Vec<&'static str>)> = None;

        match f.kind() {
            "identifier" => {
                let name = text(f, self.src);
                resolved_binding = self.resolve_name(name);
                if let Some(i) = resolved_binding {
                    self.touched.insert(i);
                    import_label = self.rows[i]["import"].clone();
                    if let Some(meta) = self.imports_meta.get(&i) {
                        if let Some(t) = &meta.target {
                            let kind = if meta.aliased {
                                CallResolutionKind::ImportAlias
                            } else {
                                CallResolutionKind::ImportDirect
                            };
                            call_match = Some(build_call_match(
                                kind,
                                t,
                                Some("rust-use"),
                                meta.aliased,
                            ));
                            target_val = serde_json::to_value(t).unwrap_or(Value::Null);
                        }
                    } else if let Some(rel) = self.from_rel {
                        if self.rows[i]["kind"].as_str() == Some("function")
                            && self.rows[i]["scope"].as_u64() == Some(0)
                        {
                            let sym_name = self.rows[i]["name"].as_str().unwrap_or("");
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
            }
            "scoped_identifier" => {
                let path_str = text(f, self.src).trim();
                let mut expanded_path = path_str.to_string();
                let mut use_alias: Option<bool> = None;
                if let Some((head, rest)) = path_str.split_once("::") {
                    if let Some(i) = self.resolve_name(head) {
                        if let Some(meta) = self.imports_meta.get(&i) {
                            self.touched.insert(i);
                            resolved_binding = Some(i);
                            use_alias = Some(meta.aliased);
                            expanded_path = format!("{}::{rest}", meta.full_path);
                            import_label = json!(format!("{}#{rest}", meta.full_path));
                        }
                    }
                }
                if import_label.is_null() {
                    if let Some((mod_part, sym_part)) = expanded_path.rsplit_once("::") {
                        import_label = json!(format!("{mod_part}#{sym_part}"));
                    }
                }
                if let Some(t) = self.resolve_rs_target(&expanded_path) {
                    let (kind, syntax_tag, aliased) = match use_alias {
                        Some(a) => (CallResolutionKind::UseScopedPath, Some("rust-use"), a),
                        None => (CallResolutionKind::ScopedPath, None, false),
                    };
                    call_match = Some(build_call_match(kind, &t, syntax_tag, aliased));
                    target_val = serde_json::to_value(t).unwrap_or(Value::Null);
                }
            }
            _ => {}
        }

        let mut row = super::local_site(n, is_fn);
        row["id"] = json!(n.end_byte());
        row["callee"] = json!(text(raw_f, self.src).chars().take(96).collect::<String>());
        row["binding"] = resolved_binding
            .map(|i| self.rows[i]["id"].clone())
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
        self.calls.push(row);
    }
}

fn collect_exports(root: N<'_>, src: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for child in kids(root) {
        let is_pub = kids(child)
            .into_iter()
            .any(|c| c.kind() == "visibility_modifier");
        match child.kind() {
            "function_item" | "struct_item" | "enum_item" | "trait_item" | "const_item"
            | "static_item" | "type_item" | "mod_item"
                if is_pub =>
            {
                if let Some(name) = child.child_by_field_name("name") {
                    let s = text(name, src).to_string();
                    if seen.insert(s.clone()) {
                        out.push(json!({
                            "name": s,
                            "kind": child.kind(),
                            "line": child.start_position().row + 1,
                        }));
                    }
                }
            }
            "use_declaration" if is_pub => {
                if let Some(arg) = child.child_by_field_name("argument") {
                    let mut flat = Vec::new();
                    flatten_rust_use_bindings(src, "", arg, &mut flat);
                    for (local, full_path) in flat {
                        if !local.is_empty() && seen.insert(local.clone()) {
                            out.push(json!({
                                "name": local,
                                "kind": if local == "*" { "reexport-all" } else { "reexport" },
                                "source": full_path,
                                "line": child.start_position().row + 1,
                            }));
                        }
                    }
                }
            }
            "impl_item" => {
                if let (Some(ty), Some(body)) =
                    (impl_type_name(child, src), child.child_by_field_name("body"))
                {
                    for m in kids(body) {
                        if m.kind() == "function_item"
                            && kids(m)
                                .into_iter()
                                .any(|c| c.kind() == "visibility_modifier")
                        {
                            if let Some(name) = m.child_by_field_name("name") {
                                let q = format!("{ty}::{}", text(name, src));
                                if seen.insert(q.clone()) {
                                    out.push(json!({
                                        "name": q,
                                        "kind": "method",
                                        "line": m.start_position().row + 1,
                                    }));
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

pub(crate) fn extract(
    parser: &mut Parser,
    src: &str,
    opts: &ExtractOptions<'_>,
) -> Result<Value, String> {
    parser
        .set_language(&Lang::Rust.ts_language())
        .map_err(|e| e.to_string())?;
    let tree = parser.parse(src, None).ok_or("parse cancelled")?;
    let root = tree.root_node();
    if root.has_error() {
        return Err("unit requires syntax-clean Rust".into());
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
    let target_body = target.child_by_field_name("body");

    let mut walker = RustWalker {
        src,
        from_rel: opts.path,
        target,
        target_body,
        resolve_ctx: opts.resolve_ctx,
        include_nested: opts.include_nested,
        frames: vec![HashMap::new()],
        rows: vec![],
        imports_meta: HashMap::new(),
        imports_out: vec![],
        calls: vec![],
        returns: vec![],
        touched: HashSet::new(),
        unresolved: 0,
        limit_err: None,
        reads: super::ReadSites::default(),
        read_sites: opts.read_sites,
    };

    walker.hoist_items(root);

    let mut enclosing_mods: Vec<N<'_>> = ancestors(target)
        .filter(|p| p.kind() == "declaration_list")
        .collect();
    enclosing_mods.reverse();
    for m in enclosing_mods {
        walker.frames.push(HashMap::new());
        walker.hoist_items(m);
    }

    if target == root {
        fn walk_module<'a>(w: &mut RustWalker<'a>, container: N<'a>) {
            for child in kids(container) {
                match child.kind() {
                    "function_item" => {
                        w.frames.push(HashMap::new());
                        if let Some(params) = child.child_by_field_name("parameters") {
                            for p in kids(params) {
                                let mut ids = vec![];
                                extract_pattern_ids(p, &mut ids);
                                for id in ids {
                                    w.declare(child, id, "param", None, None);
                                }
                            }
                        }
                        if let Some(body) = child.child_by_field_name("body") {
                            w.walk_stmt_or_expr(body, child);
                        }
                        w.frames.pop();
                    }
                    "impl_item" | "mod_item" | "trait_item" => {
                        if let Some(body) = child.child_by_field_name("body") {
                            w.frames.push(HashMap::new());
                            w.hoist_items(body);
                            walk_module(w, body);
                            w.frames.pop();
                        }
                    }
                    _ => {}
                }
            }
        }
        walk_module(&mut walker, root);
    } else {
        walker.frames.push(HashMap::new());
        if let Some(params) = target.child_by_field_name("parameters") {
            for p in kids(params) {
                let mut ids = vec![];
                extract_pattern_ids(p, &mut ids);
                for id in ids {
                    walker.declare(target, id, "param", None, None);
                }
            }
        }
        if let Some(body) = target_body {
            walker.walk_stmt_or_expr(body, target);
        }
        walker.frames.pop();
    }

    if let Some(err) = walker.limit_err {
        return Err(err);
    }

    let bindings: Vec<_> = walker
        .rows
        .into_iter()
        .enumerate()
        .filter_map(|(i, r)| {
            let at = r["id"].as_u64()? as usize;
            (walker.touched.contains(&i)
                || (at >= target.start_byte() && at < target.end_byte() && r["top"] == true))
                .then_some(r)
        })
        .collect();

    // Rust file units already walk top-level functions, but not nested closures by default.
    let mut controls = super::Controls::default();
    for &n in &nodes {
        if !super::branch(n) || n.start_byte() < target.start_byte() || n.end_byte() > target.end_byte() { continue; }
        if !opts.include_nested {
            let mut fns = ancestors(n).take_while(|&p| p != target).filter(|&p| is_fn(p));
            if target == root && !fns.next().is_some_and(|p| p.kind() == "function_item") { continue; }
            if fns.next().is_some() { continue; }
        }
        controls.visit(n, is_fn)?;
    }
    Ok(json!({
        "lang": "rust",
        "branches": controls.branches,
        "throws": controls.throws,
        "def": def_info,
        "bindings": bindings,
        "calls": walker.calls,
        "returns": walker.returns,
        "imports": walker.imports_out,
        "exports": collect_exports(root, src),
        "unresolvedWrites": walker.unresolved,
        "nestedFunctions": opts.include_nested,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_sequential_shadowing_impl_method_and_cross_file() {
        let ctx = ResolveCtx::from_virtual([
            ("src/lib.rs", "pub mod planner;\npub mod worker;\n"),
            ("src/planner/mod.rs", "mod core;\npub use core::run;\n"),
            (
                "src/planner/core.rs",
                "pub fn run(n: usize) -> Result<usize, ()> { Ok(n) }\n",
            ),
        ]);
        let src = r#"
use crate::planner::run as f;
use crate::planner;

pub struct Engine;
impl Engine {
    pub fn work(&self, flag: bool, seed: usize) -> Result<usize, ()> {
        let mut plan = f(seed)?;
        let plan = planner::run(plan)?;
        let _nested = || {
            let _ = f(999);
        };
        if flag {
            return Ok(plan);
        }
        Ok(plan)
    }
}
"#;
        let opts = ExtractOptions {
            lang: Lang::Rust,
            path: Some("src/worker.rs"),
            symbol: Some("Engine::work"),
            resolve_ctx: Some(&ctx),
            include_nested: false,
            read_sites: false,
        };
        let u = extract(&mut Parser::new(), src, &opts).unwrap();
        assert_eq!(u["lang"], "rust");
        assert_eq!(u["def"]["qualified"], "Engine::work");
        assert_eq!(u["def"]["params"].as_array().unwrap().len(), 3);
        let p_end = u["def"]["paramListEnd"].as_u64().unwrap() as usize;
        assert_eq!(src.as_bytes()[p_end - 1], b')');

        let plans: Vec<_> = u["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|b| b["name"] == "plan")
            .collect();
        assert_eq!(plans.len(), 2);
        assert_ne!(plans[0]["id"], plans[1]["id"]);
        assert_eq!(plans[0]["writes"].as_array().unwrap().len(), 1);
        assert_eq!(plans[0]["reads"].as_array().unwrap().len(), 1);
        assert_eq!(plans[1]["writes"].as_array().unwrap().len(), 1);
        assert_eq!(plans[1]["reads"].as_array().unwrap().len(), 2);

        let calls = u["calls"].as_array().unwrap();
        let cross: Vec<_> = calls
            .iter()
            .filter(|c| c["target"]["file"] == "src/planner/core.rs")
            .collect();
        assert_eq!(cross.len(), 2);
        assert_eq!(cross[0]["target"]["symbol"], "run");
        assert_eq!(cross[1]["target"]["symbol"], "run");
        assert_eq!(plans[0]["writes"][0]["call"], cross[0]["id"]);
        assert_eq!(plans[1]["writes"][0]["call"], cross[1]["id"]);

        let returns = u["returns"].as_array().unwrap();
        assert_eq!(returns.len(), 2);
        assert_eq!(returns[1]["implicit"], true);
    }

    #[test]
    fn ambiguous_function_lists_qualified_candidates() {
        let src = "struct A;\nstruct B;\nimpl A { fn run(&self) -> u8 { 1 } }\nimpl B { fn run(&self) -> u8 { 2 } }\n";
        let err = extract(
            &mut Parser::new(),
            src,
            &ExtractOptions {
                lang: Lang::Rust,
                path: Some("lib.rs"),
                symbol: Some("run"),
                resolve_ctx: None,
                include_nested: false,
                read_sites: false,
            },
        )
        .unwrap_err();
        assert_eq!(err, "ambiguous function: run (candidates: A::run, B::run)");
    }
}
