//! 原生 L2 写后波及图谱（`FileGraph` + `writeImpact`）。
//!
//! 基于 `Cache::facts` 在 Rust 进程内直接构建轻量级导出/依赖/反向依赖邻接表，
//! 返回与 `linkGraph.js#analyzeWriteImpact` 同构的精简 JSON，消除跨进程 11+ MB 全量 facts 传输。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::facts::DEFAULT_BRIDGE_GLOBALS;
use crate::scan::Cache;

const JS_EXTS: &[&str] = &[".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];
const CPP_EXTS: &[&str] = &[".h", ".hpp", ".c", ".cpp", ".cc", ".cxx", ".inl", ".cppm"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokenCaller {
    pub path: String,
    pub line: usize,
    pub exact: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokenExport {
    pub path: String,
    pub symbol: String,
    pub callers: Vec<BrokenCaller>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteImpactResult {
    pub broken_exports: Vec<BrokenExport>,
    pub affected_tests: Vec<String>,
}

struct GraphFile {
    has_error: bool,
    has_wildcard_export: bool,
    exports: HashSet<String>,
}

struct ReverseEdge {
    path: String,
    line: usize,
    bindings: Option<Vec<String>>,
}

pub struct FileGraph {
    files: HashMap<String, GraphFile>,
    rdeps: HashMap<String, Vec<ReverseEdge>>,
}

fn normalize_rel(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.last().is_some_and(|&p| p != "..") {
                parts.pop();
            } else {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    parts.join("/")
}

fn posix_dirname(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(idx) => &rel[..idx],
        None => "",
    }
}

fn posix_join(dir: &str, spec: &str) -> String {
    if dir.is_empty() {
        normalize_rel(spec)
    } else {
        normalize_rel(&format!("{dir}/{spec}"))
    }
}

fn is_test_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    for seg in lower.split('/') {
        if matches!(seg, "test" | "tests" | "__tests__") {
            return true;
        }
    }
    if let Some(base) = lower.rsplit('/').next() {
        for ext in [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"] {
            if let Some(stem) = base.strip_suffix(ext) {
                if stem.ends_with(".test") || stem.ends_with(".spec") {
                    return true;
                }
            }
        }
    }
    false
}

fn resolve_spec(from_rel: &str, spec: &str, file_set: &HashSet<String>) -> Option<String> {
    if spec.is_empty() || (spec.starts_with('<') && spec.ends_with('>')) {
        return None;
    }
    let from_dir = posix_dirname(from_rel);
    let ext = from_rel
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "rs" => {
            if spec.contains("::") {
                let parts: Vec<&str> = spec.split("::").filter(|s| !s.is_empty()).collect();
                if parts.is_empty() {
                    return None;
                }
                let (roots, segs): (Vec<&str>, &[&str]) = if parts[0] == "crate" {
                    (vec!["", "src", from_dir], &parts[1..])
                } else if parts[0] == "super" {
                    let s = &parts[1..];
                    let parent = posix_dirname(from_dir);
                    if s.is_empty() {
                        let mod_rs = posix_join(from_dir, "mod.rs");
                        if file_set.contains(&mod_rs) {
                            return Some(mod_rs);
                        }
                    }
                    (vec![from_dir, parent], s)
                } else {
                    (vec![from_dir, "", "src"], &parts[..])
                };
                let min_len = segs.len().saturating_sub(8).max(1);
                for len in (min_len..=segs.len()).rev() {
                    let sub = segs[..len].join("/");
                    for r in &roots {
                        let base = posix_join(r, &sub);
                        let c1 = format!("{base}.rs");
                        if file_set.contains(&c1) {
                            return Some(c1);
                        }
                        let c2 = format!("{base}/mod.rs");
                        if file_set.contains(&c2) {
                            return Some(c2);
                        }
                    }
                }
                None
            } else {
                let roots = [from_dir, "", "src"];
                for r in roots {
                    let base = posix_join(r, spec);
                    let c1 = format!("{base}.rs");
                    if file_set.contains(&c1) {
                        return Some(c1);
                    }
                    let c2 = format!("{base}/mod.rs");
                    if file_set.contains(&c2) {
                        return Some(c2);
                    }
                }
                None
            }
        }
        "py" => {
            if spec.starts_with('.') {
                let dot_count = spec.bytes().take_while(|&b| b == b'.').count();
                let remainder = &spec[dot_count..];
                let mut target_dir = from_dir.to_string();
                for _ in 1..dot_count {
                    target_dir = posix_dirname(&target_dir).to_string();
                }
                if remainder.is_empty() {
                    let init = posix_join(&target_dir, "__init__.py");
                    return file_set.contains(&init).then_some(init);
                }
                let parts: Vec<&str> = remainder.split('.').filter(|s| !s.is_empty()).collect();
                for len in (1..=parts.len()).rev() {
                    let base = posix_join(&target_dir, &parts[..len].join("/"));
                    let c1 = format!("{base}.py");
                    if file_set.contains(&c1) {
                        return Some(c1);
                    }
                    let c2 = format!("{base}/__init__.py");
                    if file_set.contains(&c2) {
                        return Some(c2);
                    }
                }
                None
            } else {
                let parts: Vec<&str> = spec.split('.').filter(|s| !s.is_empty()).collect();
                for len in (1..=parts.len()).rev() {
                    let sub = parts[..len].join("/");
                    for r in ["", "src", from_dir] {
                        let base = posix_join(r, &sub);
                        let c1 = format!("{base}.py");
                        if file_set.contains(&c1) {
                            return Some(c1);
                        }
                        let c2 = format!("{base}/__init__.py");
                        if file_set.contains(&c2) {
                            return Some(c2);
                        }
                    }
                }
                None
            }
        }
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" => {
            let clean = spec.trim_matches(|c| c == '"' || c == '\'').trim();
            for r in [from_dir, "", "include", "src", "src/include"] {
                let base = posix_join(r, clean);
                if file_set.contains(&base) {
                    return Some(base);
                }
                for e in CPP_EXTS {
                    let cand = format!("{base}{e}");
                    if file_set.contains(&cand) {
                        return Some(cand);
                    }
                }
            }
            None
        }
        _ => {
            // JS/TS 及通用相对/根级解析
            let base = if spec.starts_with('.') {
                posix_join(from_dir, spec)
            } else {
                normalize_rel(spec)
            };
            if file_set.contains(&base) {
                return Some(base);
            }
            for e in JS_EXTS {
                let c1 = format!("{base}{e}");
                if file_set.contains(&c1) {
                    return Some(c1);
                }
                let c2 = format!("{base}/index{e}");
                if file_set.contains(&c2) {
                    return Some(c2);
                }
            }
            None
        }
    }
}

fn parse_module_refs(arr: Option<&Value>) -> Vec<(String, usize, Option<Vec<String>>)> {
    let Some(items) = arr.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(spec) = item.get("spec").and_then(Value::as_str) else {
            continue;
        };
        let line = item.get("line").and_then(Value::as_u64).unwrap_or(0) as usize;
        let bindings = item.get("bindings").and_then(Value::as_array).map(|b| {
            b.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        });
        out.push((spec.to_string(), line, bindings));
    }
    out
}

