//! 符号契约提取与零噪声跨文件契约对账引擎（ProjectForge V5 · 路线 1）。
//!
//! - `extract_js_contracts`: 从 JS/TS Tree-sitter AST 提取函数的参数序列、解构键集与显式对象字面量返回键集。
//! - `project_file_contracts`: 解析当前文件直接导入的本地模块，返回紧凑的外部符号契约摘要（供 ReadCode/Outline 伴随投影）。
//! - `check_file_contracts`: 对提案源码执行高确定性三类错位检查（缺失导出成员 / 解构参数键错位 / 显式返回键错位），
//!   凡存在 rest/spread/wildcard 等动态不确定性时一律放行，坚持宁漏勿误报。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use tree_sitter::{Node, Parser};

use crate::ast_util::{strip_quotes_basic, unwrap_node, UnwrapFlags};
use crate::facts::types::{dfs, ContractDigest};
use crate::facts::DEFAULT_BRIDGE_GLOBALS;
use crate::lang::{Family, Lang, JS_EXTS};
use crate::path_util::{
    normalize_rel_preserving_parents as normalize_rel, posix_dirname, posix_join_preserving,
};
use crate::scan::Cache;
use crate::symbols::{parse, prepare_source};

const MAX_KEYS: usize = 16;
const BUILTIN_PROPS: &[&str] = &[
    "then", "catch", "finally", "toString", "valueOf", "hasOwnProperty", "constructor",
    "length", "map", "filter", "forEach", "reduce", "slice", "join", "push", "pop",
    "includes", "indexOf", "find", "some", "every", "keys", "values", "entries",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedContract {
    pub target_path: String,
    pub name: String,
    pub line: usize,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractMismatch {
    /// missing_member | unknown_param_key | unknown_return_key
    pub kind: &'static str,
    pub line: usize,
    pub target_path: String,
    pub symbol: String,
    pub got: String,
    pub expected: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    pub message: String,
}

fn node_text<'a>(src: &'a [u8], n: Node) -> &'a str {
    n.utf8_text(src).unwrap_or("")
}

fn unquote(raw: &str) -> String {
    strip_quotes_basic(raw)
        .unwrap_or_else(|| raw.trim())
        .to_string()
}

fn push_unique(vec: &mut Vec<String>, item: String) {
    if !item.is_empty() && vec.len() < MAX_KEYS && !vec.contains(&item) {
        vec.push(item);
    }
}

fn push_unique_bounded(vec: &mut Vec<String>, item: String, overflow: &mut bool) {
    if item.is_empty() || vec.contains(&item) {
        return;
    }
    if vec.len() >= MAX_KEYS {
        *overflow = true;
        return;
    }
    vec.push(item);
}

fn unwrap_parens(node: Node) -> Node {
    unwrap_node(node, UnwrapFlags::PARENS_ONLY)
}

fn collect_object_literal_keys(src: &[u8], obj: Node, out: &mut Vec<String>, dynamic: &mut bool) {
    let mut oc = obj.walk();
    for prop in obj.named_children(&mut oc) {
        match prop.kind() {
            "pair" => {
                if let Some(k) = prop.child_by_field_name("key") {
                    if k.kind() == "computed_property_name" {
                        *dynamic = true;
                    } else {
                        push_unique_bounded(out, unquote(node_text(src, k)), dynamic);
                    }
                }
            }
            "shorthand_property_identifier" => {
                push_unique_bounded(out, node_text(src, prop).trim().to_string(), dynamic);
            }
            "method_definition" => {
                if let Some(name) = prop.child_by_field_name("name") {
                    if name.kind() == "computed_property_name" {
                        *dynamic = true;
                    } else {
                        push_unique_bounded(out, unquote(node_text(src, name)), dynamic);
                    }
                }
            }
            "spread_element" => {
                *dynamic = true;
            }
            _ => {}
        }
    }
}

fn extract_object_pattern_keys(src: &[u8], pattern: Node, out: &mut Vec<String>, has_rest: &mut bool) {
    let mut cursor = pattern.walk();
    for child in pattern.named_children(&mut cursor) {
        match child.kind() {
            "shorthand_property_identifier_pattern" => {
                push_unique_bounded(out, node_text(src, child).trim().to_string(), has_rest);
            }
            "pair_pattern" => {
                if let Some(k) = child.child_by_field_name("key") {
                    if k.kind() == "computed_property_name" {
                        *has_rest = true;
                    } else {
                        push_unique_bounded(out, unquote(node_text(src, k)), has_rest);
                    }
                }
            }
            "object_assignment_pattern" => {
                if let Some(left) = child.child_by_field_name("left") {
                    if left.kind() == "shorthand_property_identifier_pattern" || left.kind() == "identifier" {
                        push_unique_bounded(out, node_text(src, left).trim().to_string(), has_rest);
                    }
                }
            }
            "rest_pattern" => {
                *has_rest = true;
            }
            _ => {}
        }
    }
}

fn extract_params(src: &[u8], fn_node: Node) -> (Vec<String>, Vec<String>, Option<usize>, bool) {
    let mut params = Vec::new();
    let mut param_keys = Vec::new();
    let mut param_object_index = None;
    let mut obj_param_count = 0usize;
    let mut has_rest = false;
    let Some(param_node) = fn_node
        .child_by_field_name("parameters")
        .or_else(|| fn_node.child_by_field_name("parameter"))
    else {
        return (params, param_keys, param_object_index, has_rest);
    };
    if param_node.kind() == "identifier" {
        params.push(node_text(src, param_node).trim().to_string());
        return (params, param_keys, param_object_index, has_rest);
    }
    let mut cursor = param_node.walk();
    let mut param_idx = 0usize;
    for child in param_node.named_children(&mut cursor) {
        if child.kind() == "comment" {
            continue;
        }
        let core = match child.kind() {
            "assignment_pattern" => child.child_by_field_name("left").unwrap_or(child),
            "required_parameter" | "optional_parameter" => child.child_by_field_name("pattern").unwrap_or(child),
            _ => child,
        };
        match core.kind() {
            "identifier" => push_unique(&mut params, node_text(src, core).trim().to_string()),
            "rest_pattern" => {
                has_rest = true;
                push_unique(&mut params, node_text(src, core).trim().to_string());
            }
            "object_pattern" => {
                obj_param_count += 1;
                let mut local_keys = Vec::new();
                let mut local_rest = false;
                extract_object_pattern_keys(src, core, &mut local_keys, &mut local_rest);
                let preview = if local_keys.is_empty() {
                    "{}".to_string()
                } else {
                    format!("{{ {} }}", local_keys.iter().take(6).cloned().collect::<Vec<_>>().join(", "))
                };
                push_unique(&mut params, preview);
                if obj_param_count == 1 {
                    param_object_index = Some(param_idx);
                    param_keys = local_keys;
                    has_rest |= local_rest;
                } else {
                    // 多处对象解构参数时保守放弃严格实参键检查，宁漏勿误报
                    param_object_index = None;
                    param_keys.clear();
                    has_rest = true;
                }
            }
            "array_pattern" => push_unique(&mut params, "[...]".to_string()),
            _ => {}
        }
        param_idx += 1;
    }
    (params, param_keys, param_object_index, has_rest)
}

