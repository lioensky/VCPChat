//! Programmable code-unit structural snapshot (V2).
//! Extracts flat lexical bindings, calls, returns, defs, imports/exports with exact UTF-8 byte spans
//! across JS/TS/TSX, Python, and Rust, plus bounded cross-file target & caller resolution.

pub(crate) mod cache;
pub(crate) mod callers;
pub(crate) mod js_ts;
pub(crate) mod python;
pub(crate) mod resolve;
pub(crate) mod rust_lang;

pub(crate) use cache::CodeUnitCache;

use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use tree_sitter::{Node, Parser};

use crate::lang::Lang;
use resolve::ResolveCtx;

pub(crate) const MAX_UNIT_BYTES: usize = 512 * 1024;
pub(crate) const MAX_AST_NODES: usize = 100_000;
pub(crate) const MAX_AST_DEPTH: usize = 160;
pub(crate) const MAX_BINDINGS: usize = 4096;
pub(crate) const MAX_SITES: usize = 4096;

pub(crate) type N<'a> = Node<'a>;

pub(crate) fn kids(n: N<'_>) -> Vec<N<'_>> {
    let mut cursor = n.walk();
    n.named_children(&mut cursor)
        .filter(|v| !v.is_extra())
        .collect()
}

pub(crate) fn ancestors(n: N<'_>) -> impl Iterator<Item = N<'_>> {
    std::iter::successors(n.parent(), |p| p.parent())
}

pub(crate) fn text<'a>(n: N<'_>, src: &'a str) -> &'a str {
    &src[n.byte_range()]
}

pub(crate) fn site(n: N<'_>) -> Value {
    json!({
        "id": n.start_byte(),
        "kind": n.kind(),
        "line": n.start_position().row + 1,
        "start": n.start_byte(),
        "end": n.end_byte(),
    })
}

pub(crate) fn has_trailing_comma(list_node: N<'_>, close_token: &str) -> bool {
    (0..list_node.child_count())
        .rev()
        .filter_map(|i| list_node.child(i))
        .find(|v| !v.is_extra() && v.kind() != close_token)
        .is_some_and(|v| v.kind() == ",")
}

pub(crate) fn is_supported_lang(lang: Lang) -> bool {
    matches!(
        lang,
        Lang::JavaScript | Lang::TypeScript | Lang::Tsx | Lang::Python | Lang::Rust
    )
}

pub(crate) fn detect_lang(lang_hint: Option<&str>, path: Option<&str>) -> Result<Lang, String> {
    if let Some(hint) = lang_hint {
        let l = Lang::from_name(hint).ok_or_else(|| format!("unsupported unit language: {hint}"))?;
        if !is_supported_lang(l) {
            return Err(format!("unsupported unit language: {}", l.name()));
        }
        return Ok(l);
    }
    if let Some(p) = path {
        let l = Lang::from_path(Path::new(p))
            .ok_or_else(|| format!("unsupported unit file extension: {p}"))?;
        if !is_supported_lang(l) {
            return Err(format!("unsupported unit language: {}", l.name()));
        }
        return Ok(l);
    }
    Ok(Lang::JavaScript)
}

pub(crate) fn collect_ast_nodes<'a>(
    root: N<'a>,
    reject: impl Fn(N<'a>) -> Option<&'static str>,
) -> Result<Vec<N<'a>>, String> {
    let mut nodes = Vec::new();
    let mut stack = vec![(root, 0usize)];
    while let Some((n, depth)) = stack.pop() {
        if nodes.len() >= MAX_AST_NODES || depth > MAX_AST_DEPTH {
            return Err("unit structure limit".into());
        }
        if let Some(msg) = reject(n) {
            return Err(msg.into());
        }
        nodes.push(n);
        stack.extend(kids(n).into_iter().rev().map(|c| (c, depth + 1)));
    }
    Ok(nodes)
}

pub struct ExtractOptions<'a> {
    pub lang: Lang,
    pub path: Option<&'a str>,
    pub symbol: Option<&'a str>,
    pub resolve_ctx: Option<&'a ResolveCtx>,
    pub include_nested: bool,
}

/// Backward-compatible JS entrypoint used by legacy callers.
#[allow(dead_code)]
pub(crate) fn extract(parser: &mut Parser, src: &str, symbol: Option<&str>) -> Result<Value, String> {
    extract_unit(
        parser,
        src,
        ExtractOptions {
            lang: Lang::JavaScript,
            path: None,
            symbol,
            resolve_ctx: None,
            include_nested: false,
        },
    )
}

