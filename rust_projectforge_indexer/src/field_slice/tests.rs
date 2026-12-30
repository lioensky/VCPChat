use std::collections::BTreeMap;

use super::{analyze_request, analyze_snapshot, SliceDocCache, SliceRequest};

fn snap(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

#[test]
fn raw_offsets_and_versions_across_modules_and_sfc() {
    use sha2::{Digest, Sha256};
    let lib = "\u{feff}// 🐳\r\nexport function make(){ return {user: '鲸'}; }";
    for sep in ["\n", "\r\n"] {
        let src = format!("\u{feff}import {{make}} from './lib.js';{sep}// 中文{sep}const r=make(); r.user;");
        let files = snap(&[("i.js", &src), ("lib.js", lib)]);
        let off = src.rfind("user").unwrap();
        let r = analyze_snapshot(files, "i.js", Some(off), None, None, None);
        assert_eq!(r["coordinates"], "raw-utf8");
        assert_eq!(r["presence"], "present", "{r}");
        assert_eq!(r["consumer"]["start"], off - 2);
        assert_eq!(r["source"]["start"], lib.find("'鲸'").unwrap());
        for (file, text) in [("i.js", src.as_str()), ("lib.js", lib)] {
            assert_eq!(r["versions"][file], format!("{:x}", Sha256::digest(text.as_bytes())));
        }
    }
    let vue = "<template>鲸</template>\r\n<script>const x={v:1}; x.v;</script>";
    let r = analyze_snapshot(snap(&[("a.vue",vue)]), "a.vue", Some(vue.rfind('v').unwrap()), None, None, None);
    assert_eq!(r["source"]["start"], vue.find('1').unwrap(), "{r}");
}

#[test]
fn raw_parameter_gap_and_invalid_offsets() {
    let src = "\u{feff}// 🐳\r\nfunction f(v) {return v.user}";
    let run = |off| analyze_snapshot(snap(&[("i.js",src)]), "i.js", Some(off), None, None, None);
    let r = run(src.find("user").unwrap());
    assert_eq!(r["stop"]["reason"], "parameter");
    assert_eq!(r["stop"]["at"]["start"], src.find('v').unwrap());
    assert_eq!(run(src.find('🐳').unwrap()+1)["stop"]["reason"], "offset");
    let cr = "const x={v:1};\rx.v";
    assert_eq!(analyze_snapshot(snap(&[("i.js",cr)]), "i.js", None, Some(2), None, None)["presence"], "unknown");
}

#[test]
fn discriminant_ternary_guard_prunes_skip_arm() {
    let files = snap(&[
        (
            "plan.js",
            r#"
function makeSkip(reason) {
    return { action: 'skip', reason };
}
export function planCompaction(flag) {
    if (!flag) return makeSkip('disabled');
    return { action: 'compact', trigger: 'token-budget' };
}
"#,
        ),
        (
            "entry.js",
            r#"
import { planCompaction } from './plan.js';
export function run(flag) {
    const plan = planCompaction(flag);
    const t = plan.action === 'compact' ? plan.trigger : null;
    return t;
}
"#,
        ),
    ]);
    let res = analyze_snapshot(files, "entry.js", None, Some(5), Some("trigger"), None);
    assert_eq!(res["presence"], "present", "res={res}");
    assert_eq!(res["source"]["file"], "plan.js");
    assert!(res["stats"]["guard_pruned"].as_u64().unwrap_or(0) >= 1);
}

#[test]
fn early_exit_non_null_guard_refutes_null_arm() {
    let files = snap(&[(
        "receipt.js",
        r#"
function parseReceipt(raw) {
    if (!raw) return null;
    return { verdict: 'ok', count: 3 };
}
export function readVerdict(raw) {
    const r = parseReceipt(raw);
    if (!r) return 'missing';
    return r.verdict;
}
"#,
    )]);
    let res = analyze_snapshot(files, "receipt.js", None, Some(9), Some("verdict"), None);
    assert_eq!(res["presence"], "present", "res={res}");
    assert_eq!(res["source"]["line"], 4);
    assert!(res["stats"]["guard_pruned"].as_u64().unwrap_or(0) >= 1);
}

#[test]
fn unguarded_nullable_receiver_stays_unknown() {
    let files = snap(&[(
        "receipt.js",
        r#"
function parseReceipt(raw) {
    if (!raw) return null;
    return { verdict: 'ok' };
}
export function readVerdict(raw) {
    const r = parseReceipt(raw);
    return r.verdict;
}
"#,
    )]);
    let res = analyze_snapshot(files, "receipt.js", None, Some(8), Some("verdict"), None);
    assert_eq!(res["presence"], "unknown", "res={res}");
    assert_eq!(res["stop"]["reason"], "nullish_receiver");
}

#[test]
fn short_circuit_nullish_and_or_flow() {
    let files = snap(&[(
        "app.js",
        r#"
function getCfg(a) {
    const primary = null;
    const cfg = primary ?? { mode: 'fast', retries: 2 };
    const fallback = cfg || { mode: 'slow' };
    return fallback.mode;
}
"#,
    )]);
    let res = analyze_snapshot(files, "app.js", None, Some(6), Some("mode"), None);
    assert_eq!(res["presence"], "present", "res={res}");
    assert_eq!(res["source"]["line"], 4);
}

#[test]
fn typescript_assertions_and_vue_sfc_work() {
    let files = snap(&[
        (
            "types.ts",
            r#"
export function makeState() {
    return ({ ready: true } as const);
}
"#,
        ),
        (
            "App.vue",
            r#"<template><div>hi</div></template>
<script setup lang="ts">
import { makeState } from './types';
const st = makeState()!;
const ok = st.ready;
</script>
"#,
        ),
    ]);
    let res = analyze_snapshot(files, "App.vue", None, Some(5), Some("ready"), None);
    assert_eq!(res["presence"], "present", "res={res}");
    assert_eq!(res["source"]["file"], "types.ts");
}

#[test]
fn cross_script_iife_global_mount_resolves() {
    let files = snap(&[
        (
            "flowlockProtocol.js",
            r#"
(function(global) {
    global.flowlockProtocol = Object.freeze({ version: 'v2', active: true });
})(typeof window !== 'undefined' ? window : globalThis);
"#,
        ),
        (
            "consumer.js",
            r#"
export function check() {
    return window.flowlockProtocol.version;
}
"#,
        ),
    ]);
    let res = analyze_snapshot(files, "consumer.js", None, Some(3), Some("version"), None);
    assert_eq!(res["presence"], "present", "res={res}");
    assert_eq!(res["source"]["file"], "flowlockProtocol.js");
}

#[test]
fn for_of_loop_reports_collection_iter_gap() {
    let files = snap(&[(
        "iter.js",
        r#"
export function f(items) {
    for (const item of items) {
        console.log(item.name);
    }
}
"#,
    )]);
    let res = analyze_snapshot(files, "iter.js", None, Some(4), Some("name"), None);
    assert_eq!(res["presence"], "unknown", "res={res}");
    assert_eq!(res["stop"]["reason"], "collection_iter");
}

#[test]
fn spread_right_to_left_and_absent_closed_object() {
    let files = snap(&[(
        "spread.js",
        r#"
function build(extra) {
    const a = { ...extra, items: [1, 2] };
    const b = { items: [1, 2], ...extra };
    const c = { other: 1 };
    return [a.items, b.items, c.items];
}
"#,
    )]);
    let src = files.get("spread.js").unwrap();
    let off_a = src.find("a.items").unwrap() + 2;
    let off_b = src.find("b.items").unwrap() + 2;
    let off_c = src.find("c.items").unwrap() + 2;

    let ra = analyze_snapshot(files.clone(), "spread.js", Some(off_a), None, None, None);
    assert_eq!(ra["presence"], "present", "ra={ra}");
    assert!(ra["source"].is_object());
    assert!(ra["stop"].is_null());

    let rb = analyze_snapshot(files.clone(), "spread.js", Some(off_b), None, None, None);
    assert_eq!(rb["presence"], "present", "rb={rb}");
    assert!(rb["source"].is_null());
    assert!(rb["stop"].is_object());

    let rc = analyze_snapshot(files, "spread.js", Some(off_c), None, None, None);
    assert_eq!(rc["presence"], "absent", "rc={rc}");
}

#[test]
fn doc_cache_reuses_parsed_trees_across_requests() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        dir.path().join("mod.js"),
        "export function make() { return { ok: 42 }; }\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("main.js"),
        "import { make } from './mod.js';\nconst x = make();\nconsole.log(x.ok);\n",
    )
    .unwrap();

    let mut cache = SliceDocCache::default();
    let req1 = SliceRequest {
        root: Some(dir.path().to_path_buf()),
        entry: "main.js".to_string(),
        line: Some(3),
        prop: Some("ok".to_string()),
        ..Default::default()
    };
    let r1 = analyze_request(req1.clone(), Some(&mut cache), None);
    assert_eq!(r1["presence"], "present", "r1={r1}");
    assert_eq!(r1["stats"]["disk_reads"], 2);
    assert_eq!(r1["stats"]["tree_cache_hits"], 0);

    let r2 = analyze_request(req1.clone(), Some(&mut cache), None);
    assert_eq!(r2["presence"], "present", "r2={r2}");
    assert_eq!(r2["stats"]["disk_reads"], 0);
    assert_eq!(r2["stats"]["tree_cache_hits"], 2);

    // Explicit path invalidation evicts only the modified module.
    cache.invalidate_paths(&[dir.path().join("mod.js")]);
    assert_eq!(cache.len(), 1);
    let r3 = analyze_request(req1, Some(&mut cache), None);
    assert_eq!(r3["presence"], "present", "r3={r3}");
    assert_eq!(r3["stats"]["disk_reads"], 1);
    assert_eq!(r3["stats"]["tree_cache_hits"], 1);
}

