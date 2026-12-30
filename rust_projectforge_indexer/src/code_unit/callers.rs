//! Cross-file structural caller lookup (`index.codeUnitCallers`).
//! Finds exact, semantically verified call sites targeting `(target_file, symbol)`
//! across JS/TS/TSX, Python, and Rust — including re-export barrels and import aliases.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tree_sitter::Parser;

use super::cache::CodeUnitCache;
use super::resolve::{
    collect_js_ts_top_imports, extract_require_spec, posix_dirname, unquote, ResolveCtx,
};
use crate::lang::{Family, Lang};
use crate::scan::Cache as ScanCache;

pub(crate) const DEFAULT_MAX_FILES: usize = 64;
pub(crate) const HARD_MAX_FILES: usize = 256;
pub(crate) const DEFAULT_MAX_CALLS: usize = 256;
pub(crate) const HARD_MAX_CALLS: usize = 1024;
pub(crate) const MAX_CANDIDATE_SCANS: usize = 16_000;
pub(crate) const PREFILTER_THRESHOLD: usize = 16;
pub(crate) const MAX_CLOSURE_ROUNDS: usize = 8;
pub(crate) const MAX_FILE_BYTES: u64 = 512 * 1024;

pub(crate) struct CallersRequest<'a> {
    pub root: &'a Path,
    pub target_file: &'a str,
    pub symbol: &'a str,
    pub ignore_dirs: &'a [String],
    pub max_files: Option<usize>,
    pub max_calls: Option<usize>,
    pub include_tests: bool,
}

pub(crate) fn same_code_unit_family(a: Lang, b: Lang) -> bool {
    match (a.family(), b.family()) {
        (Family::Js, Family::Js) => {
            matches!(b, Lang::JavaScript | Lang::TypeScript | Lang::Tsx)
        }
        (Family::Python, Family::Python) => true,
        (Family::Rust, Family::Rust) => true,
        _ => false,
    }
}

pub(crate) fn is_test_path(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    for seg in lower.split('/') {
        if matches!(seg, "test" | "tests" | "__tests__") {
            return true;
        }
    }
    if let Some(base) = lower.rsplit('/').next() {
        if base.starts_with("test_") || base.contains(".test.") || base.contains(".spec.") {
            return true;
        }
    }
    false
}

pub(crate) fn is_dir_entry_file(rel: &str, family: Family) -> bool {
    let base = rel.rsplit('/').next().unwrap_or(rel);
    let stem = base.rsplit_once('.').map(|(s, _)| s).unwrap_or(base);
    match family {
        Family::Js => stem == "index",
        Family::Python => stem == "__init__",
        Family::Rust => matches!(stem, "mod" | "lib" | "main"),
        _ => false,
    }
}

pub(crate) fn module_tokens_for_file(rel: &str, family: Family) -> Vec<String> {
    let mut out = Vec::new();
    let base = rel.rsplit('/').next().unwrap_or(rel);
    let stem = base.rsplit_once('.').map(|(s, _)| s).unwrap_or(base);
    let is_dir_entry = is_dir_entry_file(rel, family);
    if !is_dir_entry && !stem.is_empty() {
        out.push(stem.to_string());
    }
    if is_dir_entry {
        let dir = posix_dirname(rel);
        if let Some(dir_name) = dir.rsplit('/').next().filter(|s| !s.is_empty()) {
            out.push(dir_name.to_string());
        }
    }
    out
}

fn collect_js_expr_barrel_files(
    node: tree_sitter::Node<'_>,
    src: &str,
    rel: &str,
    resolver: &ResolveCtx,
    imported_local_to_file: &HashMap<String, String>,
    out: &mut HashSet<String>,
) {
    let mut stack = vec![node];
    while let Some(n) = stack.pop() {
        match n.kind() {
            "identifier" | "shorthand_property_identifier" => {
                if let Some(f) = imported_local_to_file.get(&src[n.byte_range()]) {
                    out.insert(f.clone());
                }
            }
            "call_expression" => {
                if let Some(spec) = extract_require_spec(n, src) {
                    if let Some(f) = resolver.resolve_js_ts_file(rel, spec) {
                        out.insert(f);
                    }
                }
            }
            _ => {}
        }
        let mut cur = n.walk();
        for ch in n.named_children(&mut cur) {
            stack.push(ch);
        }
    }
}