/// 精确字节坐标源码准备：剥离 UTF-8 BOM 并返回原始字节偏移；拒绝孤立 `\r` 防止静默压缩导致坐标错位。
pub(crate) fn prepare_exact_source(raw: &str) -> Result<(&str, usize), String> {
    let (s, bom_offset) = crate::symbols::strip_bom_with_offset(raw);
    if crate::symbols::has_lone_cr(s) {
        return Err("unit requires LF or CRLF line endings (lone CR not supported)".into());
    }
    Ok((s, bom_offset))
}

#[inline]
fn shift_u64_field(obj: &mut serde_json::Map<String, Value>, key: &str, delta: u64) {
    if let Some(val) = obj.get_mut(key) {
        if let Some(n) = val.as_u64() {
            *val = Value::from(n + delta);
        }
    }
}

fn shift_site_obj(val: &mut Value, delta: u64) {
    if let Some(obj) = val.as_object_mut() {
        shift_u64_field(obj, "id", delta);
        shift_u64_field(obj, "start", delta);
        shift_u64_field(obj, "end", delta);
    }
}

/// 将 `code_unit` 出口 JSON 中的全部字节偏移及对应引用外键统一平移 `+bom_offset`。
/// `line` 与 `bindings[*].reads[*]`（1 基行号）保持不变。
fn shift_unit_offsets(unit: &mut Value, bom_offset: usize) {
    if bom_offset == 0 {
        return;
    }
    let delta = bom_offset as u64;
    let Some(root) = unit.as_object_mut() else {
        return;
    };
    if let Some(def) = root.get_mut("def").and_then(Value::as_object_mut) {
        shift_u64_field(def, "id", delta);
        shift_u64_field(def, "start", delta);
        shift_u64_field(def, "end", delta);
        shift_u64_field(def, "paramListStart", delta);
        shift_u64_field(def, "paramListEnd", delta);
        if let Some(params) = def.get_mut("params").and_then(Value::as_array_mut) {
            for p in params {
                shift_site_obj(p, delta);
            }
        }
    }
    if let Some(bindings) = root.get_mut("bindings").and_then(Value::as_array_mut) {
        for b in bindings {
            if let Some(obj) = b.as_object_mut() {
                shift_u64_field(obj, "id", delta);
                shift_u64_field(obj, "scope", delta);
                if let Some(writes) = obj.get_mut("writes").and_then(Value::as_array_mut) {
                    for w in writes {
                        if let Some(wo) = w.as_object_mut() {
                            shift_u64_field(wo, "call", delta);
                            if let Some(val) = wo.get_mut("value") {
                                shift_site_obj(val, delta);
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(calls) = root.get_mut("calls").and_then(Value::as_array_mut) {
        for c in calls {
            shift_site_obj(c, delta);
            if let Some(obj) = c.as_object_mut() {
                shift_u64_field(obj, "argListEnd", delta);
                shift_u64_field(obj, "binding", delta);
                if let Some(args) = obj.get_mut("args").and_then(Value::as_array_mut) {
                    for a in args {
                        shift_site_obj(a, delta);
                    }
                }
            }
        }
    }
    if let Some(returns) = root.get_mut("returns").and_then(Value::as_array_mut) {
        for r in returns {
            shift_site_obj(r, delta);
        }
    }
}

pub(crate) fn extract_unit(
    parser: &mut Parser,
    src: &str,
    opts: ExtractOptions<'_>,
) -> Result<Value, String> {
    if src.len() > MAX_UNIT_BYTES {
        return Err("unit exceeds 512 KiB".into());
    }
    if !is_supported_lang(opts.lang) {
        return Err(format!("unsupported unit language: {}", opts.lang.name()));
    }
    let (body, bom_offset) = prepare_exact_source(src)?;
    let mut unit = match opts.lang {
        Lang::JavaScript | Lang::TypeScript | Lang::Tsx => js_ts::extract(parser, body, &opts),
        Lang::Python => python::extract(parser, body, &opts),
        Lang::Rust => rust_lang::extract(parser, body, &opts),
        _ => Err(format!("unsupported unit language: {}", opts.lang.name())),
    }?;
    if bom_offset > 0 {
        shift_unit_offsets(&mut unit, bom_offset);
    }
    Ok(unit)
}

/// Shared deduplication helper for string vectors.
#[allow(dead_code)]
pub(crate) fn push_unique(vec: &mut Vec<String>, seen: &mut HashSet<String>, item: String) {
    if seen.insert(item.clone()) {
        vec.push(item);
    }
}

#[cfg(test)]
mod bom_cr_tests {
    use super::*;

    fn slice_span<'a>(raw: &'a str, obj: &Value) -> &'a str {
        let s = obj["start"].as_u64().unwrap() as usize;
        let e = obj["end"].as_u64().unwrap() as usize;
        &raw[s..e]
    }

    #[test]
    fn exact_source_rejects_lone_cr_and_keeps_bom_offset() {
        assert_eq!(
            prepare_exact_source("\u{feff}a\r\nb\n").unwrap(),
            ("a\r\nb\n", 3)
        );
        assert_eq!(prepare_exact_source("a\nb").unwrap(), ("a\nb", 0));
        let err = prepare_exact_source("a\rb\r\nc").unwrap_err();
        assert!(err.contains("lone CR"), "unexpected error: {err}");
        let err_tail = prepare_exact_source("a\r").unwrap_err();
        assert!(err_tail.contains("lone CR"), "unexpected error: {err_tail}");
    }

    #[test]
    fn bom_and_crlf_shift_all_offsets_and_foreign_keys_js_py_rs() {
        let js_raw = "\u{feff}function work(x, y) {\r\n  let plan = helper('🐳', x);\r\n  return plan;\r\n}\r\n";
        let js = extract_unit(
            &mut Parser::new(),
            js_raw,
            ExtractOptions {
                lang: Lang::JavaScript,
                path: Some("a.js"),
                symbol: Some("work"),
                resolve_ctx: None,
                include_nested: false,
            },
        )
        .unwrap();
        assert_eq!(
            slice_span(js_raw, &js["def"]),
            "function work(x, y) {\r\n  let plan = helper('🐳', x);\r\n  return plan;\r\n}"
        );
        let p_end = js["def"]["paramListEnd"].as_u64().unwrap() as usize;
        assert_eq!(&js_raw[p_end - 1..p_end], ")");
        let p0 = &js["def"]["params"][0];
        assert_eq!(slice_span(js_raw, p0), "x");
        let call = &js["calls"][0];
        assert_eq!(slice_span(js_raw, call), "helper('🐳', x)");
        let arg_end = call["argListEnd"].as_u64().unwrap() as usize;
        assert_eq!(&js_raw[arg_end - 1..arg_end], ")");
        let plan_b = js["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "plan")
            .unwrap();
        assert_eq!(plan_b["writes"][0]["call"], call["id"]);
        assert_eq!(
            slice_span(js_raw, &plan_b["writes"][0]["value"]),
            "helper('🐳', x)"
        );
        assert_eq!(slice_span(js_raw, &js["returns"][0]), "return plan;");

        // Verify call.binding foreign key aligns with binding.id after BOM shift.
        let js_bound_raw = "\u{feff}import { run } from './m.js';\r\nfunction work() { return run('甲'); }\r\n";
        let js_b = extract_unit(
            &mut Parser::new(),
            js_bound_raw,
            ExtractOptions {
                lang: Lang::JavaScript,
                path: Some("b.js"),
                symbol: Some("work"),
                resolve_ctx: None,
                include_nested: false,
            },
        )
        .unwrap();
        let run_b = js_b["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "run")
            .unwrap();
        assert_eq!(js_b["calls"][0]["binding"], run_b["id"]);
        assert_eq!(slice_span(js_bound_raw, &js_b["calls"][0]), "run('甲')");
        // `reads` stays a 1-based line number, not shifted by BOM bytes.
        assert_eq!(run_b["reads"][0], json!(2));

        let py_raw = "\u{feff}def work(a):\r\n    r = foo('🐳', a)\r\n    return r\r\n";
        let py = extract_unit(
            &mut Parser::new(),
            py_raw,
            ExtractOptions {
                lang: Lang::Python,
                path: Some("a.py"),
                symbol: Some("work"),
                resolve_ctx: None,
                include_nested: false,
            },
        )
        .unwrap();
        assert_eq!(slice_span(py_raw, &py["calls"][0]), "foo('🐳', a)");
        assert_eq!(slice_span(py_raw, &py["returns"][0]), "return r");

        let rs_raw = "\u{feff}fn work(a: i32) -> i32 {\r\n    let r = foo(a);\r\n    return r;\r\n}\r\n";
        let rs = extract_unit(
            &mut Parser::new(),
            rs_raw,
            ExtractOptions {
                lang: Lang::Rust,
                path: Some("a.rs"),
                symbol: Some("work"),
                resolve_ctx: None,
                include_nested: false,
            },
        )
        .unwrap();
        assert_eq!(slice_span(rs_raw, &rs["calls"][0]), "foo(a)");
        assert_eq!(slice_span(rs_raw, &rs["returns"][0]), "return r");
    }
}