fn collect_return_object_keys(src: &[u8], node: Node, out: &mut Vec<String>, dynamic_return: &mut bool) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur != node
            && matches!(
                cur.kind(),
                "function_declaration"
                    | "generator_function_declaration"
                    | "function_expression"
                    | "function"
                    | "arrow_function"
                    | "method_definition"
                    | "class_declaration"
                    | "class"
            )
        {
            continue;
        }
        if cur.kind() == "return_statement" {
            let mut c = cur.walk();
            if let Some(expr) = cur.named_children(&mut c).find(|k| k.kind() != "comment") {
                let inner = unwrap_parens(expr);
                if inner.kind() == "object" {
                    collect_object_literal_keys(src, inner, out, dynamic_return);
                } else if !matches!(inner.kind(), "null" | "undefined") {
                    *dynamic_return = true;
                }
            }
            continue;
        }
        let mut c = cur.walk();
        for child in cur.named_children(&mut c) {
            stack.push(child);
        }
    }
}

/// 从 JS/TS AST 提取符号契约摘要（参数、解构键、确定性对象字面量返回键）。
pub fn extract_js_contracts(src: &[u8], root: Node, line_offset: usize) -> Vec<ContractDigest> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    dfs(root, |n| {
        let (name_opt, fn_node) = match n.kind() {
            "function_declaration" | "generator_function_declaration" => (
                n.child_by_field_name("name").map(|id| node_text(src, id).trim().to_string()),
                n,
            ),
            "method_definition" => (
                n.child_by_field_name("name").map(|id| node_text(src, id).trim().to_string()),
                n,
            ),
            "variable_declarator" => {
                let Some(val) = n.child_by_field_name("value") else { return; };
                if !matches!(val.kind(), "arrow_function" | "function_expression" | "function") {
                    return;
                }
                (
                    n.child_by_field_name("name")
                        .filter(|id| id.kind() == "identifier")
                        .map(|id| node_text(src, id).trim().to_string()),
                    val,
                )
            }
            _ => return,
        };
        let Some(name) = name_opt.filter(|s| !s.is_empty() && s != "constructor") else {
            return;
        };
        let line = n.start_position().row + 1 + line_offset;
        if !seen.insert((name.clone(), line)) {
            return;
        }
        let (params, param_keys, param_object_index, has_rest) = extract_params(src, fn_node);
        let mut return_keys = Vec::new();
        let mut dynamic_return = false;
        if let Some(body) = fn_node.child_by_field_name("body") {
            let body_inner = unwrap_parens(body);
            if body_inner.kind() == "object" {
                collect_object_literal_keys(src, body_inner, &mut return_keys, &mut dynamic_return);
            } else if body.kind() == "statement_block" {
                collect_return_object_keys(src, body, &mut return_keys, &mut dynamic_return);
            }
        }
        if dynamic_return {
            return_keys.clear();
        }
        if params.is_empty() && param_keys.is_empty() && return_keys.is_empty() {
            return;
        }
        out.push(ContractDigest {
            name,
            line,
            params,
            param_keys,
            param_object_index,
            has_rest,
            return_keys,
            signature_override: None,
        });
    });
    out
}

pub fn format_contract_signature(c: &ContractDigest) -> String {
    if let Some(ref sig) = c.signature_override {
        if !sig.is_empty() {
            return sig.clone();
        }
    }
    let params = c.params.join(", ");
    if c.return_keys.is_empty() {
        format!("{}({})", c.name, params)
    } else {
        format!("{}({}) -> {{ {} }}", c.name, params, c.return_keys.join(", "))
    }
}