#[test]
fn metamorphic_invariance_under_five_semantics_preserving_transforms() {
    let variants = [
        // 0. Baseline
        r#"function core(x) { return { items: [x], tag: 'v2' }; }
export function run(v) {
    const r = core(v);
    return r.items;
}"#,
        // 1. Alpha-renaming
        r#"function producer_alpha(arg_z) { return { items: [arg_z], tag: 'v2' }; }
export function entry_beta(val_q) {
    const out_k = producer_alpha(val_q);
    return out_k.items;
}"#,
        // 2. Multi-hop temporary variable forwarding
        r#"function core(x) { const base = { items: [x], tag: 'v2' }; const mid = base; return mid; }
export function run(v) {
    const r0 = core(v);
    const r1 = r0;
    return r1.items;
}"#,
        // 3. Destructure + re-pack
        r#"function core(x) { return { items: [x], tag: 'v2' }; }
export function run(v) {
    const { items, tag } = core(v);
    const packed = { tag, items };
    return packed.items;
}"#,
        // 4. Curried closure factory + Object.freeze
        r#"const makeFactory = (x) => () => Object.freeze({ items: [x], tag: 'v2' });
export function run(v) {
    const fn = makeFactory(v);
    const r = fn();
    return r.items;
}"#,
        // 5. Dominating guard over unreachable skip arm
        r#"function core(x, flag) { if (!flag) return { kind: 'skip' }; return { kind: 'ok', items: [x] }; }
export function run(v, flag) {
    const r = core(v, flag);
    if (r.kind !== 'ok') return null;
    return r.items;
}"#,
    ];
    for (idx, src) in variants.iter().enumerate() {
        let off = src.rfind(".items").unwrap() + 1;
        let res = analyze_snapshot(snap(&[("case.js", src)]), "case.js", Some(off), None, None, None);
        assert_eq!(res["presence"], "present", "variant #{idx} failed: {res}");
        assert!(res["source"].is_object(), "variant #{idx} missing source: {res}");
    }
}

