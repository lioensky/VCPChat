//! Dedicated storage process mode of the existing executable.
//! No automatic DB path: deployment must explicitly hand over ownership before launching.
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::TryRecvError;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use tree_sitter::Parser;
use crate::persist_index::derive_index_db_path;
use crate::scan::Cache;
use crate::service_config::QueryBudget;
use crate::{storage::Store, transport};

pub fn run(path: &Path, config_path: Option<&Path>) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let stdin = io::stdin();
    let input = stdin.lock();
    let stdout = io::stdout();
    run_with_io(path, config_path, input, stdout)
}

pub(crate) fn run_with_io<R: io::BufRead, W: io::Write + Send>(
    path: &Path,
    config_path: Option<&Path>,
    mut input: R,
    writer_out: W,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Validate host configuration before opening/migrating the database.
    let config=config_path.map(crate::service_config::Config::load).transpose()?;
    let runtime=if config.is_some() {
        Some(tokio::runtime::Builder::new_current_thread().enable_all().build()?)
    } else {None};
    // Trusted host configuration also carries the bounded read budget; without a config
    // file the documented defaults apply, so the pool is always bounded.
    let budget = config.as_ref().map(|config| config.query_budget).unwrap_or_default();
    let mut store = Store::open_with_read_concurrency(path, budget.max_read_concurrency)?;
    let reads = ReadPool::new(store.database_path().to_path_buf(), budget);
    // Finish durable edits before advertising readiness. A prepared intent or plan that
    // conflicts during recovery keeps its before snapshot, is marked conflict, releases
    // its lock immediately and returns an error; marked conflicts cannot block restart.
    match &config {
        Some(config) => {
            let intents=store.prepared_intents()?;
            for intent in intents {
                crate::commit_coordinator::resume(&mut store,&intent,&config.allowed_roots)
                    .map_err(|error| format!(
                        "startup recovery failed for operation {}: {error}",intent.operation_id))?;
            }
            crate::file_commit::resume_all(&mut store, &config.allowed_roots)?;
        }

        None => {
            let pending_files: bool = store.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM file_commit_plans WHERE state='prepared')", [], |row| row.get(0))?;
            if !store.prepared_intents()?.is_empty() || pending_files {
                return Err("prepared edit intents require trusted service configuration for startup recovery".into());
            }
        }
    }
    let index_db_path = derive_index_db_path(store.database_path());
    let index_cache = match Cache::with_persist_path(&index_db_path) {
        Ok(cache) => cache,
        Err(err) => {
            eprintln!("[projectforge-storage] persist index open failed ({}): {err}; falling back to memory cache", index_db_path.display());
            Cache::default()
        }
    };
    let output = Mutex::new(writer_out);
    send_frame(&output, &json!({
        "type":"ready","service":"projectforge-storage","protocolVersion":1,
        "maxFrameBytes":transport::MAX_FRAME_BYTES,
        "capabilities":if config.is_some() {
            vec!["businessQueries","atomicHistory","operationStatus","nativeEditV1",
                "boundedConcurrentQueries","unifiedIndex","nativeL2","externalLedgerPool"]
        } else {vec!["businessQueries","atomicHistory","operationStatus","boundedConcurrentQueries","unifiedIndex","nativeL2","externalLedgerPool"]},
        "budgets":reads.budget_json(),
        "filesystemCommit":config.is_some()
    }))?;
    let (writer_tx, writer_rx) = std::sync::mpsc::sync_channel::<(Value, String, Value)>(budget.max_query_queue);
    let (read_tx, read_rx) = std::sync::mpsc::sync_channel::<(Value, String, Value)>(budget.max_query_queue);
    let (index_tx, index_rx) = std::sync::mpsc::sync_channel::<(Value, String, Value)>(budget.max_query_queue);
    let index_queued = Arc::new(AtomicUsize::new(0));
    let pending_invalidations: Arc<Mutex<Vec<PathBuf>>> = Arc::new(Mutex::new(Vec::new()));
    let read_rx = Mutex::new(read_rx);
    let rx_ref = &read_rx;
    let output_ref = &output;
    let reads_ref = &reads;
    let writer_invalidations = Arc::clone(&pending_invalidations);
    let index_invalidations = Arc::clone(&pending_invalidations);
    let index_worker_queued = Arc::clone(&index_queued);
    std::thread::scope(|scope| -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let writer = scope.spawn(move || -> io::Result<()> {
            while let Ok((id, method, params)) = writer_rx.recv() {
                if method == "internal.cacheDiffSymbols" {
                    if let Some(arr) = params.get("entries").and_then(Value::as_array) {
                        let pairs: Vec<(String, String)> = arr
                            .iter()
                            .filter_map(|item| {
                                let k = item.get(0)?.as_str()?.to_string();
                                let v = item.get(1)?.as_str()?.to_string();
                                Some((k, v))
                            })
                            .collect();
                        let _ = store.persist_diff_symbol_cache(&pairs);
                    }
                    continue;
                }
                let result = match method.as_str() {
                    "store.createProject" => store.mutate_authorized(&method, &params,
                        config.as_ref().map(|config| config.allowed_roots.as_slice())),
                    "store.registerWorkTopic" | "store.recordBatch" | "store.updateProject"
                        | "store.addTodos" | "store.updateTodo" | "store.removeTodo"
                        | "store.softDeleteProjects" | "store.restoreProjects" | "store.purgeProjects"
                        | "store.setOverlay" | "store.deleteOverlay"
                        => store.mutate(&method, &params),
                    "edit.execute" | "edit.resolve" | "file.execute" => match (&config, &runtime) {
                        (Some(config), Some(runtime)) => if method == "file.execute" {
                            runtime.block_on(crate::file_service::execute(
                                &mut store, &params, &config.allowed_roots, &config.validator))
                        } else if method == "edit.resolve" {
                            runtime.block_on(crate::edit_tickets::resolve(
                                &mut store, &params, &config.allowed_roots, &config.validator))
                        } else {
                            runtime.block_on(crate::edit_service::execute(
                                &mut store, &params, &config.allowed_roots, &config.validator))
                        },
                        _ => Err("native editing requires explicit trusted service configuration".into()),
                    },
                    _ => store.query(&method, &params),
                };
                if let Ok(ref val) = result {
                    if is_mutation(&method) {
                        reads_ref.stats.completed_mutations.fetch_add(1, Ordering::SeqCst);
                        if matches!(method.as_str(), "edit.execute" | "edit.resolve" | "file.execute") {
                            let written = collect_written_paths(&store, &params, val);
                            if !written.is_empty() {
                                let mut guard = writer_invalidations.lock().unwrap_or_else(|e| e.into_inner());
                                guard.extend(written);
                            }
                            let _ = store.maybe_wal_checkpoint();
                        }
                    }
                }
                let response = match result {
                    Ok(result) => json!({"id":id,"ok":true,"result":result}),
                    Err(error) => json!({"id":id,"ok":false,"error":{"code":"STORE_ERROR","message":error.to_string()}}),
                };
                send_frame(output_ref, &response)?;
            }
            Ok(())
        });

        let index_worker = scope.spawn(move || -> io::Result<()> {
            let mut state = crate::State { parser: Parser::new(), cache: index_cache };
            let should_stop = {
                let q = Arc::clone(&index_worker_queued);
                move || q.load(Ordering::SeqCst) > 0
            };
            loop {
                let task = if state.cache.pending_len() > 0 {
                    match index_rx.try_recv() {
                        Ok(task) => task,
                        Err(TryRecvError::Empty) => {
                            drain_invalidations(&index_invalidations, &mut state.cache);
                            if catch_unwind(AssertUnwindSafe(|| {
                                state.cache.step_pending(crate::PENDING_BATCH_BYTES, &should_stop)
                            }))
                            .is_err()
                            {
                                eprintln!("[projectforge-storage] panic while filling pending index cache");
                            }
                            continue;
                        }
                        Err(TryRecvError::Disconnected) => break,
                    }
                } else {
                    match index_rx.recv() {
                        Ok(task) => task,
                        Err(_) => break,
                    }
                };
                index_worker_queued.fetch_sub(1, Ordering::SeqCst);
                let (id, method, params) = task;
                drain_invalidations(&index_invalidations, &mut state.cache);
                let outcome = catch_unwind(AssertUnwindSafe(|| {
                    crate::handle_index_rpc(&mut state, &method, &params)
                }));
                let response = match outcome {
                    Ok(Ok(result)) => json!({"id": id, "ok": true, "result": result}),
                    Ok(Err(f)) => json!({"id": id, "ok": false, "error": {"code": f.code, "message": f.message}}),
                    Err(_) => {
                        state.parser = Parser::new();
                        eprintln!("[projectforge-storage] panic while handling {method}");
                        json!({"id": id, "ok": false, "error": {"code": "PANIC", "message": "索引器内部错误（已恢复）"}})
                    }
                };
                send_frame(output_ref, &response)?;
            }
            Ok(())
        });

        let mut readers = Vec::with_capacity(budget.max_read_concurrency);
        for _ in 0..budget.max_read_concurrency {
            let reader_cache_tx = writer_tx.clone();
            readers.push(scope.spawn(move || -> io::Result<()> {
                loop {
                    let task = {
                        let guard = rx_ref.lock().unwrap_or_else(|e| e.into_inner());
                        guard.recv()
                    };
                    let Ok((id, method, params)) = task else { break; };
                    let response = match reads_ref.query_with_cache_sink(&method, &params, Some(&reader_cache_tx)) {
                        Ok(result) => json!({"id":id,"ok":true,"result":result}),
                        Err(error) => json!({"id":id,"ok":false,"error":{"code":"STORE_ERROR","message":error.to_string()}}),
                    };
                    send_frame(output_ref, &response)?;
                }
                Ok(())
            }));
        }

        let mut shutdown_id: Option<Value> = None;
        while let Some(line) = transport::read_frame(&mut input, transport::MAX_FRAME_BYTES)? {
            if line.trim().is_empty() { continue; }
            let request: Value = match serde_json::from_str(&line) {
                Ok(value) => value,
                Err(error) => {
                    send_frame(&output, &json!({
                        "id":null,"ok":false,"error":{"code":"INVALID_JSON","message":error.to_string()}
                    }))?;
                    continue;
                }
            };
            let id = match request.get("id") {
                Some(Value::Number(n)) if n.as_u64().is_some() => Value::Number(n.clone()),
                Some(Value::String(s)) if !s.is_empty() && s.len() <= 128 => Value::String(s.clone()),
                _ => {
                    send_frame(&output, &json!({
                        "id":null,"ok":false,"error":{"code":"INVALID_ID","message":"id must be a nonnegative integer or bounded string"}
                    }))?;
                    continue;
                }
            };
            let method = request.get("method").and_then(Value::as_str).unwrap_or("");
            if method == "shutdown" {
                shutdown_id = Some(id);
                break;
            }
            if method == "ping" {
                send_frame(&output, &json!({"id":id,"ok":true,"result":{"pong":true}}))?;
                continue;
            }
            if method == "service.budget" {
                send_frame(&output, &json!({"id":id,"ok":true,"result":reads.report()}))?;
                continue;
            }
            let params = request.get("params").cloned().unwrap_or(Value::Null);
            // `index.*` 路由到独立索引线程，绝不阻塞 SQLite writer 与 ReadPool；纯 store 读走 ReadPool，写操作走单 writer。
            if method.starts_with("index.") {
                index_queued.fetch_add(1, Ordering::SeqCst);
                if let Err(std::sync::mpsc::TrySendError::Full((id, _, _))) = index_tx.try_send((id, method.to_string(), params)) {
                    index_queued.fetch_sub(1, Ordering::SeqCst);
                    send_frame(&output, &json!({
                        "id":id,"ok":false,"error":{"code":"INDEX_QUEUE_FULL","message":format!(
                            "index query queue full: queue budget {}", budget.max_query_queue)}
                    }))?;
                }
            } else if (method.starts_with("store.") && method != "store.info" && !is_mutation(method))
                || matches!(method, "external.inspect" | "external.query" | "external.evict")
            {
                if let Err(std::sync::mpsc::TrySendError::Full((id, _, _))) = read_tx.try_send((id, method.to_string(), params)) {
                    send_frame(&output, &json!({
                        "id":id,"ok":false,"error":{"code":"STORE_ERROR","message":format!(
                            "read query queue full: queue budget {}", budget.max_query_queue)}
                    }))?;
                }
            } else if let Err(std::sync::mpsc::TrySendError::Full((id, _, _))) = writer_tx.try_send((id, method.to_string(), params)) {
                send_frame(&output, &json!({
                    "id":id,"ok":false,"error":{"code":"STORE_ERROR","message":format!(
                        "mutation queue full: queue budget {}", budget.max_query_queue)}
                }))?;
            }
        }

        drop(read_tx);
        for reader in readers {
            reader.join().map_err(|_| io::Error::other("read worker panicked"))??;
        }
        drop(writer_tx);
        drop(index_tx);
        writer.join().map_err(|_| io::Error::other("writer worker panicked"))??;
        index_worker.join().map_err(|_| io::Error::other("index worker panicked"))??;
        if let Some(id) = shutdown_id {
            send_frame(&output, &json!({"id":id,"ok":true,"result":{"bye":true}}))?;
        }
        Ok(())
    })
}

