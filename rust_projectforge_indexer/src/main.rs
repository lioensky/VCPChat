//! ProjectForge AST 符号索引 sidecar。
//!
//! 由 ProjectForge 插件进程拉起并独占持有，stdio JSON-lines 通信：
//! - 启动后 stdout 输出一行 READY：`{"type":"ready","protocolVersion":1,"languages":[...]}`；
//! - 之后每行一个请求 `{"id":1,"method":"outline","params":{...}}`，
//!   每行一个响应 `{"id":1,"ok":true,"result":{...}}` 或 `{"id":1,"ok":false,"error":{"code","message"}}`；
//! - stdin 关闭（插件进程退出）即退出，不会遗留孤儿进程；日志只写 stderr。
//!
//! 方法：
//! - `ping`
//! - `outline { text, lang? , path? }`：解析调用方给出的文本（调用方持有内容与 hash，区间与之严格对应）；
//! - `findSymbols { root, name, kind?, glob?, exact?, limit?, ignoreDirs? }`：扫描目录按名称查找定义（mtime+size 缓存）；
//!   ignoreDirs 由插件传入（单一来源：workspaceIndex.js 的 DEFAULT_IGNORED_DIRS），缺省用内置列表；
//! - `facts { root, glob?, ignoreDirs?, bridgeGlobals? }`（协议 2 起）：扫描 JS 族源码与 HTML 页面的链路事实
//!   （require/import、IPC 注册/调用/推送、preload 桥接成员访问、window 全局、exposeInMainWorld、HTML 脚本顺序）；
//! - `clearCache`、`shutdown`。

mod facts;
mod binary;
mod lang;
mod path_util;
mod ast_util;
mod persist_index;
mod scan;
mod native_search;
mod native_refs;
mod native_graph;
mod contract_check;
mod federated_graph;
mod field_slice;
mod code_unit;
mod watcher;
mod sfc;
mod lean;
mod symbols;
mod geo;
mod component;
mod transport;
mod storage;
mod service;
mod edit;
mod text_snapshot;
mod symbol_address;
mod project_path;
mod edit_pipeline;
mod file_replace;
mod file_commit;
mod file_service;
mod commit_journal;
mod line_diff;
mod commit_coordinator;
mod validation;
mod validation_process;
mod edit_service;
mod edit_tickets;
mod service_config;
mod todo_refs;
mod elision;
mod diff_symbols;

use std::io::{self, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, TryRecvError};
use std::sync::Arc;
use std::thread;

use serde_json::{json, Value};
use tree_sitter::Parser;

use lang::Lang;
use scan::{Cache, Query};

pub const PROTOCOL_VERSION: u32 = 3;
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// 每次空闲补齐的字节预算（并行解析，批内按大小降序）。
/// 补齐可被新请求中止，因此预算只影响吞吐，不影响请求等待时间。
pub(crate) const PENDING_BATCH_BYTES: u64 = 4 * 1024 * 1024;

pub(crate) struct Failure {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> Failure {
    Failure { code, message: message.into() }
}

pub(crate) struct State {
    pub(crate) parser: Parser,
    pub(crate) cache: Cache,
    pub(crate) slice_cache: field_slice::SliceDocCache,
    pub(crate) unit_cache: code_unit::CodeUnitCache,
}

fn str_param<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn str_list(params: &Value, key: &str) -> Vec<String> {
    match params.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
        _ => Vec::new(),
    }
}