fn resolve_local_module(from_rel: &str, spec: &str, known_files: &HashSet<String>) -> Option<String> {
    if !spec.starts_with('.') {
        if from_rel.ends_with(".lean") {
            let rel = format!("{}.lean", spec.replace('.', "/"));
            if known_files.contains(&rel) {
                return Some(rel);
            }
            // 若 Lake 子工程位于仓库子目录下，沿 from_rel 祖先目录向上探测
            let mut dir = posix_dirname(from_rel);
            while !dir.is_empty() && dir != "." {
                let cand = posix_join_preserving(dir, &rel);
                if known_files.contains(&cand) {
                    return Some(cand);
                }
                let parent = posix_dirname(dir);
                if parent == dir {
                    break;
                }
                dir = parent;
            }
            let suffix = format!("/{rel}");
            let mut matched = known_files.iter().filter(|f| f.ends_with(&suffix));
            if let (Some(first), None) = (matched.next(), matched.next()) {
                return Some(first.clone());
            }
        }
        return None;
    }
    let base = posix_join_preserving(posix_dirname(from_rel), spec);
    if known_files.contains(&base) {
        return Some(base);
    }
    for ext in JS_EXTS {
        let cand = format!("{base}{ext}");
        if known_files.contains(&cand) {
            return Some(cand);
        }
    }
    for ext in JS_EXTS {
        let cand = format!("{base}/index{ext}");
        if known_files.contains(&cand) {
            return Some(cand);
        }
    }
    None
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0; b.len() + 1];
    for (i, &ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

fn parse_contracts_from_value(v: &Value) -> Vec<ContractDigest> {
    v.get("contracts")
        .and_then(|c| serde_json::from_value::<Vec<ContractDigest>>(c.clone()).ok())
        .unwrap_or_default()
}

fn parse_exports_from_value(v: &Value) -> (Vec<String>, bool) {
    let wildcard = v.get("hasWildcardExport").and_then(Value::as_bool).unwrap_or(false);
    let exports = v
        .get("exports")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    (exports, wildcard)
}

/// 为指定文件投影其直接导入本地模块的符号契约（供 ReadCode/Outline 零跳伴随展示）。
pub fn project_file_contracts(
    cache: &mut Cache,
    root: &Path,
    rel_path: &str,
    ignore_dirs: &[String],
    limit: usize,
) -> Result<Vec<ProjectedContract>, String> {
    let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| s.to_string()).collect();
    let facts_res = cache.facts(root, &[], ignore_dirs, &bridge)?;
    let norm_rel = normalize_rel(rel_path);
    let known: HashSet<String> = facts_res.files.iter().map(|f| normalize_rel(&f.path)).collect();
    let map: HashMap<String, &Value> = facts_res
        .files
        .iter()
        .map(|f| (normalize_rel(&f.path), f.facts.as_ref()))
        .collect();
    let Some(cur) = map.get(&norm_rel) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    let mut seen_key = HashSet::new();
    for field in ["imports", "requires"] {
        let Some(arr) = cur.get(field).and_then(Value::as_array) else { continue; };
        for item in arr {
            let Some(spec) = item.get("spec").and_then(Value::as_str) else { continue; };
            let Some(target) = resolve_local_module(&norm_rel, spec, &known) else { continue; };
            let Some(target_facts) = map.get(&target) else { continue; };
            let contracts = parse_contracts_from_value(target_facts);
            let (target_exports, target_wildcard) = parse_exports_from_value(target_facts);
            let export_set: Option<HashSet<&str>> = if !target_wildcard
                && !target_exports.is_empty()
                && !target_exports.iter().any(|e| e == "default")
            {
                Some(target_exports.iter().map(|s| s.as_str()).collect())
            } else {
                None
            };
            let bindings: Option<Vec<String>> = item
                .get("bindings")
                .and_then(Value::as_array)
                .map(|b| b.iter().filter_map(|x| x.as_str().map(String::from)).collect());
            let filter_set: Option<HashSet<&str>> = bindings.as_ref().and_then(|b| {
                if b.is_empty() || b.iter().any(|x| x == "*") {
                    None
                } else {
                    Some(b.iter().map(|s| s.as_str()).collect())
                }
            });
            for c in contracts {
                if let Some(ref allow) = filter_set {
                    if !allow.contains(c.name.as_str()) {
                        continue;
                    }
                } else if let Some(ref exported) = export_set {
                    if !exported.contains(c.name.as_str()) {
                        continue;
                    }
                }
                if !seen_key.insert((target.clone(), c.name.clone())) {
                    continue;
                }
                out.push(ProjectedContract {
                    target_path: target.clone(),
                    name: c.name.clone(),
                    line: c.line,
                    signature: format_contract_signature(&c),
                });
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

/// 在给定模块导出表与契约表下，对单份 JS/TS 源码执行零噪声确定性契约错位检查。
pub fn check_js_source_against_contracts(
    lang: Lang,
    raw: &str,
    parser: &mut Parser,
    rel_path: &str,
    known_files: &HashSet<String>,
    module_exports: &HashMap<String, (Vec<String>, bool)>,
    module_contracts: &HashMap<String, Vec<ContractDigest>>,
) -> Result<Vec<ContractMismatch>, String> {
    if lang.family() != Family::Js {
        return Ok(Vec::new());
    }
    let source = prepare_source(raw);
    let tree = parse(lang, &source, parser)?;
    let src = source.as_bytes();
    let root = tree.root_node();
    let norm_rel = normalize_rel(rel_path);

    let root_id = root.id();
    let enclosing_scope_id = |mut node: Node| -> usize {
        while let Some(p) = node.parent() {
            if matches!(
                p.kind(),
                "function_declaration"
                    | "generator_function_declaration"
                    | "function_expression"
                    | "function"
                    | "arrow_function"
                    | "method_definition"
            ) {
                return p.id();
            }
            node = p;
        }
        root_id
    };

    // 1) 收集顶层本地导入绑定，同时记录函数内遮蔽/重赋值变量，防止跨作用域串账误报
    let mut ns_bindings: HashMap<String, String> = HashMap::new();
    let mut fn_bindings: HashMap<String, (String, String)> = HashMap::new();
    let mut local_shadows: HashMap<usize, HashSet<String>> = HashMap::new();
    let mut reassigned_vars: HashMap<usize, HashSet<String>> = HashMap::new();

    dfs(root, |n| {
        match n.kind() {
            "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "function"
            | "arrow_function"
            | "method_definition" => {
                let sid = n.id();
                if let Some(pnode) = n.child_by_field_name("parameters").or_else(|| n.child_by_field_name("parameter")) {
                    dfs(pnode, |p| {
                        if matches!(p.kind(), "identifier" | "shorthand_property_identifier_pattern") {
                            let t = node_text(src, p).trim();
                            if !t.is_empty() {
                                local_shadows.entry(sid).or_default().insert(t.to_string());
                            }
                        }
                    });
                }
            }
            "assignment_expression" => {
                if let Some(left) = n.child_by_field_name("left") {
                    if left.kind() == "identifier" {
                        let sid = enclosing_scope_id(n);
                        reassigned_vars.entry(sid).or_default().insert(node_text(src, left).trim().to_string());
                    }
                }
            }
            "variable_declarator" => {
                let sid = enclosing_scope_id(n);
                let (Some(name), Some(val)) = (n.child_by_field_name("name"), n.child_by_field_name("value")) else {
                    return;
                };
                let is_local_require = val.kind() == "call_expression"
                    && val.child_by_field_name("function").is_some_and(|c| node_text(src, c).trim() == "require");
                if sid != root_id {
                    if name.kind() == "identifier" {
                        local_shadows.entry(sid).or_default().insert(node_text(src, name).trim().to_string());
                    }
                    return;
                }
                if !is_local_require {
                    return;
                }
                let Some(args) = val.child_by_field_name("arguments") else { return; };
                let mut ac = args.walk();
                let Some(arg0) = args.named_children(&mut ac).next() else { return; };
                let spec = unquote(node_text(src, arg0));
                let Some(target) = resolve_local_module(&norm_rel, &spec, known_files) else { return; };
                match name.kind() {
                    "identifier" => {
                        ns_bindings.insert(node_text(src, name).trim().to_string(), target);
                    }
                    "object_pattern" => {
                        let mut pc = name.walk();
                        for item in name.named_children(&mut pc) {
                            match item.kind() {
                                "shorthand_property_identifier_pattern" => {
                                    let sym = node_text(src, item).trim().to_string();
                                    fn_bindings.insert(sym.clone(), (target.clone(), sym));
                                }
                                "pair_pattern" => {
                                    if let (Some(k), Some(v)) = (item.child_by_field_name("key"), item.child_by_field_name("value")) {
                                        if v.kind() == "identifier" {
                                            fn_bindings.insert(
                                                node_text(src, v).trim().to_string(),
                                                (target.clone(), unquote(node_text(src, k))),
                                            );
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
            "import_statement" => {
                let Some(src_node) = n.child_by_field_name("source") else { return; };
                let spec = unquote(node_text(src, src_node));
                let Some(target) = resolve_local_module(&norm_rel, &spec, known_files) else { return; };
                dfs(n, |c| {
                    if c.kind() == "import_specifier" {
                        if let Some(orig) = c.child_by_field_name("name") {
                            let orig_name = node_text(src, orig).trim().to_string();
                            let local_name = c
                                .child_by_field_name("alias")
                                .map(|a| node_text(src, a).trim().to_string())
                                .unwrap_or_else(|| orig_name.clone());
                            fn_bindings.insert(local_name, (target.clone(), orig_name));
                        }
                    } else if c.kind() == "namespace_import" {
                        let mut nc = c.walk();
                        let found = c.named_children(&mut nc).find(|k| k.kind() == "identifier");
                        if let Some(id) = found {
                            ns_bindings.insert(node_text(src, id).trim().to_string(), target.clone());
                        }
                    }
                });
            }
            _ => {}
        }
    });

    let is_shadowed = |sid: usize, ident: &str| -> bool {
        sid != root_id && local_shadows.get(&sid).is_some_and(|s| s.contains(ident))
    };

    // 2) 按函数作用域记录 `const x = fn(...)` / `const x = await mod.fn(...)` 绑定，同名多次声明则置 None 放弃检查
    let mut return_var_contracts: HashMap<(usize, String), Option<(String, ContractDigest, usize)>> = HashMap::new();
    let lookup_contract = |target: &str, sym: &str| -> Option<ContractDigest> {
        module_contracts
            .get(target)
            .and_then(|list| list.iter().find(|c| c.name == sym).cloned())
    };

    dfs(root, |n| {
        if n.kind() != "variable_declarator" {
            return;
        }
        let (Some(name), Some(mut val)) = (n.child_by_field_name("name"), n.child_by_field_name("value")) else {
            return;
        };
        if name.kind() != "identifier" {
            return;
        }
        let sid = enclosing_scope_id(n);
        let var_name = node_text(src, name).trim().to_string();
        let key = (sid, var_name.clone());
        if val.kind() == "await_expression" {
            let inner_opt = {
                let mut ac = val.walk();
                let first = val.named_children(&mut ac).next();
                first
            };
            if let Some(inner) = inner_opt {
                val = inner;
            }
        }
        let mut matched = None;
        if val.kind() == "call_expression" {
            if let Some(callee) = val.child_by_field_name("function") {
                let resolved = if callee.kind() == "identifier" {
                    let cname = node_text(src, callee).trim();
                    if is_shadowed(sid, cname) { None } else { fn_bindings.get(cname).cloned() }
                } else if callee.kind() == "member_expression" {
                    let obj = callee.child_by_field_name("object").map(|o| node_text(src, o).trim());
                    let prop = callee.child_by_field_name("property").map(|p| node_text(src, p).trim());
                    match (obj, prop) {
                        (Some(o), Some(p)) if !is_shadowed(sid, o) => ns_bindings.get(o).map(|t| (t.clone(), p.to_string())),
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some((target, sym)) = resolved {
                    if let Some(contract) = lookup_contract(&target, &sym) {
                        if !contract.return_keys.is_empty() {
                            matched = Some((target, contract, n.end_byte()));
                        }
                    }
                }
            }
        }
        match return_var_contracts.entry(key) {
            std::collections::hash_map::Entry::Vacant(e) => {
                if let Some(val) = matched {
                    e.insert(Some(val));
                }
            }
            std::collections::hash_map::Entry::Occupied(mut e) => {
                // 同作用域内同名重复声明时置 None，避免错位
                e.insert(None);
            }
        }
    });

    let mut mismatches = Vec::new();
    let mut seen = HashSet::new();

    dfs(root, |n| {
        if n.kind() == "call_expression" {
            let Some(callee) = n.child_by_field_name("function") else { return; };
            let sid = enclosing_scope_id(n);
            let line = n.start_position().row + 1;
            let resolved: Option<(String, String)> = if callee.kind() == "identifier" {
                let cname = node_text(src, callee).trim();
                if is_shadowed(sid, cname) { None } else { fn_bindings.get(cname).cloned() }
            } else if callee.kind() == "member_expression" {
                let obj = callee.child_by_field_name("object").map(|o| node_text(src, o).trim());
                let prop = callee.child_by_field_name("property").map(|p| node_text(src, p).trim());
                if let (Some(o), Some(p)) = (obj, prop) {
                    if !is_shadowed(sid, o) {
                        if let Some(target) = ns_bindings.get(o) {
                            // 规则 1：检查命名空间导入成员是否存在于目标导出表（跳过 default 导出与通配导出）
                            if let Some((exports, wildcard)) = module_exports.get(target) {
                                let has_default = exports.iter().any(|e| e == "default");
                                if !wildcard && !has_default && !exports.is_empty() && !exports.iter().any(|e| e == p) && !BUILTIN_PROPS.contains(&p) {
                                    let suggestion = exports
                                        .iter()
                                        .min_by_key(|e| levenshtein(p, e))
                                        .filter(|e| levenshtein(p, e) <= 3)
                                        .cloned();
                                    let dedup = ("missing_member", line, target.clone(), p.to_string());
                                    if seen.insert(dedup) {
                                        let sug = suggestion.as_ref().map(|s| format!("，是否指 `{s}`")).unwrap_or_default();
                                        mismatches.push(ContractMismatch {
                                            kind: "missing_member",
                                            line,
                                            target_path: target.clone(),
                                            symbol: p.to_string(),
                                            got: format!("{o}.{p}"),
                                            expected: exports.iter().take(8).cloned().collect(),
                                            suggestion,
                                            message: format!("L{line}: `{target}` 未导出 `{p}`{sug}"),
                                        });
                                    }
                                }
                            }
                            Some((target.clone(), p.to_string()))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

            // 规则 2：严格按解构形参位点（param_object_index）检查对象字面量实参键
            if let Some((target, sym)) = resolved {
                if let Some(contract) = lookup_contract(&target, &sym) {
                    if !contract.param_keys.is_empty() && !contract.has_rest {
                        let target_arg_idx = contract.param_object_index.unwrap_or(0);
                        if let Some(args) = n.child_by_field_name("arguments") {
                            let mut ac = args.walk();
                            let mut arg_idx = 0usize;
                            for arg in args.named_children(&mut ac) {
                                if arg.kind() == "comment" {
                                    continue;
                                }
                                if arg.kind() == "spread_element" {
                                    // 展开实参会偏移后续所有形参位点，直接停止检查
                                    break;
                                }
                                if arg_idx == target_arg_idx && arg.kind() == "object" {
                                    let mut oc = arg.walk();
                                    let mut has_spread = false;
                                    let mut passed_keys = Vec::new();
                                    for prop in arg.named_children(&mut oc) {
                                        match prop.kind() {
                                            "spread_element" => has_spread = true,
                                            "pair" => {
                                                if let Some(k) = prop.child_by_field_name("key") {
                                                    if k.kind() == "computed_property_name" {
                                                        has_spread = true;
                                                    } else {
                                                        passed_keys.push(unquote(node_text(src, k)));
                                                    }
                                                }
                                            }
                                            "shorthand_property_identifier" => {
                                                passed_keys.push(node_text(src, prop).trim().to_string());
                                            }
                                            "method_definition" => {
                                                if let Some(name) = prop.child_by_field_name("name") {
                                                    if name.kind() == "computed_property_name" {
                                                        has_spread = true;
                                                    } else {
                                                        passed_keys.push(unquote(node_text(src, name)));
                                                    }
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                    if !has_spread {
                                        for key in passed_keys {
                                            if !contract.param_keys.iter().any(|k| k == &key) {
                                                let suggestion = contract
                                                    .param_keys
                                                    .iter()
                                                    .min_by_key(|k| levenshtein(&key, k))
                                                    .filter(|k| levenshtein(&key, k) <= 3)
                                                    .cloned();
                                                let dedup = ("unknown_param_key", line, target.clone(), format!("{sym}:{key}"));
                                                if seen.insert(dedup) {
                                                    mismatches.push(ContractMismatch {
                                                        kind: "unknown_param_key",
                                                        line,
                                                        target_path: target.clone(),
                                                        symbol: sym.clone(),
                                                        got: key.clone(),
                                                        expected: contract.param_keys.clone(),
                                                        suggestion,
                                                        message: format!(
                                                            "L{line}: `{target}#{sym}` 解构参数不含键 `{key}`（声明键: {}）",
                                                            contract.param_keys.join(", ")
                                                        ),
                                                    });
                                                }
                                            }
                                        }
                                    }
                                    break;
                                }
                                arg_idx += 1;
                            }
                        }
                    }
                }
            }
        }

        // 规则 3：同作用域内检查明确返回对象字面量的变量属性访问（跳过重赋值与声明前访问）
        if n.kind() == "member_expression" {
            let (Some(obj), Some(prop)) = (n.child_by_field_name("object"), n.child_by_field_name("property")) else {
                return;
            };
            if obj.kind() != "identifier" {
                return;
            }
            let sid = enclosing_scope_id(n);
            let obj_name = node_text(src, obj).trim();
            let prop_name = node_text(src, prop).trim();
            if BUILTIN_PROPS.contains(&prop_name) {
                return;
            }
            if reassigned_vars.get(&sid).is_some_and(|s| s.contains(obj_name)) {
                return;
            }
            if let Some(Some((target, contract, decl_end))) = return_var_contracts.get(&(sid, obj_name.to_string())) {
                if n.start_byte() < *decl_end {
                    return;
                }
                if !contract.return_keys.iter().any(|k| k == prop_name) {
                    let line = n.start_position().row + 1;
                    let suggestion = contract
                        .return_keys
                        .iter()
                        .min_by_key(|k| levenshtein(prop_name, k))
                        .filter(|k| levenshtein(prop_name, k) <= 3)
                        .cloned();
                    let dedup = ("unknown_return_key", line, target.clone(), format!("{obj_name}.{prop_name}"));
                    if seen.insert(dedup) {
                        mismatches.push(ContractMismatch {
                            kind: "unknown_return_key",
                            line,
                            target_path: target.clone(),
                            symbol: contract.name.clone(),
                            got: format!("{obj_name}.{prop_name}"),
                            expected: contract.return_keys.clone(),
                            suggestion,
                            message: format!(
                                "L{line}: `{target}#{}` 返回对象不含属性 `{prop_name}`（返回键: {}）",
                                contract.name,
                                contract.return_keys.join(", ")
                            ),
                        });
                    }
                }
            }
        }
    });

    Ok(mismatches)
}

const MAX_V2_SLICE_CANDIDATES: usize = 24;
const V2_SLICE_BUDGET: usize = 48;
/// 默认冻结写回执路径上的 AST V2 自动契约补漏断言，防止未经显式请求的二阶切片产生契约噪声。
pub const ENABLE_AUTO_V2_CONTRACT_SLICE: bool = false;

fn extract_imported_call_target(
    src: &[u8],
    node: Node,
    sid: usize,
    root_id: usize,
    ns_bindings: &HashMap<String, String>,
    fn_bindings: &HashMap<String, (String, String)>,
    local_shadows: &HashMap<usize, HashSet<String>>,
    reassigned_vars: &HashMap<usize, HashSet<String>>,
) -> Option<String> {
    let inner = unwrap_parens(node);
    let call = if inner.kind() == "await_expression" {
        let mut c = inner.walk();
        let sub = inner.named_children(&mut c).next()?;
        unwrap_parens(sub)
    } else {
        inner
    };
    if call.kind() != "call_expression" {
        return None;
    }
    let callee = unwrap_parens(call.child_by_field_name("function")?);
    let is_shadowed = |ident: &str| -> bool {
        (sid != root_id && local_shadows.get(&sid).is_some_and(|s| s.contains(ident)))
            || reassigned_vars.get(&sid).is_some_and(|s| s.contains(ident))
            || reassigned_vars.get(&root_id).is_some_and(|s| s.contains(ident))
    };
    match callee.kind() {
        "identifier" => {
            let name = node_text(src, callee).trim();
            if name == "require" || is_shadowed(name) {
                return None;
            }
            fn_bindings.get(name).map(|(target, _)| target.clone())
        }
        "member_expression" => {
            let obj = unwrap_parens(callee.child_by_field_name("object")?);
            if obj.kind() != "identifier" {
                return None;
            }
            let ns = node_text(src, obj).trim();
            if is_shadowed(ns) {
                return None;
            }
            ns_bindings.get(ns).cloned()
        }
        _ => None,
    }
}

fn is_member_write_lhs(n: Node) -> bool {
    let Some(p) = n.parent() else { return false };
    match p.kind() {
        "assignment_expression" | "augmented_assignment_expression" => {
            p.child_by_field_name("left").is_some_and(|l| l.id() == n.id())
        }
        "update_expression" => true,
        _ => false,
    }
}

/// AST V2 二阶补漏（受控显式调用）：仅针对绑定自顶层导入模块调用的返回值消费点运行按需逆向切片，
/// 且严格按 `(enclosing_scope_id, var_name, decl_end_byte)` 隔离词法作用域，杜绝同名跨作用域候选污染。
pub fn append_v2_sliced_return_mismatches(
    lang: Lang,
    text: &str,
    parser: &mut Parser,
    cache: &mut Cache,
    mut slice_cache: Option<&mut crate::field_slice::SliceDocCache>,
    root: &Path,
    rel_path: &str,
    ignore_dirs: &[String],
    mismatches: &mut Vec<ContractMismatch>,
) {
    let source = prepare_source(text);
    let Ok(tree) = parse(lang, &source, parser) else {
        return;
    };
    let src = source.as_bytes();
    let tree_root = tree.root_node();
    let root_id = tree_root.id();
    let entry_norm = normalize_rel(rel_path);

    let enclosing_scope_id = |mut node: Node| -> usize {
        while let Some(p) = node.parent() {
            if matches!(
                p.kind(),
                "function_declaration"
                    | "generator_function_declaration"
                    | "function_expression"
                    | "function"
                    | "arrow_function"
                    | "method_definition"
            ) {
                return p.id();
            }
            node = p;
        }
        root_id
    };

    let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| s.to_string()).collect();
    let Ok(facts_res) = cache.facts(root, &[], ignore_dirs, &bridge) else {
        return;
    };
    let known_files: HashSet<String> = facts_res.files.iter().map(|f| normalize_rel(&f.path)).collect();

    let mut ns_bindings: HashMap<String, String> = HashMap::new();
    let mut fn_bindings: HashMap<String, (String, String)> = HashMap::new();
    let mut local_shadows: HashMap<usize, HashSet<String>> = HashMap::new();
    let mut reassigned_vars: HashMap<usize, HashSet<String>> = HashMap::new();
    let mut scope_decl_counts: HashMap<(usize, String), usize> = HashMap::new();

    dfs(tree_root, |n| {
        match n.kind() {
            "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "function"
            | "arrow_function"
            | "method_definition" => {
                let sid = n.id();
                if let Some(pnode) =
                    n.child_by_field_name("parameters").or_else(|| n.child_by_field_name("parameter"))
                {
                    dfs(pnode, |p| {
                        if matches!(p.kind(), "identifier" | "shorthand_property_identifier_pattern") {
                            let t = node_text(src, p).trim();
                            if !t.is_empty() {
                                local_shadows.entry(sid).or_default().insert(t.to_string());
                                *scope_decl_counts.entry((sid, t.to_string())).or_insert(0) += 1;
                            }
                        }
                    });
                }
            }
            "assignment_expression" | "augmented_assignment_expression" => {
                if let Some(left) = n.child_by_field_name("left") {
                    if left.kind() == "identifier" {
                        let sid = enclosing_scope_id(n);
                        reassigned_vars
                            .entry(sid)
                            .or_default()
                            .insert(node_text(src, left).trim().to_string());
                    }
                }
            }
            "update_expression" => {
                if let Some(arg) = n.child_by_field_name("argument") {
                    if arg.kind() == "identifier" {
                        let sid = enclosing_scope_id(n);
                        reassigned_vars
                            .entry(sid)
                            .or_default()
                            .insert(node_text(src, arg).trim().to_string());
                    }
                }
            }
            "variable_declarator" => {
                let sid = enclosing_scope_id(n);
                let Some(name_node) = n.child_by_field_name("name") else {
                    return;
                };
                if name_node.kind() == "identifier" {
                    let v = node_text(src, name_node).trim().to_string();
                    if !v.is_empty() {
                        *scope_decl_counts.entry((sid, v.clone())).or_insert(0) += 1;
                        if sid != root_id {
                            local_shadows.entry(sid).or_default().insert(v);
                        }
                    }
                }
                if sid == root_id {
                    if let Some(val) = n.child_by_field_name("value") {
                        let is_local_require = val.kind() == "call_expression"
                            && val
                                .child_by_field_name("function")
                                .is_some_and(|c| node_text(src, c).trim() == "require");
                        if is_local_require {
                            if let Some(args) = val.child_by_field_name("arguments") {
                                let first_arg = {
                                    let mut ac = args.walk();
                                    let a = args.named_children(&mut ac).next();
                                    a
                                };
                                if let Some(arg0) = first_arg {
                                    let spec = unquote(node_text(src, arg0));
                                    if let Some(target) = resolve_local_module(&entry_norm, &spec, &known_files) {
                                        match name_node.kind() {
                                            "identifier" => {
                                                ns_bindings.insert(
                                                    node_text(src, name_node).trim().to_string(),
                                                    target,
                                                );
                                            }
                                            "object_pattern" => {
                                                let mut pc = name_node.walk();
                                                for item in name_node.named_children(&mut pc) {
                                                    match item.kind() {
                                                        "shorthand_property_identifier_pattern" => {
                                                            let sym = node_text(src, item).trim().to_string();
                                                            fn_bindings.insert(sym.clone(), (target.clone(), sym));
                                                        }
                                                        "pair_pattern" => {
                                                            if let (Some(k), Some(v)) = (
                                                                item.child_by_field_name("key"),
                                                                item.child_by_field_name("value"),
                                                            ) {
                                                                if v.kind() == "identifier" {
                                                                    fn_bindings.insert(
                                                                        node_text(src, v).trim().to_string(),
                                                                        (target.clone(), unquote(node_text(src, k))),
                                                                    );
                                                                }
                                                            }
                                                        }
                                                        _ => {}
                                                    }
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "import_statement" => {
                let Some(src_node) = n.child_by_field_name("source") else { return; };
                let spec = unquote(node_text(src, src_node));
                let Some(target) = resolve_local_module(&entry_norm, &spec, &known_files) else { return; };
                let mut ic = n.walk();
                for child in n.named_children(&mut ic) {
                    if child.kind() != "import_clause" {
                        continue;
                    }
                    let mut cc = child.walk();
                    for part in child.named_children(&mut cc) {
                        match part.kind() {
                            "identifier" => {
                                let local = node_text(src, part).trim().to_string();
                                ns_bindings.insert(local.clone(), target.clone());
                                fn_bindings.insert(local, (target.clone(), "default".to_string()));
                            }
                            "namespace_import" => {
                                let mut nc = part.walk();
                                for sub in part.named_children(&mut nc) {
                                    if sub.kind() == "identifier" {
                                        ns_bindings.insert(
                                            node_text(src, sub).trim().to_string(),
                                            target.clone(),
                                        );
                                    }
                                }
                            }
                            "named_imports" => {
                                let mut nc = part.walk();
                                for sp in part.named_children(&mut nc) {
                                    if sp.kind() != "import_specifier" {
                                        continue;
                                    }
                                    let Some(orig) = sp.child_by_field_name("name") else { continue; };
                                    let local = sp.child_by_field_name("alias").unwrap_or(orig);
                                    fn_bindings.insert(
                                        node_text(src, local).trim().to_string(),
                                        (target.clone(), unquote(node_text(src, orig))),
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    });

    let mut existing: HashSet<(usize, String)> = HashSet::new();
    for m in mismatches.iter() {
        existing.insert((m.line, m.got.clone()));
        existing.insert((m.line, m.symbol.clone()));
    }

    // (enclosing_scope_id, var_name) -> decl_end_byte
    let mut call_bound_vars: HashMap<(usize, String), usize> = HashMap::new();
    let mut candidates: Vec<(usize, usize, String, String)> = Vec::new();
    let mut stack = vec![tree_root];
    while let Some(n) = stack.pop() {
        if n.kind() == "variable_declarator" {
            let sid = enclosing_scope_id(n);
            if let (Some(name_node), Some(val_node)) =
                (n.child_by_field_name("name"), n.child_by_field_name("value"))
            {
                if extract_imported_call_target(
                    src,
                    val_node,
                    sid,
                    root_id,
                    &ns_bindings,
                    &fn_bindings,
                    &local_shadows,
                    &reassigned_vars,
                )
                .is_some()
                {
                    match name_node.kind() {
                        "identifier" => {
                            let v = node_text(src, name_node).trim().to_string();
                            let unmoved = !reassigned_vars.get(&sid).is_some_and(|s| s.contains(&v))
                                && scope_decl_counts.get(&(sid, v.clone())).copied().unwrap_or(0) == 1;
                            if !v.is_empty() && unmoved {
                                call_bound_vars.insert((sid, v), n.end_byte());
                            }
                        }
                        "object_pattern" => {
                            let mut c = name_node.walk();
                            for ch in name_node.named_children(&mut c) {
                                if candidates.len() >= MAX_V2_SLICE_CANDIDATES {
                                    break;
                                }
                                match ch.kind() {
                                    "shorthand_property_identifier_pattern" => {
                                        let prop = node_text(src, ch).trim();
                                        let line = ch.start_position().row + 1;
                                        if !prop.is_empty() && !BUILTIN_PROPS.contains(&prop) {
                                            candidates.push((
                                                ch.start_byte(),
                                                line,
                                                format!("{{ {prop} }}"),
                                                prop.to_string(),
                                            ));
                                        }
                                    }
                                    "pair_pattern" => {
                                        if let Some(k) = ch.child_by_field_name("key") {
                                            let prop = unquote(node_text(src, k).trim());
                                            let line = k.start_position().row + 1;
                                            if !prop.is_empty() && !BUILTIN_PROPS.contains(&prop.as_str()) {
                                                candidates.push((
                                                    k.start_byte(),
                                                    line,
                                                    format!("{{ {prop} }}"),
                                                    prop,
                                                ));
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        let mut c = n.walk();
        for ch in n.named_children(&mut c) {
            stack.push(ch);
        }
    }

    if !call_bound_vars.is_empty() && candidates.len() < MAX_V2_SLICE_CANDIDATES {
        let mut stack2 = vec![tree_root];
        while let Some(n) = stack2.pop() {
            if candidates.len() >= MAX_V2_SLICE_CANDIDATES {
                break;
            }
            if n.kind() == "member_expression" && !is_member_write_lhs(n) {
                if let (Some(obj), Some(prop)) =
                    (n.child_by_field_name("object"), n.child_by_field_name("property"))
                {
                    if obj.kind() == "identifier" {
                        let sid = enclosing_scope_id(n);
                        let o_name = node_text(src, obj).trim();
                        let p_name = node_text(src, prop).trim();
                        if let Some(&decl_end) = call_bound_vars.get(&(sid, o_name.to_string())) {
                            if n.start_byte() >= decl_end
                                && !p_name.is_empty()
                                && !BUILTIN_PROPS.contains(&p_name)
                            {
                                let line = prop.start_position().row + 1;
                                candidates.push((
                                    prop.start_byte(),
                                    line,
                                    format!("{o_name}.{p_name}"),
                                    p_name.to_string(),
                                ));
                            }
                        }
                    }
                }
            }
            let mut c = n.walk();
            for ch in n.named_children(&mut c) {
                stack2.push(ch);
            }
        }
    }

    if candidates.is_empty() {
        return;
    }

    let mut overrides = std::collections::BTreeMap::new();
    overrides.insert(entry_norm.clone(), source.into_owned());
    let mut v2_seen: HashSet<(usize, String)> = HashSet::new();

    for (offset, line, got, prop) in candidates {
        if existing.contains(&(line, got.clone()))
            || existing.contains(&(line, prop.clone()))
            || !v2_seen.insert((line, got.clone()))
        {
            continue;
        }
        let req = crate::field_slice::SliceRequest {
            root: Some(root.to_path_buf()),
            files: overrides.clone(),
            entry: entry_norm.clone(),
            offset: Some(offset),
            line: None,
            col: None,
            prop: None,
            budget: Some(V2_SLICE_BUDGET),
            ignore_dirs: ignore_dirs.to_vec(),
        };
        let res = crate::field_slice::analyze_request(
            req,
            slice_cache.as_deref_mut(),
            Some(&mut *cache),
        );
        if res.get("presence").and_then(Value::as_str) == Some("absent") {
            let target_path = res
                .get("trace")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter().rev().find_map(|item| {
                        item.get(1)
                            .and_then(|loc| loc.get("file"))
                            .and_then(Value::as_str)
                            .filter(|f| *f != entry_norm)
                    })
                })
                .unwrap_or(&entry_norm)
                .to_string();
            mismatches.push(ContractMismatch {
                kind: "unknown_return_key",
                line,
                target_path: target_path.clone(),
                symbol: prop.clone(),
                got: got.clone(),
                expected: Vec::new(),
                suggestion: None,
                message: format!(
                    "L{line}: 消费属性 `{got}` 在 `{target_path}` 的封闭返回对象中确定不存在（AST V2 逆向切片证实 absent）"
                ),
            });
        }
    }
}

/// 对工作区内指定文件（使用传入文本或磁盘文本）执行跨文件契约对账。
pub fn check_file_contracts(
    cache: &mut Cache,
    slice_cache: Option<&mut crate::field_slice::SliceDocCache>,
    parser: &mut Parser,
    root: &Path,
    rel_path: &str,
    text: &str,
    ignore_dirs: &[String],
) -> Result<Vec<ContractMismatch>, String> {
    let Some(lang) = Lang::from_path(Path::new(rel_path)) else {
        return Ok(Vec::new());
    };
    if lang.family() != Family::Js {
        return Ok(Vec::new());
    }
    let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| s.to_string()).collect();
    let facts_res = cache.facts(root, &[], ignore_dirs, &bridge)?;
    let mut known_files = HashSet::new();
    let mut module_exports = HashMap::new();
    let mut module_contracts = HashMap::new();
    for f in &facts_res.files {
        let norm = normalize_rel(&f.path);
        known_files.insert(norm.clone());
        module_exports.insert(norm.clone(), parse_exports_from_value(&f.facts));
        module_contracts.insert(norm, parse_contracts_from_value(&f.facts));
    }
    let mut mismatches = check_js_source_against_contracts(
        lang,
        text,
        parser,
        rel_path,
        &known_files,
        &module_exports,
        &module_contracts,
    )?;
    if ENABLE_AUTO_V2_CONTRACT_SLICE {
        append_v2_sliced_return_mismatches(
            lang,
            text,
            parser,
            cache,
            slice_cache,
            root,
            rel_path,
            ignore_dirs,
            &mut mismatches,
        );
    }
    Ok(mismatches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_params_destructured_keys_and_return_keys() {
        let mut parser = Parser::new();
        let src = r#"
function listSpans({ limit, offset = 0 }) {
    return { total: 10, spans: [] };
}
const readSpan = ({ id, mode }) => ({ text: 'ok', bytes: 2 });
function dynamicReturn(x) {
    if (x) return { a: 1 };
    return computeOther(x);
}
"#;
        let tree = parse(Lang::JavaScript, src, &mut parser).unwrap();
        let contracts = extract_js_contracts(src.as_bytes(), tree.root_node(), 0);
        let ls = contracts.iter().find(|c| c.name == "listSpans").unwrap();
        assert_eq!(ls.param_keys, vec!["limit", "offset"]);
        assert_eq!(ls.return_keys, vec!["total", "spans"]);
        let rs = contracts.iter().find(|c| c.name == "readSpan").unwrap();
        assert_eq!(rs.param_keys, vec!["id", "mode"]);
        assert_eq!(rs.param_object_index, Some(0));
        assert_eq!(rs.return_keys, vec!["text", "bytes"]);
        let dyn_fn = contracts.iter().find(|c| c.name == "dynamicReturn").unwrap();
        assert!(dyn_fn.return_keys.is_empty(), "dynamic return must suppress return_keys");
    }

    #[test]
    fn detects_real_world_p1uc6_p7dqn_px6ys_mismatches_with_zero_false_positives() {
        let mut parser = Parser::new();
        let mut known = HashSet::new();
        known.insert("src/store.js".to_string());
        let mut exports = HashMap::new();
        exports.insert(
            "src/store.js".to_string(),
            (vec!["searchSpans".into(), "listSpans".into(), "readSpan".into(), "updateWithCtx".into()], false),
        );
        let mut contracts = HashMap::new();
        contracts.insert(
            "src/store.js".to_string(),
            vec![
                ContractDigest {
                    name: "listSpans".into(),
                    line: 1,
                    params: vec!["{ limit }".into()],
                    param_keys: vec!["limit".into()],
                    param_object_index: Some(0),
                    has_rest: false,
                    return_keys: vec!["total".into(), "spans".into()],
                    signature_override: None,
                },
                ContractDigest {
                    name: "readSpan".into(),
                    line: 5,
                    params: vec!["{ spec, mode }".into()],
                    param_keys: vec!["spec".into(), "mode".into()],
                    param_object_index: Some(0),
                    has_rest: false,
                    return_keys: vec!["text".into()],
                    signature_override: None,
                },
                ContractDigest {
                    name: "updateWithCtx".into(),
                    line: 9,
                    params: vec!["ctx".into(), "{ limit }".into()],
                    param_keys: vec!["limit".into()],
                    param_object_index: Some(1),
                    has_rest: false,
                    return_keys: vec![],
                    signature_override: None,
                },
            ],
        );

        // 阳性对照：同时触发缺失导出、解构参数键错位、返回字段错位
        let buggy = r#"
const store = require('./store');
store.readRawPayload();
const res = store.listSpans({ limit: 5 });
console.log(res.items);
const raw = store.readSpan({ source: 'a' });
console.log(raw.content);
"#;
        let hits = check_js_source_against_contracts(
            Lang::JavaScript, buggy, &mut parser, "src/test.js", &known, &exports, &contracts,
        ).unwrap();
        assert!(hits.iter().any(|h| h.kind == "missing_member" && h.symbol == "readRawPayload"));
        assert!(hits.iter().any(|h| h.kind == "unknown_param_key" && h.got == "source"));
        assert!(hits.iter().any(|h| h.kind == "unknown_return_key" && h.got == "res.items"));
        assert!(hits.iter().any(|h| h.kind == "unknown_return_key" && h.got == "raw.content"));

        // 阴性对照：合法调用与 spread 对象必须 0 误报
        let clean = r#"
const store = require('./store');
const res = store.listSpans({ limit: 5 });
console.log(res.total, res.spans);
const raw = store.readSpan({ ...opts, spec: 'a' });
console.log(raw.text);
"#;
        let fp = check_js_source_against_contracts(
            Lang::JavaScript, clean, &mut parser, "src/test.js", &known, &exports, &contracts,
        ).unwrap();
        assert!(fp.is_empty(), "clean code should have zero false positives, got: {fp:?}");

        // 作用域隔离 + 第二位点解构参数回归测试
        let scoped = r#"
const store = require('./store');
function fnA() {
    const res = store.listSpans({ limit: 5 });
    return res.total;
}
function fnB(res) {
    // 此处 res 是 fnB 形参，绝不能串用 fnA 的 listSpans 返回契约
    return res.unrelatedProp;
}
function fnC() {
    // 第 0 个参数是 ctx，不是解构选项对象，不应误报；第 1 个参数才校验
    store.updateWithCtx({ anyCtxKey: 1 }, { limit: 10 });
}
"#;
        let scoped_fp = check_js_source_against_contracts(
            Lang::JavaScript, scoped, &mut parser, "src/scoped.js", &known, &exports, &contracts,
        ).unwrap();
        assert!(scoped_fp.is_empty(), "scoped code must have zero false positives, got: {scoped_fp:?}");
    }

    #[test]
    fn v2_field_slice_catches_wrapped_and_destructured_absent_keys_with_zero_fp() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("core.js"),
            "export function make(x) { return { items: [x], count: 1 }; }\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("wrap.js"),
            "import { make } from './core.js';\nexport function wrap(y) { return { ...make(y), ok: true }; }\nexport function dynamicWrap(y, extra) { return { ...make(y), ...extra }; }\n",
        )
        .unwrap();
        let consumer = r#"import { wrap, dynamicWrap } from './wrap.js';
export function run(ext) {
    const r = wrap(1);
    const a = r.items;
    const b = r.missingKey;
    const { ok, typoKey } = wrap(2);
    const d = dynamicWrap(1, ext);
    const m = d.maybeKey;
    return [a, b, ok, typoKey, m];
}
"#;
        std::fs::write(dir.path().join("consumer.js"), consumer).unwrap();

        let mut cache = Cache::default();
        let mut slice_cache = crate::field_slice::SliceDocCache::default();
        let mut parser = Parser::new();
        let consumer_with_scoped_local = format!(
            "{consumer}\nexport function unrelatedScope() {{\n    const r = {{ localOnly: 1 }};\n    return r.notOnLocal;\n}}\n"
        );
        std::fs::write(dir.path().join("consumer.js"), &consumer_with_scoped_local).unwrap();

        let default_mismatches = check_file_contracts(
            &mut cache,
            Some(&mut slice_cache),
            &mut parser,
            dir.path(),
            "consumer.js",
            &consumer_with_scoped_local,
            &[],
        )
        .expect("check_file_contracts");
        assert!(
            default_mismatches.is_empty(),
            "默认应冻结 V2 自动补漏，实得: {default_mismatches:?}"
        );

        let mut mismatches = default_mismatches;
        append_v2_sliced_return_mismatches(
            Lang::JavaScript,
            &consumer_with_scoped_local,
            &mut parser,
            &mut cache,
            Some(&mut slice_cache),
            dir.path(),
            "consumer.js",
            &[],
            &mut mismatches,
        );
        assert!(
            mismatches.iter().all(|m| m.got != "r.notOnLocal"),
            "跨作用域同名局部变量 r.notOnLocal 绝不能被污染误报，实得: {mismatches:?}"
        );

        assert!(
            mismatches.iter().any(|m| m.kind == "unknown_return_key" && m.got == "r.missingKey"),
            "应检出跨层包装缺失键 r.missingKey，实得: {mismatches:?}"
        );
        assert!(
            mismatches.iter().any(|m| m.kind == "unknown_return_key" && m.got == "{ typoKey }"),
            "应检出解构返回缺失键 typoKey，实得: {mismatches:?}"
        );
        assert!(
            mismatches.iter().all(|m| m.got != "r.items" && m.got != "{ ok }" && m.got != "d.maybeKey"),
            "不应误报存在键或动态展开未知键，实得: {mismatches:?}"
        );
    }

    #[test]
    fn lean_direct_import_contracts_and_import_bound_refs() {
        let dir = tempfile::tempdir().unwrap();
        let core_dir = dir.path().join("MyPkg").join("Core");
        let proof_dir = dir.path().join("MyPkg").join("Proofs");
        std::fs::create_dir_all(&core_dir).unwrap();
        std::fs::create_dir_all(&proof_dir).unwrap();
        std::fs::write(
            core_dir.join("Entropy.lean"),
            concat!(
                "module\n\n",
                "namespace MyPkg.Core\n",
                "/-- Bound on finite entropy. -/\n",
                "theorem entropy_bound (n : Nat) : n ≤ n := le_rfl\n",
                "private lemma hidden_aux : True := trivial\n",
                "end MyPkg.Core\n",
            ),
        )
        .unwrap();
        std::fs::write(
            proof_dir.join("Main.lean"),
            concat!(
                "public import MyPkg.Core.Entropy\n",
                "/- entropy_bound inside nested /- comment -/ -/\n",
                "theorem use_it (k : Nat) : k ≤ k := MyPkg.Core.entropy_bound k\n",
            ),
        )
        .unwrap();

        let mut cache = Cache::default();
        let projected = project_file_contracts(&mut cache, dir.path(), "MyPkg/Proofs/Main.lean", &[], 8).unwrap();
        assert_eq!(projected.len(), 1, "should project public Lean theorem only: {projected:?}");
        assert_eq!(projected[0].target_path, "MyPkg/Core/Entropy.lean");
        assert_eq!(projected[0].name, "MyPkg.Core.entropy_bound");
        assert!(projected[0].signature.contains("theorem entropy_bound (n : Nat) : n ≤ n"));

        let mut parser = Parser::new();
        let refs = crate::native_refs::find_references_native(
            &mut cache,
            &mut parser,
            &crate::native_refs::ReferencesRequest {
                root: dir.path().to_path_buf(),
                name: "entropy_bound".into(),
                path: None,
                glob: vec![],
                ignore_dirs: vec![],
                include_tests: true,
                limit: 50,
                max_per_file: 10,
                budget_ms: 4000,
            },
        )
        .unwrap();
        assert_eq!(refs.declarations.len(), 1);
        assert_eq!(refs.declarations[0].qualified, "MyPkg.Core.entropy_bound");
        assert_eq!(refs.usages.len(), 1, "nested comment occurrence must be masked out");
        assert_eq!(refs.usages[0].confidence, "import-bound");
    }
}