fn send_frame<W: io::Write>(output: &Mutex<W>, value: &Value) -> io::Result<()> {
    let mut guard = output.lock().unwrap_or_else(|e| e.into_inner());
    transport::write_frame(&mut *guard, value)
}

fn drain_invalidations(queue: &Mutex<Vec<PathBuf>>, cache: &mut Cache) {
    let paths = {
        let mut guard = queue.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_empty() {
            return;
        }
        std::mem::take(&mut *guard)
    };
    cache.invalidate_paths(&paths);
}

fn collect_written_paths(store: &Store, params: &Value, result: &Value) -> Vec<PathBuf> {
    if result.get("dryRun").and_then(Value::as_bool) == Some(true) {
        return Vec::new();
    }
    if matches!(
        result.get("state").and_then(Value::as_str),
        Some("planningRejected" | "syntaxRejected")
    ) {
        return Vec::new();
    }
    if result.get("status").and_then(Value::as_str) == Some("unchanged") {
        return Vec::new();
    }
    let project_id = result
        .get("projectId")
        .and_then(Value::as_str)
        .or_else(|| params.get("projectId").and_then(Value::as_str));
    let Some(project_id) = project_id else {
        return Vec::new();
    };
    let root: Option<String> = store
        .db
        .query_row("SELECT root FROM projects WHERE id = ?1", [project_id], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    let Some(root_str) = root else {
        return Vec::new();
    };
    let root_path = PathBuf::from(root_str);

    let mut rels: Vec<String> = Vec::new();
    if let Some(fp) = result.get("filePath").and_then(Value::as_str) {
        rels.push(fp.to_string());
    }
    if let Some(files) = result.get("files").and_then(Value::as_array) {
        for f in files {
            if let Some(fp) = f.get("filePath").and_then(Value::as_str) {
                rels.push(fp.to_string());
            }
        }
    }
    if rels.is_empty() {
        for key in ["filePath", "path", "from", "to"] {
            if let Some(fp) = params.get(key).and_then(Value::as_str) {
                rels.push(fp.to_string());
            }
        }
        if let Some(arr) = params.get("paths").and_then(Value::as_array) {
            for p in arr {
                if let Some(fp) = p.as_str() {
                    rels.push(fp.to_string());
                }
            }
        }
    }
    rels.sort();
    rels.dedup();
    rels.into_iter()
        .map(|rel| {
            let mut full = root_path.clone();
            for seg in rel.replace('\\', "/").split('/') {
                if !seg.is_empty() {
                    full.push(seg);
                }
            }
            full
        })
        .collect()
}

/// Methods that must run on the single writer store; everything else that starts with
/// `store.` is a pure read and may use the bounded read-only pool.
fn is_mutation(method: &str) -> bool {
    matches!(method,
        "store.createProject" | "store.registerWorkTopic" | "store.recordBatch" | "store.updateProject"
        | "store.addTodos" | "store.updateTodo" | "store.removeTodo"
        | "store.softDeleteProjects" | "store.restoreProjects" | "store.purgeProjects"
        | "store.setOverlay" | "store.deleteOverlay"
        | "edit.execute" | "edit.resolve" | "file.execute")
}

/// Bounded pool of read-only SQLite connections over the same WAL database. Reads never
/// borrow the writer connection, at most `max_read_concurrency` reads run at once, and at
/// most `max_query_queue` callers may wait for a slot before the request is rejected
/// instead of growing an unbounded backlog.
struct ReadPool {
    path: PathBuf,
    budget: QueryBudget,
    idle: Mutex<Vec<Connection>>,
    external: crate::external_pool::ExternalLedgerPool,
    waiters: Mutex<usize>,
    wake: Condvar,
    stats: Stats,
}

struct Stats {
    active_read_queries: AtomicUsize,
    completed_read_queries: AtomicU64,
    completed_mutations: AtomicU64,
}

const READ_QUEUE_WAIT: Duration = Duration::from_secs(30);

impl ReadPool {
    fn new(path: PathBuf, budget: QueryBudget) -> Self {
        let external = crate::external_pool::ExternalLedgerPool::new(path.clone());
        Self {
            path, budget,
            idle: Mutex::new(Vec::new()),
            external,
            waiters: Mutex::new(0),
            wake: Condvar::new(),
            stats: Stats {
                active_read_queries: AtomicUsize::new(0),
                completed_read_queries: AtomicU64::new(0),
                completed_mutations: AtomicU64::new(0),
            },
        }
    }

    /// Run one pure read on a pooled read-only connection (primary or external ledger).
    #[allow(dead_code)]
    fn query(&self, method: &str, params: &Value) -> crate::storage::Result<Value> {
        self.query_with_cache_sink(method, params, None)
    }

    fn query_with_cache_sink(
        &self,
        method: &str,
        params: &Value,
        cache_sink: Option<&std::sync::mpsc::SyncSender<(Value, String, Value)>>,
    ) -> crate::storage::Result<Value> {
        let _slot = self.enter()?;
        self.external.sweep_expired();
        let outcome = match method {
            "external.inspect" => {
                let db_path = params.get("dbPath").and_then(Value::as_str)
                    .ok_or("missing nonempty string: dbPath")?;
                self.external.inspect(db_path)
            }
            "external.query" => {
                let db_path = params.get("dbPath").and_then(Value::as_str)
                    .ok_or("missing nonempty string: dbPath")?;
                let query_method = params.get("queryMethod").and_then(Value::as_str)
                    .ok_or("missing nonempty string: queryMethod")?;
                let empty = json!({});
                let query_params = params.get("queryParams").unwrap_or(&empty);
                self.external.query(db_path, query_method, query_params)
            }
            "external.evict" => {
                let db_path = params.get("dbPath").and_then(Value::as_str);
                self.external.evict(db_path)
            }
            "store.nodeDiffSymbols" => {
                let idle = self.idle.lock().unwrap_or_else(|error| error.into_inner()).pop();
                let primary_conn = match idle {
                    Some(connection) => connection,
                    None => Store::open_read_only(&self.path)?,
                };
                let ext_db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let res = if let Some(ext_path) = ext_db {
                    self.external.with_connection(ext_path, |ext_conn| {
                        crate::diff_symbols::query_node_diff_symbols(ext_conn, &primary_conn, params)
                    })
                } else {
                    crate::diff_symbols::query_node_diff_symbols(&primary_conn, &primary_conn, params)
                };
                if res.is_ok() {
                    self.idle.lock().unwrap_or_else(|error| error.into_inner()).push(primary_conn);
                }
                match res {
                    Ok((val, new_cache_rows)) => {
                        if !new_cache_rows.is_empty() {
                            if let Some(tx) = cache_sink {
                                let _ = tx.try_send((
                                    Value::Null,
                                    "internal.cacheDiffSymbols".to_string(),
                                    json!({ "entries": new_cache_rows }),
                                ));
                            }
                        }
                        Ok(val)
                    }
                    Err(e) => Err(e),
                }
            }
            _ => {
                let idle = self.idle.lock().unwrap_or_else(|error| error.into_inner()).pop();
                let connection = match idle {
                    Some(connection) => connection,
                    None => Store::open_read_only(&self.path)?,
                };
                let res = Store::query_with_connection(&connection, method, params);
                // A connection that failed is dropped instead of recycled.
                if res.is_ok() {
                    self.idle.lock().unwrap_or_else(|error| error.into_inner()).push(connection);
                }
                res
            }
        };
        self.stats.completed_read_queries.fetch_add(1, Ordering::SeqCst);
        outcome
    }

    /// Reserve one bounded read slot, queueing at most `max_query_queue` callers.
    fn enter(&self) -> crate::storage::Result<ReadSlot<'_>> {
        let mut waiters = self.waiters.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            let active = self.stats.active_read_queries.load(Ordering::SeqCst);
            if active < self.budget.max_read_concurrency {
                self.stats.active_read_queries.fetch_add(1, Ordering::SeqCst);
                return Ok(ReadSlot(self));
            }
            if *waiters >= self.budget.max_query_queue {
                return Err(format!("read query queue full: {active} active reads, {} waiting, queue budget {}",
                    *waiters, self.budget.max_query_queue).into());
            }
            *waiters += 1;
            let (mut released, timeout) = self.wake.wait_timeout(waiters, READ_QUEUE_WAIT)
                .unwrap_or_else(|error| error.into_inner());
            *released -= 1;
            waiters = released;
            if timeout.timed_out() { return Err("read query queue wait timed out".into()); }
        }
    }

    fn budget_json(&self) -> Value {
        json!({"maxReadConcurrency":self.budget.max_read_concurrency,
            "maxQueryQueue":self.budget.max_query_queue})
    }

    /// `service.budget`: configured budgets plus the live counters.
    fn report(&self) -> Value {
        let mut report = self.budget_json();
        report["singleWriter"] = json!(true);
        report["readOnlyQueryPool"] = json!(true);
        report["activeReadQueries"] = json!(self.stats.active_read_queries.load(Ordering::SeqCst));
        report["completedReadQueries"] = json!(self.stats.completed_read_queries.load(Ordering::SeqCst));
        report["completedMutations"] = json!(self.stats.completed_mutations.load(Ordering::SeqCst));
        report
    }
}