#[test]
fn counterexample_regressions_relative_import_cjs_alias_mutation_guards_and_cache_hash() {
    // 1. Relative import `./mod.js` in `sub/entry.js` must NOT be hijacked by root `mod.js`.
    let rel_files = snap(&[
        ("mod.js", "export function make() { return { rootOnly: 1 }; }"),
        ("sub/mod.js", "export function make() { return { subOnly: 2 }; }"),
        (
            "sub/entry.js",
            "import { make } from './mod.js';\nconst r = make();\nconsole.log(r.subOnly, r.rootOnly);\n",
        ),
    ]);
    let r_sub = analyze_snapshot(rel_files.clone(), "sub/entry.js", None, Some(3), Some("subOnly"), None);
    assert_eq!(r_sub["presence"], "present", "r_sub={r_sub}");
    let r_root = analyze_snapshot(rel_files, "sub/entry.js", None, Some(3), Some("rootOnly"), None);
    assert_eq!(r_root["presence"], "absent", "r_root={r_root}");

    // 2. CommonJS `require('./mod.cjs')` resolves relative to caller file instead of failing with dynamic_import.
    let cjs_files = snap(&[
        ("sub/mod.cjs", "module.exports = { make() { return { cjsOk: 9 }; } };"),
        (
            "sub/app.cjs",
            "const { make } = require('./mod.cjs');\nconst x = make();\nconsole.log(x.cjsOk);\n",
        ),
    ]);
    let r_cjs = analyze_snapshot(cjs_files, "sub/app.cjs", None, Some(3), Some("cjsOk"), None);
    assert_eq!(r_cjs["presence"], "present", "r_cjs={r_cjs}");
    assert!(r_cjs["source"].is_object(), "r_cjs={r_cjs}");

    // 3. Local alias mutation (`const alias = obj; alias.extra = 1;`) must be caught as `mutation`, never `absent`.
    let alias_src = r#"function make() {
    const base = { fixed: 1 };
    const alias = base;
    alias.injected = 2;
    return base;
}
const r = make();
console.log(r.injected, r.missing);
"#;
    let r_alias = analyze_snapshot(snap(&[("alias.js", alias_src)]), "alias.js", None, Some(8), Some("missing"), None);
    assert_eq!(r_alias["presence"], "unknown", "r_alias={r_alias}");
    assert_eq!(r_alias["stop"]["reason"], "mutation", "r_alias={r_alias}");

    // 4a. Guard numeric equivalence: `1.0` vs `1` must not be falsely refuted.
    let num_src = r#"function make(flag) {
    if (!flag) return { ver: 2, skip: true };
    return { ver: 1.0, ok: 123 };
}
const r = make(true);
if (r.ver === 1) {
    console.log(r.ok);
}
"#;
    let r_num = analyze_snapshot(snap(&[("num.js", num_src)]), "num.js", None, Some(7), Some("ok"), None);
    assert_eq!(r_num["presence"], "present", "r_num={r_num}");

    // 4b. Guard empty array `.length`: `[].length` is `0` (falsy), not truthy Array.
    let arr_src = r#"function make(empty) {
    if (empty) return { items: [], emptyOnly: 7 };
    return { items: [1], fullOnly: 8 };
}
const r = make(true);
if (!r.items.length) {
    console.log(r.emptyOnly);
}
"#;
    let r_arr = analyze_snapshot(snap(&[("arr.js", arr_src)]), "arr.js", None, Some(7), Some("emptyOnly"), None);
    assert_eq!(r_arr["presence"], "present", "r_arr={r_arr}");

    // 4c. Guard `'toString' in r`: prototype property check must not refute plain object literal.
    let proto_src = r#"function make() { return { ownKey: 55 }; }