pub(crate) fn handle_index_rpc(state: &mut State, method: &str, params: &Value) -> Result<Value, Failure> {
    match method {
        "ping" | "index.ping" => Ok(json!({
            "pong": true,
            "cached": state.cache.len(),
            "pending": state.cache.pending_len(),
            "watchedRoots": state.cache.watched_roots(),
            "persisted": state.cache.persisted_count()
        })),
        "stats" | "index.stats" => Ok(json!({
            "cached": state.cache.len(),
            "sliceTrees": state.slice_cache.len(),
            "codeUnitCache": state.unit_cache.stats_json(),
            "watchedRoots": state.cache.watched_roots(),
            "dirtyEvents": state.cache.dirty_events(),
            "persisted": state.cache.persisted_count()
        })),
        "outline" | "index.outline" => {
            let path_opt = str_param(params, "path");
            let lang_opt = str_param(params, "lang");
            let is_bin = path_opt.is_some_and(|p| Lang::is_binary_path(Path::new(p)))
                || lang_opt == Some("binary");

            if is_bin {
                let p = path_opt.ok_or_else(|| fail("INVALID_PARAMS", "二进制 outline 需要 path 参数"))?;
                let meta = binary::parse_binary(Path::new(p)).map_err(|e| fail("PARSE_FAILED", e))?;
                return serde_json::to_value(meta).map_err(|e| fail("INTERNAL", e.to_string()));
            }

            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| fail("INVALID_PARAMS", "outline 需要 text"))?;
            if text.len() > MAX_TEXT_BYTES {
                return Err(fail("TOO_LARGE", format!("文本超过 {MAX_TEXT_BYTES} 字节上限")));
            }
            // 优先 Tree-sitter grammar；无 grammar 的语言回退几何 Outline（二期①）
            if let Some(lang) = lang_opt
                .and_then(Lang::from_name)
                .or_else(|| path_opt.and_then(|p| Lang::from_path(Path::new(p))))
            {
                let mut o = symbols::outline(lang, text, &mut state.parser).map_err(|e| fail("PARSE_FAILED", e))?;
                if o.has_error && lang != Lang::Lean {
                    // 二期②：语法破损时用几何拱修正符号边界（保守止血）
                    geo::heal_outline(&mut o, text, geo::ScanStyle::for_lang(lang));
                }
                return serde_json::to_value(&o).map_err(|e| fail("INTERNAL", e.to_string()));
            }
            if let Some(prof) = lang_opt
                .and_then(geo::profile_from_name)
                .or_else(|| path_opt.and_then(|p| geo::profile_from_path(Path::new(p))))
            {
                let o = geo::geo_outline(text, &prof);
                return serde_json::to_value(o).map_err(|e| fail("INTERNAL", e.to_string()));
            }
            Err(fail("UNSUPPORTED_LANG", "不支持的语言（无 grammar 且无几何档案）"))
        }
        "findSymbols" | "index.findSymbols" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "findSymbols 需要 root"))?;
            let name = str_param(params, "name").ok_or_else(|| fail("INVALID_PARAMS", "findSymbols 需要 name"))?;
            let glob = str_list(params, "glob");
            let q = Query {
                name: name.to_string(),
                kind: str_param(params, "kind").map(String::from),
                glob,
                exact: params.get("exact").and_then(Value::as_bool).unwrap_or(false),
                limit: params.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 500) as usize,
                ignore_dirs: params
                    .get("ignoreDirs")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                    .unwrap_or_default(),
            };
            let r = state.cache.search(&PathBuf::from(root), &q).map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "facts" | "index.facts" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "facts 需要 root"))?;
            let mut bridge = str_list(params, "bridgeGlobals");
            if bridge.is_empty() {
                bridge = facts::DEFAULT_BRIDGE_GLOBALS.iter().map(|&s| s.to_string()).collect();
            }
            let r = state
                .cache
                .facts(&PathBuf::from(root), &str_list(params, "glob"), &str_list(params, "ignoreDirs"), &bridge)
                .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "clearCache" | "index.clearCache" => {
            state.cache.clear();
            state.slice_cache.clear();
            state.unit_cache.clear();
            Ok(json!({ "cleared": true }))
        }
        "listFiles" | "index.listFiles" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "listFiles 需要 root"))?;
            let max_files = params
                .get("maxFiles")
                .and_then(Value::as_u64)
                .unwrap_or(native_search::DEFAULT_MAX_FILES as u64)
                .clamp(1, 500_000) as usize;
            let include_hash = params
                .get("hash")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let r = native_search::list_files_native_with_hash(
                &mut state.cache,
                &PathBuf::from(root),
                &str_list(params, "glob"),
                &str_list(params, "ignoreDirs"),
                max_files,
                include_hash,
            )
            .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "searchText" | "index.searchText" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "searchText 需要 root"))?;
            let query = params
                .get("query")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| fail("INVALID_PARAMS", "searchText 需要 query"))?;
            let req = native_search::SearchTextRequest {
                root: PathBuf::from(root),
                query: query.to_string(),
                glob: str_list(params, "glob"),
                ignore_dirs: str_list(params, "ignoreDirs"),
                is_regex: params.get("isRegex").and_then(Value::as_bool).unwrap_or(false),
                case_sensitive: params.get("caseSensitive").and_then(Value::as_bool).unwrap_or(false),
                context_lines: params.get("contextLines").and_then(Value::as_u64).unwrap_or(0).clamp(0, 20) as usize,
                max_results: params
                    .get("maxResults")
                    .and_then(Value::as_u64)
                    .unwrap_or(native_search::DEFAULT_MAX_RESULTS as u64)
                    .clamp(1, 5000) as usize,
                max_files: params
                    .get("maxFiles")
                    .and_then(Value::as_u64)
                    .unwrap_or(native_search::DEFAULT_MAX_FILES as u64)
                    .clamp(1, 500_000) as usize,
                max_file_bytes: params
                    .get("maxFileBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(native_search::DEFAULT_MAX_FILE_BYTES)
                    .clamp(1, 64 * 1024 * 1024),
            };
            let r = native_search::search_text_native(&mut state.cache, &req)
                .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "references" | "index.references" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "references 需要 root"))?;
            let name = str_param(params, "name").ok_or_else(|| fail("INVALID_PARAMS", "references 需要 name"))?;
            let req = native_refs::ReferencesRequest {
                root: PathBuf::from(root),
                name: name.to_string(),
                path: str_param(params, "path").map(String::from),
                glob: str_list(params, "glob"),
                ignore_dirs: str_list(params, "ignoreDirs"),
                include_tests: params.get("includeTests").and_then(Value::as_bool).unwrap_or(true),
                limit: params.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 5000) as usize,
                max_per_file: params.get("maxPerFile").and_then(Value::as_u64).unwrap_or(5).clamp(1, 1000) as usize,
                budget_ms: params.get("budgetMs").and_then(Value::as_u64).unwrap_or(4000).clamp(0, 120_000),
            };
            let r = native_refs::find_references_native(&mut state.cache, &mut state.parser, &req)
                .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "writeImpact" | "index.writeImpact" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "writeImpact 需要 root"))?;
            let changed_paths = str_list(params, "changedPaths");
            let mut before_exports: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
            if let Some(obj) = params.get("beforeExports").and_then(Value::as_object) {
                for (k, v) in obj {
                    if let Some(arr) = v.as_array() {
                        let syms: Vec<String> = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect();
                        before_exports.insert(k.clone(), syms);
                    }
                }
            }
            let max_callers = params.get("maxCallers").and_then(Value::as_u64).unwrap_or(3).clamp(0, 100) as usize;
            let max_tests = params.get("maxTests").and_then(Value::as_u64).unwrap_or(3).clamp(0, 100) as usize;
            let r = native_graph::write_impact_native(
                &mut state.cache,
                &PathBuf::from(root),
                &changed_paths,
                &before_exports,
                &str_list(params, "ignoreDirs"),
                max_callers,
                max_tests,
            )
            .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(r).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        "contracts" | "index.contracts" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "contracts 需要 root"))?;
            let path = str_param(params, "path").ok_or_else(|| fail("INVALID_PARAMS", "contracts 需要 path"))?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(8).clamp(1, 64) as usize;
            let contracts = contract_check::project_file_contracts(
                &mut state.cache,
                &PathBuf::from(root),
                path,
                &str_list(params, "ignoreDirs"),
                limit,
            )
            .map_err(|e| fail("SEARCH_FAILED", e))?;
            Ok(json!({ "contracts": contracts }))
        }
        "codeUnit" | "index.codeUnit" => {
            let text = params.get("text").and_then(Value::as_str)
                .ok_or_else(|| fail("INVALID_PARAMS", "codeUnit requires text"))?;
            let path_param = str_param(params, "path");
            let lang_param = str_param(params, "lang");
            let lang = code_unit::detect_lang(lang_param, path_param)
                .map_err(|e| fail("CODE_UNIT_FAILED", e))?;
            let include_nested = params
                .get("deep")
                .or_else(|| params.get("includeNested"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let root_buf = str_param(params, "root").map(PathBuf::from);
            state
                .unit_cache
                .extract_unit_cached(
                    &mut state.parser,
                    Some(&mut state.cache),
                    root_buf.as_deref(),
                    path_param,
                    lang,
                    text,
                    str_param(params, "symbol"),
                    include_nested,
                    params.get("readSites").and_then(Value::as_bool).unwrap_or(false),
                )
                .map_err(|e| fail("CODE_UNIT_FAILED", e))
        }
        "codeUnitCallers" | "index.codeUnitCallers" => {
            let root = str_param(params, "root")
                .ok_or_else(|| fail("INVALID_PARAMS", "codeUnitCallers requires root"))?;
            let path = str_param(params, "path")
                .ok_or_else(|| fail("INVALID_PARAMS", "codeUnitCallers requires path"))?;
            let symbol = str_param(params, "symbol")
                .ok_or_else(|| fail("INVALID_PARAMS", "codeUnitCallers requires symbol"))?;
            let ignore_dirs = str_list(params, "ignoreDirs");
            let max_files = params
                .get("maxFiles")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            let max_calls = params
                .get("maxCalls")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            let include_tests = params
                .get("includeTests")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            code_unit::callers::find_callers_with_cache(
                &mut state.parser,
                &mut state.unit_cache,
                Some(&mut state.cache),
                &code_unit::callers::CallersRequest {
                    root: &PathBuf::from(root),
                    target_file: path,
                    symbol,
                    ignore_dirs: &ignore_dirs,
                    max_files,
                    max_calls,
                    include_tests,
                },
            )
            .map_err(|e| fail("CODE_UNIT_FAILED", e))
        }
        "fieldSlice" | "index.fieldSlice" => {
            let entry = str_param(params, "entry")
                .or_else(|| str_param(params, "path"))
                .ok_or_else(|| fail("INVALID_PARAMS", "fieldSlice 需要 entry 或 path"))?;
            let root = str_param(params, "root").map(PathBuf::from);
            let files: std::collections::BTreeMap<String, String> = params
                .get("files")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            if root.is_none() && files.is_empty() {
                return Err(fail("INVALID_PARAMS", "fieldSlice 需要 root 或 files"));
            }
            let req = field_slice::SliceRequest {
                root,
                files,
                entry: entry.to_string(),
                offset: params.get("offset").and_then(Value::as_u64).map(|n| n as usize),
                line: params.get("line").and_then(Value::as_u64).map(|n| n as usize),
                col: params.get("col").and_then(Value::as_u64).map(|n| n as usize),
                prop: str_param(params, "prop").map(str::to_string),
                budget: params.get("budget").and_then(Value::as_u64).map(|n| n as usize),
                ignore_dirs: str_list(params, "ignoreDirs"),
            };
            let bridge = params.get("bridge").map(|v| serde_json::from_value(v.clone()))
                .transpose().map_err(|_| fail("INVALID_PARAMS", "invalid fieldSlice bridge"))?;
            let selection = params.get("selection").map(|v| serde_json::from_value(v.clone()))
                .transpose().map_err(|_| fail("INVALID_PARAMS", "invalid fieldSlice selection"))?;
            Ok(field_slice::analyze_with_bridge(
                req,
                Some(&mut state.slice_cache),
                Some(&mut state.cache),
                bridge,
                selection,
            ))
        }
        "contractCheck" | "index.contractCheck" => {
            let root = str_param(params, "root").ok_or_else(|| fail("INVALID_PARAMS", "contractCheck 需要 root"))?;
            let path = str_param(params, "path").ok_or_else(|| fail("INVALID_PARAMS", "contractCheck 需要 path"))?;
            let text = params.get("text").and_then(Value::as_str).ok_or_else(|| fail("INVALID_PARAMS", "contractCheck 需要 text"))?;
            let mismatches = contract_check::check_file_contracts(
                &mut state.cache,
                Some(&mut state.slice_cache),
                &mut state.parser,
                &PathBuf::from(root),
                path,
                text,
                &str_list(params, "ignoreDirs"),
            )
            .map_err(|e| fail("SEARCH_FAILED", e))?;
            Ok(json!({ "mismatches": mismatches }))
        }
        "federatedImpact" | "index.federatedImpact" => {
            let raw_mounts = params
                .get("mounts")
                .and_then(Value::as_array)
                .ok_or_else(|| fail("INVALID_PARAMS", "federatedImpact 需要 mounts 数组"))?;
            let mut mounts = Vec::new();
            for item in raw_mounts {
                let alias = item.get("alias").and_then(Value::as_str).unwrap_or("").trim();
                let root = item.get("root").and_then(Value::as_str).unwrap_or("").trim();
                if !alias.is_empty() && !root.is_empty() {
                    mounts.push((alias.to_string(), PathBuf::from(root)));
                }
            }
            if mounts.is_empty() {
                return Err(fail("INVALID_PARAMS", "federatedImpact 的 mounts 不能为空"));
            }
            let changed_paths = str_list(params, "changedPaths");
            let max_hits = params.get("maxHits").and_then(Value::as_u64).unwrap_or(16).clamp(1, 200) as usize;
            let res = federated_graph::analyze_federated_impact(
                &mut state.cache,
                &mounts,
                &changed_paths,
                &str_list(params, "ignoreDirs"),
                max_hits,
            )
            .map_err(|e| fail("SEARCH_FAILED", e))?;
            serde_json::to_value(res).map_err(|e| fail("INTERNAL", e.to_string()))
        }
        _ => Err(fail("UNKNOWN_METHOD", format!("未知方法：{method}"))),
    }
}