/// One reserved read slot: released on drop, so a failing read cannot leak the budget.
struct ReadSlot<'a>(&'a ReadPool);
impl Drop for ReadSlot<'_> {
    fn drop(&mut self) {
        self.0.stats.active_read_queries.fetch_sub(1, Ordering::SeqCst);
        self.0.wake.notify_one();
    }
}

#[cfg(test)]
mod unified_index_tests {
    use super::*;
    use std::fs;
    use std::io::Cursor;

    fn send_batch(db: &Path, config: Option<&Path>, requests: &[Value]) -> Vec<Value> {
        let mut payload = String::new();
        for req in requests {
            payload.push_str(&serde_json::to_string(req).unwrap());
            payload.push('\n');
        }
        let mut out = Vec::new();
        run_with_io(db, config, Cursor::new(payload.into_bytes()), &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        text.lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn unified_index_rpc_methods_and_capabilities() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("pf.db");
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        fs::write(
            repo.join("mod.js"),
            "const helper = require('./h');\nfunction unifiedTarget() { return helper(); }\nmodule.exports = { unifiedTarget };\n",
        )
        .unwrap();

        let responses = send_batch(
            &db,
            None,
            &[
                json!({"id": 1, "method": "index.ping", "params": {}}),
                json!({"id": 2, "method": "index.outline", "params": {"path": "a.js", "text": "function demo() { return 1; }\n"}}),
                json!({"id": 3, "method": "index.findSymbols", "params": {"root": repo.to_str().unwrap(), "name": "unifiedTarget"}}),
                json!({"id": 4, "method": "index.facts", "params": {"root": repo.to_str().unwrap()}}),
                json!({"id": 5, "method": "index.stats", "params": {}}),
                json!({"id": 6, "method": "index.clearCache", "params": {}}),
                json!({"id": 7, "method": "shutdown", "params": {}}),
            ],
        );

        let ready = &responses[0];
        assert_eq!(ready["type"], "ready");
        let caps = ready["capabilities"].as_array().unwrap();
        assert!(caps.iter().any(|c| c == "unifiedIndex"), "ready 必须声明 unifiedIndex 能力");

        let by_id = |id: u64| responses.iter().find(|r| r["id"] == json!(id)).unwrap();
        assert_eq!(by_id(1)["ok"], true);
        assert_eq!(by_id(1)["result"]["pong"], true);
        assert!(by_id(1)["result"].get("watchedRoots").is_some());
        assert!(by_id(1)["result"].get("persisted").is_some());

        assert_eq!(by_id(2)["ok"], true);
        assert_eq!(by_id(2)["result"]["symbols"][0]["name"], "demo");

        assert_eq!(by_id(3)["ok"], true);
        assert_eq!(by_id(3)["result"]["total"], 1);
        assert_eq!(by_id(3)["result"]["hits"][0]["name"], "unifiedTarget");

        assert_eq!(by_id(4)["ok"], true);
        assert_eq!(by_id(4)["result"]["files"].as_array().unwrap().len(), 1);

        assert_eq!(by_id(5)["ok"], true);
        assert!(by_id(5)["result"]["cached"].as_u64().unwrap() >= 1);
        assert!(by_id(5)["result"]["persisted"].as_u64().unwrap() >= 1);

        assert_eq!(by_id(6)["ok"], true);
        assert_eq!(by_id(6)["result"]["cleared"], true);
        assert_eq!(by_id(7)["result"]["bye"], true);

        assert!(dir.path().join("pf.index.db").exists(), "应自动派生并创建 <db_stem>.index.db");
    }

    struct ChannelReader {
        rx: std::sync::mpsc::Receiver<String>,
        buf: Vec<u8>,
        pos: usize,
    }

    impl io::Read for ChannelReader {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.buf.len() {
                match self.rx.recv() {
                    Ok(line) => {
                        self.buf = line.into_bytes();
                        self.pos = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let n = (self.buf.len() - self.pos).min(out.len());
            out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    impl io::BufRead for ChannelReader {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            if self.pos >= self.buf.len() {
                match self.rx.recv() {
                    Ok(line) => {
                        self.buf = line.into_bytes();
                        self.pos = 0;
                    }
                    Err(_) => return Ok(&[]),
                }
            }
            Ok(&self.buf[self.pos..])
        }

        fn consume(&mut self, amt: usize) {
            self.pos = (self.pos + amt).min(self.buf.len());
        }
    }

    struct ChannelWriter {
        tx: std::sync::mpsc::Sender<String>,
        pending: Vec<u8>,
    }

    impl io::Write for ChannelWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.pending.extend_from_slice(buf);
            while let Some(idx) = self.pending.iter().position(|&b| b == b'\n') {
                let line = self.pending.drain(..=idx).collect::<Vec<u8>>();
                let _ = self.tx.send(String::from_utf8_lossy(&line).into_owned());
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn edit_execute_invalidates_unified_index_cache_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("pf.db");
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let file = repo.join("entry.rs");
        fs::write(&file, "fn old_entry() -> i32 { 1 }\n").unwrap();

        let dummy_worker = dir.path().join("noop-validator.cjs");
        fs::write(&dummy_worker, "// noop for .rs tree-sitter native review\n").unwrap();
        let exe_path = std::env::current_exe().unwrap();
        let cfg_path = dir.path().join("service-config.json");
        fs::write(
            &cfg_path,
            serde_json::to_string(&json!({
                "version": 1,
                "allowedRoots": [repo.to_str().unwrap()],
                "nodeExecutable": exe_path.to_str().unwrap(),
                "validationWorker": dummy_worker.to_str().unwrap(),
                "validationCwd": dir.path().to_str().unwrap(),
                "validationTimeoutMs": 5000
            }))
            .unwrap(),
        )
        .unwrap();

        let (req_tx, req_rx) = std::sync::mpsc::channel::<String>();
        let (resp_tx, resp_rx) = std::sync::mpsc::channel::<String>();
        let db_clone = db.clone();
        let cfg_clone = cfg_path.clone();
        let handle = std::thread::spawn(move || {
            let reader = ChannelReader { rx: req_rx, buf: Vec::new(), pos: 0 };
            let writer = ChannelWriter { tx: resp_tx, pending: Vec::new() };
            run_with_io(&db_clone, Some(&cfg_clone), reader, writer).unwrap();
        });

        let ready: Value = serde_json::from_str(&resp_rx.recv().unwrap()).unwrap();
        assert_eq!(ready["type"], "ready");

        let call = |req: Value| -> Value {
            req_tx.send(format!("{}\n", serde_json::to_string(&req).unwrap())).unwrap();
            serde_json::from_str(&resp_rx.recv().unwrap()).unwrap()
        };

        let r1 = call(json!({
            "id": 1,
            "method": "store.createProject",
            "params": {
                "operationId": "op-create",
                "projectId": "p1",
                "name": "test",
                "root": repo.to_str().unwrap()
            }
        }));
        assert_eq!(r1["ok"], true);

        let r2 = call(json!({
            "id": 2,
            "method": "index.findSymbols",
            "params": {"root": repo.to_str().unwrap(), "name": "old_entry"}
        }));
        assert_eq!(r2["result"]["total"], 1);

        let r3 = call(json!({
            "id": 3,
            "method": "edit.execute",
            "params": {
                "operationId": "op-edit",
                "projectId": "p1",
                "filePath": "entry.rs",
                "reason": "rename symbol",
                "steps": [{"step": 1, "op": "target", "target": "old_entry", "replace": "new_entry"}]
            }
        }));
        assert_eq!(r3["ok"], true);
        assert_eq!(r3["result"]["status"], "ok");

        let r4 = call(json!({
            "id": 4,
            "method": "index.findSymbols",
            "params": {"root": repo.to_str().unwrap(), "name": "new_entry"}
        }));
        assert_eq!(r4["result"]["total"], 1, "edit.execute 写盘后索引应立即看到新符号");

        let r5 = call(json!({
            "id": 5,
            "method": "index.findSymbols",
            "params": {"root": repo.to_str().unwrap(), "name": "old_entry"}
        }));
        assert_eq!(r5["result"]["total"], 0, "edit.execute 写盘后旧符号应立即失效");

        let r6 = call(json!({"id": 6, "method": "shutdown", "params": {}}));
        assert_eq!(r6["result"]["bye"], true);
        drop(req_tx);
        handle.join().unwrap();
    }

    #[test]
    fn native_l2_index_rpcs_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("forge.db");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(repo.join("tests")).unwrap();
        std::fs::write(
            repo.join("src/core.js"),
            "function keepHelper(x) { return x + 1; }\nmodule.exports = { keepHelper };\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("src/app.js"),
            "const { removedHelper, keepHelper } = require('./core');\nfunction runApp() { return keepHelper(1) + removedHelper(2); }\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("tests/app.test.js"),
            "const { runApp } = require('../src/app');\nrunApp();\n",
        )
        .unwrap();

        let root_str = repo.to_str().unwrap();
        let responses = send_batch(
            &db,
            None,
            &[
                json!({"id": 1, "method": "index.listFiles", "params": {"root": root_str}}),
                json!({"id": 2, "method": "index.searchText", "params": {"root": root_str, "query": "keepHelper", "contextLines": 0}}),
                json!({"id": 3, "method": "index.searchText", "params": {"root": root_str, "query": r"keepHelper\(\d+\)", "isRegex": true}}),
                json!({"id": 4, "method": "index.references", "params": {"root": root_str, "name": "keepHelper"}}),
                json!({
                    "id": 5,
                    "method": "index.writeImpact",
                    "params": {
                        "root": root_str,
                        "changedPaths": ["src/core.js"],
                        "beforeExports": { "src/core.js": ["removedHelper", "keepHelper"] }
                    }
                }),
                json!({"id": 6, "method": "shutdown", "params": {}}),
            ],
        );

        let ready = &responses[0];
        let caps = ready["capabilities"].as_array().unwrap();
        assert!(caps.iter().any(|c| c == "nativeL2"), "ready 必须声明 nativeL2 能力");

        let by_id = |id: u64| responses.iter().find(|r| r["id"] == json!(id)).unwrap();
        assert_eq!(by_id(1)["ok"], true);
        assert_eq!(by_id(1)["result"]["totalFiles"], 3);

        assert_eq!(by_id(2)["ok"], true);
        assert_eq!(by_id(2)["result"]["fallbackRegex"], false);
        assert!(by_id(2)["result"]["hits"].as_array().unwrap().len() >= 3);

        assert_eq!(by_id(3)["ok"], true);
        assert_eq!(by_id(3)["result"]["fallbackRegex"], true);
        assert!(!by_id(3)["result"]["candidateFiles"].as_array().unwrap().is_empty());

        assert_eq!(by_id(4)["ok"], true);
        assert_eq!(by_id(4)["result"]["declarations"].as_array().unwrap().len(), 1);
        assert_eq!(by_id(4)["result"]["counts"]["import-bound"], 2);

        assert_eq!(by_id(5)["ok"], true);
        let broken = by_id(5)["result"]["brokenExports"].as_array().unwrap();
        assert_eq!(broken.len(), 1);
        assert_eq!(broken[0]["symbol"], "removedHelper");
        let tests = by_id(5)["result"]["affectedTests"].as_array().unwrap();
        assert_eq!(tests, &vec![json!("tests/app.test.js")]);
    }
}