const r = make();
if ('toString' in r) {
    console.log(r.ownKey);
}
"#;
    let r_proto = analyze_snapshot(snap(&[("proto.js", proto_src)]), "proto.js", None, Some(4), Some("ownKey"), None);
    assert_eq!(r_proto["presence"], "present", "r_proto={r_proto}");

    // 5. Global bridge with a second unparseable candidate must conservatively degrade to `global_ambiguous`.
    let global_files = snap(&[
        ("good.js", "window.SharedMod = { clean: () => ({ ok: 1 }) };"),
        ("broken.js", "window.SharedMod = { @@@ syntax error"),
        ("consumer.js", "const r = SharedMod.clean();\nconsole.log(r.ok);\n"),
    ]);
    let r_glob = analyze_snapshot(global_files, "consumer.js", None, Some(2), Some("ok"), None);
    assert_eq!(r_glob["presence"], "unknown", "r_glob={r_glob}");
    assert_eq!(r_glob["stop"]["reason"], "global_ambiguous", "r_glob={r_glob}");

    // 6. SliceDocCache same-length & same-mtime overwrite must still detect content change via SHA256.
    let dir = tempfile::tempdir().expect("tempdir");
    let mod_path = dir.path().join("mod.js");
    let main_path = dir.path().join("main.js");
    std::fs::write(&mod_path, "export function make() { return { ok: 42 }; }\n").unwrap();
    std::fs::write(
        &main_path,
        "import { make } from './mod.js';\nconst x = make();\nconsole.log(x.ok);\n",
    )
    .unwrap();
    let orig_mtime = std::fs::metadata(&mod_path).unwrap().modified().unwrap();

    let mut cache = SliceDocCache::default();
    let req = SliceRequest {
        root: Some(dir.path().to_path_buf()),
        entry: "main.js".to_string(),
        line: Some(3),
        prop: Some("ok".to_string()),
        ..Default::default()
    };
    let first = analyze_request(req.clone(), Some(&mut cache), None);
    assert_eq!(first["presence"], "present");

    // Overwrite `mod.js` with exact same byte length (`ok` -> `no`) and restore original mtime.
    std::fs::write(&mod_path, "export function make() { return { no: 42 }; }\n").unwrap();
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&mod_path) {
        let _ = f.set_modified(orig_mtime);
    }
    let second = analyze_request(req, Some(&mut cache), None);
    assert_eq!(second["presence"], "absent", "stale tree returned despite content change: {second}");
}