fn write_line(out: &mut impl Write, value: &Value) -> io::Result<()> {
    transport::write_frame(out, value)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        if !matches!(args.len(),3|5) || args[0] != "--storage-service" || args[1] != "--db"
            || (args.len()==5 && args[3]!="--config") {
            eprintln!("usage: projectforge_indexer [--storage-service --db ABSOLUTE_PATH [--config ABSOLUTE_PATH]]");
            std::process::exit(2);
        }
        let config=if args.len()==5 {Some(Path::new(&args[4]))} else {None};
        if let Err(error) = service::run(Path::new(&args[2]),config) {
            eprintln!("[projectforge-storage] {error}");
            std::process::exit(1);
        }
        return;
    }
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut languages: Vec<&str> = Lang::ALL.iter().map(|l| l.name()).collect();
    languages.push("binary");
    if write_line(&mut out, &json!({
        "type": "ready", "protocolVersion": PROTOCOL_VERSION, "languages": languages,
        "capabilities": ["outline", "findSymbols", "facts", "boundedTransport", "nativeL2"],
        "maxFrameBytes": transport::MAX_FRAME_BYTES,
        "requestQueueCapacity": transport::REQUEST_QUEUE_CAPACITY
    })).is_err() {
        return;
    }

    let mut state = State {
        parser: Parser::new(),
        cache: Cache::default(),
        slice_cache: field_slice::SliceDocCache::default(),
        unit_cache: code_unit::CodeUnitCache::default(),
    };

    // 独立线程读 stdin；缓存始终只由主线程持有，空闲补齐无需加锁。
    // stdin 关闭 → 读线程结束 → 发送端释放 → 主线程收到 Disconnected 退出，不遗留孤儿进程。
    // 在途请求计数：读线程发送前 +1，主线程取出后 -1；>0 时正在进行的补齐立即中止。
    // 用计数而非布尔：避免"清标志"与"新请求到达"之间的竞态。
    let (tx, rx) = mpsc::sync_channel::<String>(transport::REQUEST_QUEUE_CAPACITY);
    let queued = Arc::new(AtomicUsize::new(0));
    let reader_queued = Arc::clone(&queued);
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut input = stdin.lock();
        loop {
            let line = match transport::read_frame(&mut input, transport::MAX_FRAME_BYTES) {
                Ok(Some(line)) => line,
                Ok(None) => break,
                Err(error) => {
                    eprintln!("[projectforge_indexer] fatal transport error: {error}");
                    break;
                }
            };
            reader_queued.fetch_add(1, Ordering::SeqCst);
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let should_stop = {
        let q = Arc::clone(&queued);
        move || q.load(Ordering::SeqCst) > 0
    };

    loop {
        let line = if state.cache.pending_len() > 0 {
            // 有待补齐文件：请求优先；无请求则立即补下一批，不空等。
            match rx.try_recv() {
                Ok(line) => line,
                Err(TryRecvError::Empty) => {
                    // 该批已先移出队列，panic 不会造成死循环。
                    if catch_unwind(AssertUnwindSafe(|| state.cache.step_pending(PENDING_BATCH_BYTES, &should_stop))).is_err() {
                        eprintln!("[projectforge_indexer] panic while filling pending cache");
                    }
                    continue;
                }
                Err(TryRecvError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(line) => line,
                Err(_) => break,
            }
        };
        queued.fetch_sub(1, Ordering::SeqCst);
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                let resp = json!({ "id": null, "ok": false, "error": { "code": "INVALID_JSON", "message": e.to_string() } });
                if write_line(&mut out, &resp).is_err() {
                    break;
                }
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        if method == "shutdown" {
            let _ = write_line(&mut out, &json!({ "id": id, "ok": true, "result": { "bye": true } }));
            break;
        }
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        let outcome = catch_unwind(AssertUnwindSafe(|| handle_index_rpc(&mut state, &method, &params)));
        let resp = match outcome {
            Ok(Ok(result)) => json!({ "id": id, "ok": true, "result": result }),
            Ok(Err(f)) => json!({ "id": id, "ok": false, "error": { "code": f.code, "message": f.message } }),
            Err(_) => {
                // panic 后 parser 状态不可信，重建
                state.parser = Parser::new();
                eprintln!("[projectforge_indexer] panic while handling {method}");
                json!({ "id": id, "ok": false, "error": { "code": "PANIC", "message": "索引器内部错误（已恢复）" } })
            }
        };
        if write_line(&mut out, &resp).is_err() {
            break;
        }
    }
}