impl FileGraph {
    pub fn build(cache: &mut Cache, root: &Path, ignore_dirs: &[String]) -> Result<Self, String> {
        let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| (*s).to_string()).collect();
        let facts_res = cache.facts(root, &[], ignore_dirs, &bridge)?;

        let mut file_set: HashSet<String> = HashSet::with_capacity(facts_res.files.len());
        let mut files: HashMap<String, GraphFile> = HashMap::with_capacity(facts_res.files.len());

        for f in &facts_res.files {
            file_set.insert(f.path.clone());
            let has_error = f.facts.get("hasError").and_then(Value::as_bool).unwrap_or(false);
            let mut has_wildcard_export = f
                .facts
                .get("hasWildcardExport")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut exports = HashSet::new();
            if let Some(arr) = f.facts.get("exports").and_then(Value::as_array) {
                for entry in arr {
                    if let Some(name) = entry.as_str() {
                        if name == "*" {
                            has_wildcard_export = true;
                        } else if !name.is_empty() {
                            exports.insert(name.to_string());
                        }
                    } else if let Some(obj) = entry.as_object() {
                        if obj.get("kind").and_then(Value::as_str) == Some("wildcard") {
                            has_wildcard_export = true;
                        } else if let Some(name) = obj.get("name").and_then(Value::as_str) {
                            if name == "*" {
                                has_wildcard_export = true;
                            } else if !name.is_empty() {
                                exports.insert(name.to_string());
                            }
                        }
                    }
                }
            }
            files.insert(
                f.path.clone(),
                GraphFile {
                    has_error,
                    has_wildcard_export,
                    exports,
                },
            );
        }

        let mut rdeps: HashMap<String, Vec<ReverseEdge>> = HashMap::new();
        for f in &facts_res.files {
            for key in ["requires", "imports"] {
                for (spec, line, bindings) in parse_module_refs(f.facts.get(key)) {
                    if let Some(to) = resolve_spec(&f.path, &spec, &file_set) {
                        rdeps.entry(to).or_default().push(ReverseEdge {
                            path: f.path.clone(),
                            line,
                            bindings,
                        });
                    }
                }
            }
        }