#[test]
fn parameter_gap_names_the_lexical_owner_without_inventing_a_value() {
    for (src, name) in [
        ("\u{feff}// 鲸\r\nfunction present(k, v){return v.length}", Some("present")),
        ("const use = v => v.length", Some("use")),
        ("function outer(){return xs.map(v => v.length)}", None),
    ] {
        let r = analyze_snapshot(snap(&[("p.js", src)]), "p.js", src.find("length"), None, None, None);
        assert_eq!(r["presence"], "unknown");
        assert_eq!(r["stop"]["reason"], "parameter", "{r}");
        assert_eq!(r["stop"]["target"]["symbol"].as_str(), name, "{r}");
        if name.is_some() { assert_eq!(r["stop"]["target"]["file"], "p.js"); }
    }
}

#[test]
fn forward_rest_and_bound_prefix_only_when_isolated() {
    let run = |src: &str| analyze_snapshot(snap(&[("a.js",src)]), "a.js", Some(src.rfind("answer").unwrap()),None,None,None);
    for src in [
        "function pick(a,b){return b} function forward(tag,...xs){return pick(...xs)} forward(0,{}, {answer:42}).answer;",
        "function pick(a,b){return b} const bound=pick.bind(null,0);bound({answer:42}).answer;",
        "const pick=(a,b)=>b;const bound=pick.bind(null,0);function f(...args){return bound(...args)} f({answer:42}).answer;",
    ] {
        let r=run(src);assert_eq!(r["presence"],"present","{r}");assert_eq!(r["source"]["start"],src.find("42").unwrap());
    }
    for src in [
        "function pick(x){return x} function f(...xs){xs.reverse();return pick(...xs)} f({answer:42},{}).answer;",
        "function pick(x){return x} function f(...xs){const alias=xs;return pick(...xs)} f({answer:42}).answer;",
        "function pick(x){return x} pick.bind=other;const b=pick.bind(null);b({answer:42}).answer;",
        "function pick(x){return x} pick(...unknown).answer;",
    ] { let r=run(src);assert_eq!(r["presence"],"unknown","{r}"); }
}