/// Collects all local repository JS/TS/TSX files genuinely re-exported by `rel`.
/// Prevents ordinary CommonJS consumers (`require('./a'); module.exports = { ownFn };`) from expanding the barrel closure.
pub(crate) fn collect_js_reexport_files(
    parser: &mut Parser,
    resolver: &ResolveCtx,
    rel: &str,
    lang: Lang,
    src: &str,
) -> Vec<String> {
    if !(src.contains("export") || src.contains("module.exports") || src.contains("exports.")) {
        return Vec::new();
    }
    if parser.set_language(&lang.ts_language()).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(src, None) else {
        return Vec::new();
    };
    let root = tree.root_node();
    let top_imports = collect_js_ts_top_imports(root, src);
    let mut imported_local_to_file: HashMap<String, String> = HashMap::new();
    for (local, (spec, _orig)) in &top_imports {
        if let Some(f) = resolver.resolve_js_ts_file(rel, spec) {
            imported_local_to_file.insert(local.clone(), f);
        }
    }

    let mut out: HashSet<String> = HashSet::new();
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        if child.kind() == "export_statement" {
            if let Some(spec) = child
                .child_by_field_name("source")
                .and_then(|s| unquote(&src[s.byte_range()]))
            {
                if let Some(f) = resolver.resolve_js_ts_file(rel, spec) {
                    out.insert(f);
                }
                continue;
            }
            if imported_local_to_file.is_empty() {
                continue;
            }
            if let Some(val) = child.child_by_field_name("value") {
                collect_js_expr_barrel_files(
                    val,
                    src,
                    rel,
                    resolver,
                    &imported_local_to_file,
                    &mut out,
                );
            }
            let mut c2 = child.walk();
            for sub in child.named_children(&mut c2) {
                if sub.kind() == "export_clause" {
                    let mut c3 = sub.walk();
                    for sp in sub.named_children(&mut c3) {
                        if sp.kind() == "export_specifier" {
                            if let Some(orig) = sp.child_by_field_name("name") {
                                if let Some(f) =
                                    imported_local_to_file.get(&src[orig.byte_range()])
                                {
                                    out.insert(f.clone());
                                }
                            }
                        }
                    }
                }
            }
        } else if child.kind() == "expression_statement" {
            let mut c2 = child.walk();
            let Some(expr) = child.named_children(&mut c2).next() else {
                continue;
            };
            if expr.kind() == "assignment_expression" {
                let (Some(lhs), Some(rhs)) = (
                    expr.child_by_field_name("left"),
                    expr.child_by_field_name("right"),
                ) else {
                    continue;
                };
                let lhs_txt = src[lhs.byte_range()].trim();
                let is_cjs_export_lhs = lhs_txt == "module.exports"
                    || lhs_txt == "exports"
                    || lhs_txt.starts_with("module.exports.")
                    || lhs_txt.starts_with("exports.")
                    || lhs_txt.starts_with("module.exports[")
                    || lhs_txt.starts_with("exports[");
                if is_cjs_export_lhs {
                    collect_js_expr_barrel_files(
                        rhs,
                        src,
                        rel,
                        resolver,
                        &imported_local_to_file,
                        &mut out,
                    );
                }
            } else if expr.kind() == "call_expression" {
                if let (Some(callee), Some(args)) = (
                    expr.child_by_field_name("function"),
                    expr.child_by_field_name("arguments"),
                ) {
                    if src[callee.byte_range()].trim() == "Object.assign" {
                        let mut c3 = args.walk();
                        let mut arg_iter = args.named_children(&mut c3);
                        if let Some(first) = arg_iter.next() {
                            let first_txt = src[first.byte_range()].trim();
                            if first_txt == "module.exports" || first_txt == "exports" {
                                for rest in arg_iter {
                                    collect_js_expr_barrel_files(
                                        rest,
                                        src,
                                        rel,
                                        resolver,
                                        &imported_local_to_file,
                                        &mut out,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    out.remove(rel);
    let mut vec: Vec<String> = out.into_iter().collect();
    vec.sort();
    vec
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn find_callers_with_cache(
    parser: &mut Parser,
    unit_cache: &mut CodeUnitCache,
    scan_cache: Option<&mut ScanCache>,
    req: &CallersRequest<'_>,
) -> Result<Value, String> {
    unit_cache.find_callers_cached(parser, scan_cache, req)
}

#[allow(dead_code)]
pub(crate) fn find_callers(parser: &mut Parser, req: &CallersRequest<'_>) -> Result<Value, String> {
    let mut ephemeral = CodeUnitCache::default();
    unit_cache_find(parser, &mut ephemeral, req)
}

#[inline]
fn unit_cache_find(
    parser: &mut Parser,
    unit_cache: &mut CodeUnitCache,
    req: &CallersRequest<'_>,
) -> Result<Value, String> {
    unit_cache.find_callers_cached(parser, None, req)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn caller_coverage_keeps_failed_load_visible_across_queries() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.js"), "export function send() {} ").unwrap();
        fs::write(root.join("bad.js"), [0xff, 0xfe]).unwrap();
        let req = CallersRequest {
            root, target_file: "a.js", symbol: "send", ignore_dirs: &[], max_files: None,
            max_calls: None, include_tests: true,
        };
        let mut cache = CodeUnitCache::default();
        let mut scan = ScanCache::default();
        for _ in 0..2 {
            let result = find_callers_with_cache(&mut Parser::new(), &mut cache, Some(&mut scan), &req).unwrap();
            assert_eq!(result["skippedFiles"], 1);
        }
    }

    #[test]
    fn qualified_callers_never_admit_an_unrelated_free_function() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("lib.rs"), "pub mod api; fn go() { crate::api::run(); crate::api::Engine::run(); }").unwrap();
        fs::write(root.join("api.rs"), "pub fn run() {} pub struct Engine; impl Engine { pub fn run() {} }").unwrap();
        fs::write(root.join("a.js"), "export class A { run() {} } export function run() {} run();").unwrap();
        fs::write(root.join("b.py"), "class A:\n    def run(self): pass\ndef run(): pass\nrun()\n").unwrap();
        let lookup = |target_file: &str, symbol: &str| {
            find_callers(&mut Parser::new(), &CallersRequest {
                root, target_file, symbol, ignore_dirs: &[], max_files: None,
                max_calls: None, include_tests: true,
            })
        };
        for file in ["a.js", "b.py", "api.rs"] {
            assert!(lookup(file, "Ghost.run").is_err());
            let plain = lookup(file, "run").unwrap();
            assert_eq!(plain["totalCalls"], 1, "{file}: {plain}");
            assert_eq!(plain["files"][0]["calls"][0]["matchKind"], "exact");
        }
        for file in ["a.js", "b.py"] {
            assert_eq!(lookup(file, "A.run").unwrap()["totalCalls"], 0);
        }
        for name in ["Engine::run", "Engine.run"] {
            let r = lookup("api.rs", name).unwrap();
            assert_eq!(r["totalCalls"], 1, "{r}");
            let hit = &r["files"][0]["calls"][0];
            assert_eq!(hit["target"]["symbol"], "Engine::run");
            assert_eq!(hit["matchKind"], "qualified");
        }
    }

    #[test]
    fn callers_cross_file_ts_py_rust_and_ignores_unrelated_homonyms() {
        let dir = tempdir().unwrap();
        let root = dir.path();

        // --- TypeScript barrel + alias + same-file call + unrelated homonym ---
        fs::create_dir_all(root.join("ts")).unwrap();
        fs::write(
            root.join("ts/planner.ts"),
            "export function run(x: number): number { return x + 1; }\nexport function local() { return run(0); }\n",
        )
        .unwrap();
        fs::write(
            root.join("ts/index.ts"),
            "export { run as exec } from './planner';\n",
        )
        .unwrap();
        fs::write(
            root.join("ts/caller.ts"),
            "import { exec as go } from './index';\nexport function use(a: number) { return go(a); }\n",
        )
        .unwrap();
        fs::write(
            root.join("ts/noise.ts"),
            "function run(x: number) { return x; }\nexport const z = run(99);\n",
        )
        .unwrap();

        let ts_res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "ts/planner.ts",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let ts_files: Vec<&str> = ts_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].as_str().unwrap())
            .collect();
        assert_eq!(ts_files, vec!["ts/caller.ts", "ts/planner.ts"]);
        assert_eq!(ts_res["totalCalls"], 2);

        // --- Python package __init__ re-export + unrelated homonym ---
        fs::create_dir_all(root.join("pypkg")).unwrap();
        fs::write(root.join("pypkg/__init__.py"), "from .core import run\n").unwrap();
        fs::write(
            root.join("pypkg/core.py"),
            "def run(v: int) -> int:\n    return v\n",
        )
        .unwrap();
        fs::write(
            root.join("pypkg/app.py"),
            "from . import run as execute\ndef main():\n    return execute(7)\n",
        )
        .unwrap();
        fs::write(
            root.join("pypkg/decoy.py"),
            "def run(v):\n    return v\nx = run(1)\n",
        )
        .unwrap();

        let py_res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "pypkg/core.py",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let py_files: Vec<&str> = py_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].as_str().unwrap())
            .collect();
        assert_eq!(py_files, vec!["pypkg/app.py"]);
        assert_eq!(py_res["totalCalls"], 1);

        // --- Rust crate + pub use re-export + unrelated homonym ---
        fs::create_dir_all(root.join("rs/src/planner")).unwrap();
        fs::write(root.join("rs/src/lib.rs"), "pub mod planner;\npub mod app;\n").unwrap();
        fs::write(
            root.join("rs/src/planner/mod.rs"),
            "mod inner;\npub use inner::run;\n",
        )
        .unwrap();
        fs::write(
            root.join("rs/src/planner/inner.rs"),
            "pub fn run(n: usize) -> usize { n }\n",
        )
        .unwrap();
        fs::write(
            root.join("rs/src/app.rs"),
            "use crate::planner::run as f;\npub fn go() -> usize { f(1) + crate::planner::run(2) }\n",
        )
        .unwrap();
        fs::write(
            root.join("rs/src/decoy.rs"),
            "fn run(n: usize) -> usize { n }\npub fn bad() -> usize { run(3) }\n",
        )
        .unwrap();

        let rs_res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root: &root.join("rs"),
                target_file: "src/planner/inner.rs",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let rs_files: Vec<&str> = rs_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].as_str().unwrap())
            .collect();
        assert_eq!(rs_files, vec!["src/app.rs"]);
        assert_eq!(rs_res["totalCalls"], 2);
    }

    #[test]
    fn callers_survives_large_repo_prefilter_and_cache_rollover() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src/noise")).unwrap();
        // Create 80 unrelated noise files (> PREFILTER_THRESHOLD and > old 64 cache ceiling)
        for i in 0..80 {
            fs::write(
                root.join(format!("src/noise/m{i:03}.ts")),
                format!("import {{ other }} from './dep{i}';\nexport function f{i}() {{ return other({i}); }}\n"),
            )
            .unwrap();
        }
        fs::write(
            root.join("src/core.ts"),
            "export function targetFn(x: number): number { return x * 2; }\n",
        )
        .unwrap();
        fs::write(
            root.join("src/barrel.ts"),
            "export { targetFn as aliasFn } from './core.js';\n",
        )
        .unwrap();
        // Caller sits alphabetically after all noise files and uses an alias with neither `targetFn` nor `core`
        fs::write(
            root.join("src/z_consumer.ts"),
            "import { aliasFn as go } from './barrel.js';\nexport const v = go(21);\n",
        )
        .unwrap();

        let res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "src/core.ts",
                symbol: "targetFn",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let files: Vec<&str> = res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].as_str().unwrap())
            .collect();
        assert_eq!(files, vec!["src/z_consumer.ts"]);
        assert_eq!(res["totalCalls"], 1);
        // Prefilter must dramatically prune the 80 unrelated files
        assert!(res["scannedFiles"].as_u64().unwrap() < 10);
    }

    #[test]
    fn differential_prefilter_16_to_32_js_same_stem_and_python_multilevel_alias() {
        // 1. JS different-directory same-stem multi-hop barrel (`a/util.js` -> `b/util.js` -> `a_hub/entry.js` -> `z_caller.js`)
        // Note: `a_hub/entry.js` sorts BEFORE `b/util.js`, which previously broke fixed-point iteration in Round 1!
        for noise_count in [0usize, 13, 28] {
            let dir = tempdir().unwrap();
            let root = dir.path();
            fs::create_dir_all(root.join("a")).unwrap();
            fs::create_dir_all(root.join("b")).unwrap();
            fs::create_dir_all(root.join("a_hub")).unwrap();
            fs::create_dir_all(root.join("noise")).unwrap();

            fs::write(
                root.join("a/util.js"),
                "export function compute(v) { return v + 1; }\n",
            )
            .unwrap();
            fs::write(
                root.join("b/util.js"),
                "export { compute as step1 } from '../a/util.js';\n",
            )
            .unwrap();
            fs::write(
                root.join("a_hub/entry.js"),
                "export { step1 as step2 } from '../b/util.js';\n",
            )
            .unwrap();
            fs::write(
                root.join("z_caller.js"),
                "import { step2 as invoke } from './a_hub/entry.js';\nexport function main() { return invoke(10); }\n",
            )
            .unwrap();
            for i in 0..noise_count {
                fs::write(
                    root.join(format!("noise/n{i:02}.js")),
                    format!("export function unrelated{i}() {{ return {i}; }}\n"),
                )
                .unwrap();
            }

            let res = find_callers(
                &mut Parser::new(),
                &CallersRequest {
                    root,
                    target_file: "a/util.js",
                    symbol: "compute",
                    ignore_dirs: &[],
                    max_files: None,
                    max_calls: None,
                    include_tests: true,
                },
            )
            .unwrap();
            assert_eq!(
                res["totalCalls"], 1,
                "JS same-stem multi-hop failed at noise_count={noise_count}: {res}"
            );
            assert_eq!(res["files"][0]["path"], "z_caller.js");
        }

        // 2. Python multi-level non-`__init__` alias re-export (`pkg/core.py` -> `pkg/step1.py` -> `pkg/step2.py` -> `pkg/app.py`)
        for noise_count in [0usize, 13, 28] {
            let dir = tempdir().unwrap();
            let root = dir.path();
            fs::create_dir_all(root.join("pkg/noise")).unwrap();
            fs::write(root.join("pkg/__init__.py"), "").unwrap();
            fs::write(
                root.join("pkg/core.py"),
                "def origin_fn(x):\n    return x + 1\n",
            )
            .unwrap();
            fs::write(
                root.join("pkg/step1.py"),
                "from .core import origin_fn as mid_alias\n",
            )
            .unwrap();
            fs::write(
                root.join("pkg/step2.py"),
                "from .step1 import mid_alias as outer_alias\n",
            )
            .unwrap();
            fs::write(
                root.join("pkg/app.py"),
                "from .step2 import outer_alias as run_it\ndef entry():\n    return run_it(5)\n",
            )
            .unwrap();
            for i in 0..noise_count {
                fs::write(
                    root.join(format!("pkg/noise/m{i:02}.py")),
                    format!("def dummy_{i}():\n    return {i}\n"),
                )
                .unwrap();
            }

            let res = find_callers(
                &mut Parser::new(),
                &CallersRequest {
                    root,
                    target_file: "pkg/core.py",
                    symbol: "origin_fn",
                    ignore_dirs: &[],
                    max_files: None,
                    max_calls: None,
                    include_tests: true,
                },
            )
            .unwrap();
            assert_eq!(
                res["totalCalls"], 1,
                "Python multi-level alias reexport failed at noise_count={noise_count}: {res}"
            );
            assert_eq!(res["files"][0]["path"], "pkg/app.py");
        }
    }

    #[test]
    fn early_cutoff_preserves_caller_and_unit_caches_on_body_edit_and_invalidates_on_export_change() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        let core_abs = root.join("src/core.ts");
        let barrel_abs = root.join("src/barrel.ts");
        let caller_abs = root.join("src/caller.ts");

        fs::write(
            &core_abs,
            "export function run(x: number): number {\n    return x + 1;\n}\n",
        )
        .unwrap();
        fs::write(
            &barrel_abs,
            "export { run as exec } from './core.js';\nfunction helper() { return 1; }\n",
        )
        .unwrap();
        let caller_src =
            "import { exec as go } from './barrel.js';\nexport function main(v: number) { return go(v); }\n";
        fs::write(&caller_abs, caller_src).unwrap();

        let mut parser = Parser::new();
        let mut unit_cache = CodeUnitCache::default();
        let mut scan_cache = ScanCache::default();

        let req = CallersRequest {
            root,
            target_file: "src/core.ts",
            symbol: "run",
            ignore_dirs: &[],
            max_files: None,
            max_calls: None,
            include_tests: true,
        };

        // 1. Cold run populates cache
        let r1 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(r1["totalCalls"], 1);
        assert_eq!(unit_cache.early_cutoffs(), 0);
        assert_eq!(unit_cache.interface_invalidations(), 0);

        // Prime `extract_unit_cached` on `src/caller.ts`
        let u1 = unit_cache
            .extract_unit_cached(
                &mut parser,
                Some(&mut scan_cache),
                Some(root),
                Some("src/caller.ts"),
                Lang::TypeScript,
                caller_src,
                None,
                true,
                false,
            )
            .unwrap();
        assert_eq!(u1["calls"][0]["target"]["file"], "src/core.ts");
        let hits_before_warm = unit_cache.unit_cache_hits();

        // 2. Body-only edit on `src/core.ts` AND `src/barrel.ts` (exports untouched!)
        fs::write(
            &core_abs,
            "export function run(x: number): number {\n    const doubled = x * 2;\n    return doubled + 1;\n}\n",
        )
        .unwrap();
        fs::write(
            &barrel_abs,
            "export { run as exec } from './core.js';\nfunction helper() { const k = 42; return k; }\n",
        )
        .unwrap();
        let dirty = vec![core_abs.clone(), barrel_abs.clone()];
        scan_cache.invalidate_paths(&dirty);
        unit_cache.invalidate_paths(&dirty);

        let r2 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(r2["totalCalls"], 1);
        // Both modified files preserved their `interface_hash` -> 2 Early-Cutoffs, 0 interface invalidations!
        assert_eq!(unit_cache.early_cutoffs(), 2);
        assert_eq!(unit_cache.interface_invalidations(), 0);
        // `src/caller.ts` must have reused its cached `deep_calls` AND `unit_snapshots`!
        let _u2 = unit_cache
            .extract_unit_cached(
                &mut parser,
                Some(&mut scan_cache),
                Some(root),
                Some("src/caller.ts"),
                Lang::TypeScript,
                caller_src,
                None,
                true,
                false,
            )
            .unwrap();
        assert!(unit_cache.unit_cache_hits() >= hits_before_warm + 2);

        // 3. Interface-changing edit on `src/barrel.ts` (rename exported alias `exec` -> `execV2`)
        fs::write(
            &barrel_abs,
            "export { run as execV2 } from './core.js';\nfunction helper() { return 99; }\n",
        )
        .unwrap();
        let dirty_iface = vec![barrel_abs];
        scan_cache.invalidate_paths(&dirty_iface);
        unit_cache.invalidate_paths(&dirty_iface);

        let r3 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(unit_cache.interface_invalidations(), 1);
        assert_eq!(r3["totalCalls"], 0);
    }

    #[test]
    fn per_family_lazy_load_and_default_ignore_alignment_avoid_cache_thrash() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/core.ts"),
            "export function run(x: number) { return x + 1; }\n",
        )
        .unwrap();
        let caller_src =
            "import { run } from './core.js';\nexport function go(v: number) { return run(v); }\n";
        fs::write(root.join("src/caller.ts"), caller_src).unwrap();
        let unobs_abs = root.join("src/unobserved.ts");
        fs::write(&unobs_abs, "export function alpha() { return 1; }\n").unwrap();
        // Unrelated Rust & Python files must NOT be read/indexed during a JS/TS callers query
        fs::write(root.join("src/heavy.rs"), "pub fn unrelated_rs() -> usize { 42 }\n").unwrap();
        fs::write(root.join("src/script.py"), "def unrelated_py():\n    return 42\n").unwrap();

        let mut parser = Parser::new();
        let mut unit_cache = CodeUnitCache::default();
        let mut scan_cache = ScanCache::default();
        let default_ignores = vec!["node_modules".to_string(), ".git".to_string()];

        let req = CallersRequest {
            root,
            target_file: "src/core.ts",
            symbol: "run",
            ignore_dirs: &default_ignores,
            max_files: None,
            max_calls: None,
            include_tests: true,
        };

        let r1 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(r1["totalCalls"], 1);
        // Only the 3 TS files are loaded into `files`, while `knownFiles` discovered all 5!
        let stats1 = unit_cache.stats_json();
        assert_eq!(stats1["files"], 3);
        assert_eq!(stats1["knownFiles"], 5);

        // Interleave `extract_unit_cached` (which passes no `ignoreDirs`, simulating `q.unit`)
        // followed by `find_callers_with_cache` (passing `default_ignores`, simulating `q.unitCallers`).
        let _u = unit_cache
            .extract_unit_cached(
                &mut parser,
                Some(&mut scan_cache),
                Some(root),
                Some("src/caller.ts"),
                Lang::TypeScript,
                caller_src,
                None,
                true,
                false,
            )
            .unwrap();
        let hits_after_unit = unit_cache.unit_cache_hits();
        let r2 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(r2["totalCalls"], 1);
        // Root cache must NOT have been wiped/thrashed!
        assert!(unit_cache.unit_cache_hits() > hits_after_unit);
        assert_eq!(unit_cache.stats_json()["files"], 3);

        // Editing an unobserved file (even changing its exports) must Early-Cutoff with 0 invalidations
        fs::write(&unobs_abs, "export function beta() { return 2; }\n").unwrap();
        let dirty = vec![unobs_abs];
        scan_cache.invalidate_paths(&dirty);
        unit_cache.invalidate_paths(&dirty);
        let r3 =
            find_callers_with_cache(&mut parser, &mut unit_cache, Some(&mut scan_cache), &req)
                .unwrap();
        assert_eq!(r3["totalCalls"], 1);
        assert_eq!(unit_cache.interface_invalidations(), 0);
        assert_eq!(unit_cache.early_cutoffs(), 1);
    }

    #[test]
    fn callers_emit_factual_resolution_and_evidence_across_js_py_rust() {
        let dir = tempdir().unwrap();
        let root = dir.path();

        // --- 1. JS / TS / CJS: same-file, import-direct, import-alias + reexport-chain/alias,
        //        import-default, namespace-member, inline-require, wildcard-reexport, def-unverified ---
        fs::create_dir_all(root.join("js")).unwrap();
        fs::write(
            root.join("js/core.js"),
            "export function run(x) { return x + 1; }\nexport function local() { return run(0); }\nexport default function send(v) { return v; }\n",
        )
        .unwrap();
        fs::write(
            root.join("js/barrel_rename.js"),
            "export { run as exec } from './core.js';\n",
        )
        .unwrap();
        fs::write(
            root.join("js/barrel_star.js"),
            "export * from './core.js';\n",
        )
        .unwrap();
        fs::write(
            root.join("js/dyn.js"),
            "module.exports = globalThis.__dynExports;\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_direct.js"),
            "import { run } from './core.js';\nexport const a = run(1);\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_alias_barrel.js"),
            "import { exec as go } from './barrel_rename.js';\nexport const b = go(2);\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_star.js"),
            "import { run } from './barrel_star.js';\nexport const c = run(3);\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_ns.js"),
            "import * as coreNs from './core.js';\nexport const d = coreNs.run(4);\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_cjs.js"),
            "const { run: cjsGo } = require('./core.js');\nconst mod = require('./core.js');\nexports.x = cjsGo(5) + mod.run(6) + require('./core.js').run(7);\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_default.js"),
            "import mySend from './core.js';\nexport const s = mySend('hi');\n",
        )
        .unwrap();
        fs::write(
            root.join("js/use_dyn.js"),
            "import { dynFn } from './dyn.js';\nexport const u = dynFn();\n",
        )
        .unwrap();

        let js_run = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "js/core.js",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let by_path: HashMap<&str, Vec<&Value>> = js_run["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                (
                    f["path"].as_str().unwrap(),
                    f["calls"].as_array().unwrap().iter().collect(),
                )
            })
            .collect();
        fn ev_of(c: &Value) -> Vec<&str> {
            c["evidence"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect()
        }

        assert_eq!(by_path["js/core.js"][0]["resolution"], "same-file-binding");
        assert_eq!(ev_of(by_path["js/core.js"][0]), vec!["lexical-binding", "def-verified"]);

        assert_eq!(by_path["js/use_direct.js"][0]["resolution"], "import-direct");
        assert_eq!(ev_of(by_path["js/use_direct.js"][0]), vec!["esm", "lexical-binding", "def-verified"]);

        assert_eq!(by_path["js/use_alias_barrel.js"][0]["resolution"], "import-alias");
        assert_eq!(
            ev_of(by_path["js/use_alias_barrel.js"][0]),
            vec!["esm", "lexical-binding", "alias", "reexport-chain", "reexport-alias", "def-verified"]
        );

        assert_eq!(by_path["js/use_star.js"][0]["resolution"], "import-direct");
        assert_eq!(
            ev_of(by_path["js/use_star.js"][0]),
            vec!["esm", "lexical-binding", "reexport-chain", "wildcard-reexport", "def-verified"]
        );

        assert_eq!(by_path["js/use_ns.js"][0]["resolution"], "namespace-member");
        assert_eq!(
            ev_of(by_path["js/use_ns.js"][0]),
            vec!["esm", "lexical-binding", "member-access", "def-verified"]
        );

        let cjs_calls = &by_path["js/use_cjs.js"];
        assert_eq!(cjs_calls.len(), 3);
        assert_eq!(cjs_calls[0]["resolution"], "import-alias");
        assert_eq!(ev_of(cjs_calls[0]), vec!["cjs", "lexical-binding", "alias", "def-verified"]);
        assert_eq!(cjs_calls[1]["resolution"], "namespace-member");
        assert_eq!(ev_of(cjs_calls[1]), vec!["cjs", "lexical-binding", "member-access", "def-verified"]);
        assert_eq!(cjs_calls[2]["resolution"], "inline-require");
        assert_eq!(ev_of(cjs_calls[2]), vec!["cjs", "member-access", "def-verified"]);

        let js_def = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "js/core.js",
                symbol: "send",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let def_hit = &js_def["files"][0]["calls"][0];
        assert_eq!(def_hit["resolution"], "import-default");
        assert_eq!(ev_of(def_hit), vec!["esm", "lexical-binding", "default-export", "def-verified"]);

        let js_dyn = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "js/dyn.js",
                symbol: "dynFn",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let dyn_hit = &js_dyn["files"][0]["calls"][0];
        assert_eq!(dyn_hit["resolution"], "import-direct");
        assert_eq!(ev_of(dyn_hit), vec!["esm", "lexical-binding", "def-unverified"]);

        // --- 2. Python: same-file, from-import alias via __init__, aliased module namespace ---
        fs::create_dir_all(root.join("pypkg")).unwrap();
        fs::write(root.join("pypkg/__init__.py"), "from .core import run\n").unwrap();
        fs::write(
            root.join("pypkg/core.py"),
            "def run(v):\n    return v\ndef local():\n    return run(0)\n",
        )
        .unwrap();
        fs::write(
            root.join("pypkg/app.py"),
            "from . import run as execute\nimport pypkg.core as pc\ndef main():\n    return execute(1) + pc.run(2)\n",
        )
        .unwrap();

        let py_res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root,
                target_file: "pypkg/core.py",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let py_by_path: HashMap<&str, Vec<&Value>> = py_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                (
                    f["path"].as_str().unwrap(),
                    f["calls"].as_array().unwrap().iter().collect(),
                )
            })
            .collect();
        assert_eq!(py_by_path["pypkg/core.py"][0]["resolution"], "same-file-binding");
        assert_eq!(ev_of(py_by_path["pypkg/core.py"][0]), vec!["lexical-binding", "def-verified"]);
        assert_eq!(py_by_path["pypkg/app.py"][0]["resolution"], "import-alias");
        assert_eq!(
            ev_of(py_by_path["pypkg/app.py"][0]),
            vec!["py-from-import", "lexical-binding", "alias", "reexport-chain", "def-verified"]
        );
        assert_eq!(py_by_path["pypkg/app.py"][1]["resolution"], "namespace-member");
        assert_eq!(
            ev_of(py_by_path["pypkg/app.py"][1]),
            vec!["py-import", "lexical-binding", "member-access", "alias", "def-verified"]
        );

        // --- 3. Rust: same-file, use alias + reexport, direct scoped path, use-aliased scoped path, qualified ---
        fs::create_dir_all(root.join("rs/src/planner")).unwrap();
        fs::write(root.join("rs/src/lib.rs"), "pub mod planner;\npub mod app;\n").unwrap();
        fs::write(
            root.join("rs/src/planner/mod.rs"),
            "mod inner;\npub use inner::run;\npub use inner::Engine;\n",
        )
        .unwrap();
        fs::write(
            root.join("rs/src/planner/inner.rs"),
            "pub fn run(n: usize) -> usize { n }\npub fn local() -> usize { run(0) }\npub struct Engine;\nimpl Engine { pub fn go() {} }\n",
        )
        .unwrap();
        fs::write(
            root.join("rs/src/app.rs"),
            "use crate::planner::run as f;\nuse crate::planner as p;\npub fn test_calls() -> usize { f(1) + crate::planner::run(2) + p::run(3) }\npub fn test_qual() { crate::planner::Engine::go(); }\n",
        )
        .unwrap();

        let rs_res = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root: &root.join("rs"),
                target_file: "src/planner/inner.rs",
                symbol: "run",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let rs_by_path: HashMap<&str, Vec<&Value>> = rs_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                (
                    f["path"].as_str().unwrap(),
                    f["calls"].as_array().unwrap().iter().collect(),
                )
            })
            .collect();
        assert_eq!(rs_by_path["src/planner/inner.rs"][0]["resolution"], "same-file-binding");
        assert_eq!(ev_of(rs_by_path["src/planner/inner.rs"][0]), vec!["lexical-binding", "def-verified"]);
        let app_calls = &rs_by_path["src/app.rs"];
        assert_eq!(app_calls.len(), 3);
        assert_eq!(app_calls[0]["resolution"], "import-alias");
        assert_eq!(
            ev_of(app_calls[0]),
            vec!["rust-use", "lexical-binding", "alias", "reexport-chain", "def-verified"]
        );
        assert_eq!(app_calls[1]["resolution"], "scoped-path");
        assert_eq!(
            ev_of(app_calls[1]),
            vec!["scoped-path", "reexport-chain", "def-verified"]
        );
        assert_eq!(app_calls[2]["resolution"], "use-scoped-path");
        assert_eq!(
            ev_of(app_calls[2]),
            vec!["rust-use", "lexical-binding", "scoped-path", "alias", "reexport-chain", "def-verified"]
        );

        let rs_qual = find_callers(
            &mut Parser::new(),
            &CallersRequest {
                root: &root.join("rs"),
                target_file: "src/planner/inner.rs",
                symbol: "Engine::go",
                ignore_dirs: &[],
                max_files: None,
                max_calls: None,
                include_tests: true,
            },
        )
        .unwrap();
        let qual_hit = &rs_qual["files"][0]["calls"][0];
        assert_eq!(qual_hit["matchKind"], "qualified");
        assert_eq!(qual_hit["resolution"], "scoped-path");
        assert_eq!(
            ev_of(qual_hit),
            vec!["scoped-path", "reexport-chain", "def-verified", "qualified-target"]
        );
    }
}