        Ok(Self { files, rdeps })
    }

    pub fn analyze_write_impact(
        &self,
        changed_paths: &[String],
        before_exports: &HashMap<String, Vec<String>>,
        max_callers: usize,
        max_tests: usize,
    ) -> WriteImpactResult {
        let changed: Vec<String> = changed_paths
            .iter()
            .map(|p| normalize_rel(p))
            .filter(|p| !p.is_empty())
            .collect();

        let mut norm_before: HashMap<String, &Vec<String>> = HashMap::new();
        for (k, v) in before_exports {
            norm_before.insert(normalize_rel(k), v);
        }

        let mut broken_exports: Vec<BrokenExport> = Vec::new();
        for rel in &changed {
            let Some(after) = self.files.get(rel) else {
                continue;
            };
            if after.has_wildcard_export || after.has_error {
                continue;
            }
            let Some(prev_syms) = norm_before.get(rel) else {
                continue;
            };
            for symbol in *prev_syms {
                if after.exports.contains(symbol) {
                    continue;
                }
                // 按 (caller_path, line) 聚合 exact / wildcard 调用点，与 linkGraph.js#analyzeWriteImpact 一致
                let mut callers_map: HashMap<(String, usize), BrokenCaller> = HashMap::new();
                if let Some(edges) = self.rdeps.get(rel) {
                    for edge in edges {
                        let exact = edge
                            .bindings
                            .as_ref()
                            .is_some_and(|b| b.iter().any(|s| s == symbol));
                        let wildcard = edge.bindings.is_none()
                            || edge
                                .bindings
                                .as_ref()
                                .is_some_and(|b| b.iter().any(|s| s == "*"));
                        if !exact && !wildcard {
                            continue;
                        }
                        let key = (edge.path.clone(), edge.line);
                        if exact || !callers_map.contains_key(&key) {
                            callers_map.insert(
                                key,
                                BrokenCaller {
                                    path: edge.path.clone(),
                                    line: edge.line,
                                    exact,
                                },
                            );
                        }
                    }
                }
                let mut shown: Vec<BrokenCaller> = callers_map.into_values().collect();
                shown.sort_by(|a, b| {
                    b.exact
                        .cmp(&a.exact)
                        .then_with(|| a.path.cmp(&b.path))
                        .then_with(|| a.line.cmp(&b.line))
                });
                shown.truncate(max_callers);
                if !shown.is_empty() {
                    broken_exports.push(BrokenExport {
                        path: rel.clone(),
                        symbol: symbol.clone(),
                        callers: shown,
                    });
                }
            }
        }

        // BFS 深度 ≤ 2 检索波及测试文件
        let mut affected_tests: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = changed.iter().cloned().collect();
        let mut queue: VecDeque<(String, usize)> = changed.into_iter().map(|r| (r, 0)).collect();
        while let Some((rel, depth)) = queue.pop_front() {
            if affected_tests.len() >= max_tests {
                break;
            }
            let Some(edges) = self.rdeps.get(&rel) else {
                continue;
            };
            for edge in edges {
                if !seen.insert(edge.path.clone()) {
                    continue;
                }
                if is_test_file(&edge.path) {
                    affected_tests.push(edge.path.clone());
                    if affected_tests.len() >= max_tests {
                        break;
                    }
                }
                if depth < 2 {
                    queue.push_back((edge.path.clone(), depth + 1));
                }
            }
        }

        WriteImpactResult {
            broken_exports,
            affected_tests,
        }
    }
}

pub fn write_impact_native(
    cache: &mut Cache,
    root: &Path,
    changed_paths: &[String],
    before_exports: &HashMap<String, Vec<String>>,
    ignore_dirs: &[String],
    max_callers: usize,
    max_tests: usize,
) -> Result<WriteImpactResult, String> {
    let graph = FileGraph::build(cache, root, ignore_dirs)?;
    Ok(graph.analyze_write_impact(changed_paths, before_exports, max_callers, max_tests))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn write_impact_detects_broken_exports_and_affected_tests() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("tests")).unwrap();

        // 修改后的模块：已移除 oldFn，仅保留 keepFn
        fs::write(
            root.join("src/math.js"),
            "function keepFn(x) { return x; }\nmodule.exports = { keepFn };\n",
        )
        .unwrap();
        // 下游调用方仍解构引用了 oldFn
        fs::write(
            root.join("src/service.js"),
            "const { oldFn, keepFn } = require('./math');\nmodule.exports = { run: () => oldFn(1) + keepFn(2) };\n",
        )
        .unwrap();
        // 间接依赖的测试文件（深度 1 -> service -> math）
        fs::write(
            root.join("tests/service.test.js"),
            "const { run } = require('../src/service');\nrun();\n",
        )
        .unwrap();

        let mut cache = Cache::default();
        let mut before_exports = HashMap::new();
        before_exports.insert(
            "src/math.js".to_string(),
            vec!["oldFn".to_string(), "keepFn".to_string()],
        );

        let impact = write_impact_native(
            &mut cache,
            root,
            &["src/math.js".to_string()],
            &before_exports,
            &[],
            3,
            3,
        )
        .unwrap();

        assert_eq!(impact.broken_exports.len(), 1);
        assert_eq!(impact.broken_exports[0].path, "src/math.js");
        assert_eq!(impact.broken_exports[0].symbol, "oldFn");
        assert_eq!(impact.broken_exports[0].callers.len(), 1);
        assert_eq!(impact.broken_exports[0].callers[0].path, "src/service.js");
        assert!(impact.broken_exports[0].callers[0].exact);
        assert_eq!(impact.affected_tests, vec!["tests/service.test.js".to_string()]);
    }
}
