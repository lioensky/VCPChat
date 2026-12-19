//! ProjectForge storage kernel. No raw SQL RPC, no filesystem-edit claims.
//! Only an explicitly handed-over DB may be opened; the Rust lock does NOT fence legacy JS.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use fs2::FileExt;
use rusqlite::{params, params_from_iter, types::{Value as SqlValue, ValueRef}, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub(crate) type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const MAX_BLOB_BYTES: usize = 32 * 1024 * 1024;
const MAX_BATCH_NODES: usize = 200;
const SCHEMA: &str = include_str!("storage_schema.sql");
/// Upper bound of the read-only connection budget, mirroring the host configuration range.
const MAX_READ_CONCURRENCY: usize = 16;
/// Default read-only budget of a storage process without explicit configuration.
pub(crate) const DEFAULT_MAX_READ_CONCURRENCY: usize = 4;
/// Periodic lightweight WAL checkpoint thresholds (never blocks concurrent readers).
const WAL_CHECKPOINT_WRITE_INTERVAL: u64 = 32;
const WAL_CHECKPOINT_TIME_INTERVAL: Duration = Duration::from_secs(60);

pub struct Store {
    pub(crate) db: Connection,
    /// Canonical database path, shared with every pooled read-only connection.
    path: PathBuf,
    /// Read concurrency granted to the query pool; the pool enforces it per query.
    max_read_concurrency: usize,
    writes_since_checkpoint: u64,
    last_checkpoint: Instant,
    _ownership: File,
}

fn hash(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }

fn required<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
        .ok_or_else(|| format!("missing nonempty string: {key}").into())
}
fn nullable(p: &Value, key: &str) -> Result<Option<String>> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(format!("invalid string/null: {key}").into()),
    }
}
fn limit(p: &Value, fallback: u64, max: u64) -> Result<i64> {
    let n = match p.get("limit") {
        None => fallback,
        Some(v) => v.as_u64().ok_or("limit must be a positive integer")?,
    };
    if n == 0 || n > max { return Err(format!("limit must be 1..={max}").into()); }
    Ok(n as i64)
}
fn offset(p: &Value) -> Result<i64> {
    let n = match p.get("offset") {
        None => 0,
        Some(v) => v.as_u64().ok_or("offset must be a non-negative integer")?,
    };
    if n > 1_000_000 { return Err("offset too large".into()); }
    Ok(n as i64)
}
fn rows_values(db: &Connection, sql: &str, args: &[SqlValue]) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().iter().map(|s| (*s).into()).collect();
    let mapped = statement.query_map(params_from_iter(args.iter()), |row| {
        let mut object = Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(s) => Value::String(String::from_utf8_lossy(s).into_owned()),
                // BLOBs never belong in metadata responses.
                ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidColumnType(i, name.clone(), rusqlite::types::Type::Blob)),
            };
            object.insert(name.clone(), value);
        }
        Ok(Value::Object(object))
    })?;
    Ok(mapped.collect::<std::result::Result<Vec<_>, _>>()?)
}
fn rows(db: &Connection, sql: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().iter().map(|s| (*s).into()).collect();
    let mapped = statement.query_map(args, |row| {
        let mut object = Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(s) => Value::String(String::from_utf8_lossy(s).into_owned()),
                // BLOBs never belong in metadata responses.
                ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidColumnType(i, name.clone(), rusqlite::types::Type::Blob)),
            };
            object.insert(name.clone(), value);
        }
        Ok(Value::Object(object))
    })?;
    Ok(mapped.collect::<std::result::Result<Vec<_>, _>>()?)
}
fn first(db: &Connection, sql: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Value> {
    Ok(rows(db, sql, args)?.into_iter().next().unwrap_or(Value::Null))
}

impl Store {
    /// Single writer connection: the only handle allowed to mutate the database.
    #[cfg(test)]
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with_read_concurrency(path, DEFAULT_MAX_READ_CONCURRENCY)
    }

    pub fn open_with_read_concurrency(path: &Path, max_read_concurrency: usize) -> Result<Self> {
        if !(1..=MAX_READ_CONCURRENCY).contains(&max_read_concurrency) {
            return Err("read concurrency budget must be between 1 and 16".into());
        }
        if !path.is_absolute() { return Err("database path must be absolute".into()); }
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        // Canonical parent avoids relative aliases; inode aliases/symlinks remain a deployment concern.
        let path = path.parent().ok_or("missing database parent")?.canonicalize()?
            .join(path.file_name().ok_or("missing database name")?);
        let ownership = OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(path.with_extension("service.lock"))?;
        let mut lock_err = None;
        for attempt in 0..4 {
            match ownership.try_lock_exclusive() {
                Ok(()) => { lock_err = None; break; }
                Err(e) => {
                    lock_err = Some(e);
                    if attempt < 3 { std::thread::sleep(Duration::from_millis(35)); }
                }
            }
        }
        if let Some(e) = lock_err {
            return Err(format!("database service already owned: {e}").into());
        }
        let mut db = Connection::open(&path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        let has_meta: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta')", [], |r| r.get(0))?;
        if has_meta {
            let version: Option<String> = db.query_row("SELECT value FROM meta WHERE key='schema_version'", [], |r| r.get(0)).optional()?;
            if let Some(version) = version {
                if !matches!(version.as_str(), "1" | "2") { return Err(format!("unsupported schema version: {version}").into()); }
            }
            let version: Option<String> = db.query_row("SELECT value FROM meta WHERE key='service_schema_version'", [], |r| r.get(0)).optional()?;
            if version.as_deref().is_some_and(|v| !matches!(v, "1" | "2" | "3" | "4" | "5")) {
                return Err("unsupported service schema version".into());
            }
        }
        db.pragma_update(None, "foreign_keys", "ON")?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        // Service operations must survive a power loss as far as SQLite/filesystem permits.
        db.pragma_update(None, "synchronous", "FULL")?;
        let tx = db.transaction()?;
        tx.execute_batch(SCHEMA)?;
        tx.execute_batch("DROP INDEX IF EXISTS idx_commit_resource_active;
            DROP INDEX IF EXISTS idx_file_commit_change_resource_active;
            DROP TRIGGER IF EXISTS file_commit_change_guard_single;
            DROP TRIGGER IF EXISTS file_commit_intent_guard_multi;")?;
        for (table, column, definition) in [
            ("projects", "subpath", "TEXT NOT NULL DEFAULT ''"),
            ("projects", "created_by", "TEXT"), ("projects", "deleted_by", "TEXT"),
            ("projects", "report_by", "TEXT"), ("todos", "updated_by", "TEXT"),
            ("batches", "reason", "TEXT"), ("batches", "maid", "TEXT"), ("nodes", "reason", "TEXT"),
        ] {
            let columns = rows(&tx, &format!("PRAGMA table_info({table})"), &[])?;
            if !columns.iter().any(|c| c["name"].as_str() == Some(column)) {
                tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"))?;
            }
        }
        tx.execute_batch("CREATE INDEX IF NOT EXISTS idx_batches_maid ON batches(maid);
            CREATE INDEX IF NOT EXISTS idx_nodes_after_hash ON nodes(after_hash);
            CREATE INDEX IF NOT EXISTS idx_nodes_before_hash ON nodes(before_hash);
            CREATE TABLE IF NOT EXISTS service_operations (
                id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS federation_overlays (
                scope TEXT NOT NULL,
                item_key TEXT NOT NULL,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (scope, item_key)
            );
            CREATE TABLE IF NOT EXISTS cross_ledger_reverts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_ledger TEXT NOT NULL,
                source_db_path TEXT NOT NULL,
                source_project_id TEXT NOT NULL,
                source_batch_id INTEGER,
                source_node_id INTEGER NOT NULL,
                mode TEXT NOT NULL,
                file_path TEXT NOT NULL,
                target_hash TEXT,
                guardian_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                revert_batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
                revert_node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
                maid TEXT,
                reason TEXT,
                created_at TEXT NOT NULL,
                UNIQUE (guardian_project_id, revert_node_id)
            );
            CREATE INDEX IF NOT EXISTS idx_clr_source ON cross_ledger_reverts(source_ledger, source_project_id, source_node_id);
            CREATE INDEX IF NOT EXISTS idx_clr_guardian ON cross_ledger_reverts(guardian_project_id, revert_node_id);
            CREATE TABLE IF NOT EXISTS blob_diff_symbols (
                cache_key TEXT PRIMARY KEY,
                symbols_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );")?;
        tx.execute_batch(crate::commit_journal::SCHEMA)?;
        tx.execute_batch(crate::file_commit::SCHEMA)?;
        tx.execute_batch(crate::edit_tickets::SCHEMA)?;
        let columns = rows(&tx, "PRAGMA table_info(file_commit_intents)", &[])?;
        if !columns.iter().any(|c| c["name"].as_str() == Some("validation_receipt")) {
            tx.execute_batch("ALTER TABLE file_commit_intents ADD COLUMN validation_receipt TEXT")?;
        }
        if !columns.iter().any(|c| c["name"].as_str() == Some("commit_context")) {
            tx.execute_batch("ALTER TABLE file_commit_intents ADD COLUMN commit_context TEXT")?;
        }
        tx.execute("INSERT OR REPLACE INTO meta(key,value) VALUES ('schema_version','2')", [])?;
        tx.execute("INSERT OR REPLACE INTO meta(key,value) VALUES ('service_schema_version','5')", [])?;
        tx.commit()?;
        Ok(Self {
            db,
            path,
            max_read_concurrency,
            writes_since_checkpoint: 0,
            last_checkpoint: Instant::now(),
            _ownership: ownership,
        })
    }

    /// Non-blocking passive WAL checkpoint: flushes completed frames back to the main DB
    /// without blocking concurrent readers. Returns `(busy, log_frames, checkpointed_frames)`.
    pub fn wal_checkpoint_passive(&self) -> Result<(i64, i64, i64)> {
        let row = self.db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        Ok(row)
    }

    /// Graceful-shutdown WAL truncate checkpoint: flushes frames and truncates the WAL file
    /// without stalling if a stray reader still holds a snapshot.
    pub fn wal_checkpoint_truncate(&self) -> Result<(i64, i64, i64)> {
        let _ = self.db.busy_timeout(Duration::from_millis(50));
        let result = self.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        });
        let _ = self.db.busy_timeout(Duration::from_secs(5));
        Ok(result?)
    }

    /// Periodic lightweight WAL maintenance called after committed writes.
    /// Best-effort: never fails an already-committed mutation.
    pub fn maybe_wal_checkpoint(&mut self) -> Option<(i64, i64, i64)> {
        self.writes_since_checkpoint = self.writes_since_checkpoint.saturating_add(1);
        if self.writes_since_checkpoint < WAL_CHECKPOINT_WRITE_INTERVAL
            && self.last_checkpoint.elapsed() < WAL_CHECKPOINT_TIME_INTERVAL
        {
            return None;
        }
        self.writes_since_checkpoint = 0;
        self.last_checkpoint = Instant::now();
        self.wal_checkpoint_passive().ok()
    }

    /// Canonical database path, shared with every pooled read-only connection.
    pub fn database_path(&self) -> &Path { &self.path }

    /// Read-only connection for the query pool. WAL readers never share the writer
    /// connection, and `query_only` turns an accidental write into an error instead of
    /// a second writer. `NO_MUTEX` is sound because a pooled connection is used by one
    /// caller at a time.
    pub fn open_read_only(path: &Path) -> Result<Connection> {
        let db = Connection::open_with_flags(path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "query_only", "ON")?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        Ok(db)
    }

    pub fn query(&self, method: &str, p: &Value) -> Result<Value> {
        match method {
            "store.info" => Ok(self.info()),
            "operation.status" => self.operation_status(p),
            _ => Self::query_with_connection(&self.db, method, p),
        }
    }

    /// Every read-only query, shared verbatim by the single writer connection and by each
    /// pooled read-only connection: `Conn` only borrows, so the SQL bodies below are
    /// defined exactly once for both paths.
    pub fn query_with_connection(db: &Connection, method: &str, p: &Value) -> Result<Value> {
        Conn { db }.query(method, p)
    }

    /// Budget-annotated metadata. The writer connection knows the configured read budget;
    /// a bare read-only connection can only report `DEFAULT_MAX_READ_CONCURRENCY`.
    pub fn info(&self) -> Value { Self::info_json(self.max_read_concurrency) }

    pub(crate) fn info_json(max_read_concurrency: usize) -> Value {
        json!({"schemaVersion":2,"serviceSchemaVersion":5,"maxBlobBytes":MAX_BLOB_BYTES,
            "singleWriter":true,"readOnlyQueryPool":true,"maxReadConcurrency":max_read_concurrency})
    }

    fn operation_status(&self, p: &Value) -> Result<Value> {
        let row = first(&self.db,"SELECT request_hash,result,created_at FROM service_operations WHERE id=?", &[&required(p,"operationId")?])?;
        if row.is_null() {
            let operation = required(p,"operationId")?;
            if let Some(status) = self.intent_status(operation)? { return Ok(status); }
            return Ok(crate::file_commit::operation_status(self,operation)?
                .unwrap_or_else(||json!({"state":"unknown"})));
        }
        let result = serde_json::from_str::<Value>(row["result"].as_str().ok_or("invalid operation result")?)?;
        let state = match result.get("state").or_else(||result.get("status")).and_then(Value::as_str) {
            Some("planningRejected") => "planningRejected",
            Some("syntaxRejected") => "syntaxRejected",
            _ => "committed",
        };
        Ok(json!({"state":state,"requestHash":row["request_hash"],"createdAt":row["created_at"],
            "result":result}))
    }
}

/// Borrowed read-only view over the same database: `Conn::query` holds every read-only SQL
/// body, so the single writer connection and the pooled read-only connections run the
/// identical query code instead of two drifting copies.
struct Conn<'a> { db: &'a Connection }

impl Conn<'_> {
    fn query(&self, method: &str, p: &Value) -> Result<Value> {
        match method {
            "store.getProject" => {
                let id = required(p, "projectId")?;
                let deleted = p.get("includeDeleted").and_then(Value::as_bool).unwrap_or(false);
                first(&self.db, "SELECT * FROM projects WHERE id=? AND (? OR deleted_at IS NULL)", &[&id, &deleted])
            }
            "store.listProjects" => {
                let n = limit(p, 100, 500)?;
                let off = offset(p)?;
                let deleted = p.get("includeDeleted").and_then(Value::as_bool).unwrap_or(false);
                let ws = nullable(p, "workspaceAlias")?;
                let ws_id = nullable(p, "workspaceId")?;
                let query = nullable(p, "query")?;
                let like = query.as_ref().map(|s| format!("%{s}%"));
                Ok(json!(rows(&self.db, "SELECT * FROM projects WHERE (? OR deleted_at IS NULL)
                    AND ((? IS NOT NULL AND (workspace_id=? OR (workspace_id IS NULL AND workspace_alias=?)))
                      OR (? IS NULL AND (? IS NULL OR workspace_alias=?)))
                    AND (? IS NULL OR name LIKE ? OR id=?) ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?",
                    &[&deleted,&ws_id,&ws_id,&ws,&ws_id,&ws,&ws,&query,&like,&query,&n,&off])?))
            }
            "store.listProjectSummaries" => {
                let n = limit(p, 100, 500)?;
                let off = offset(p)?;
                let deleted = p.get("includeDeleted").and_then(Value::as_bool).unwrap_or(false);
                let ws = nullable(p, "workspaceAlias")?;
                let ws_id = nullable(p, "workspaceId")?;
                let query = nullable(p, "query")?;
                let like = query.as_ref().map(|s| format!("%{s}%"));
                let base = "FROM projects p WHERE (? OR p.deleted_at IS NULL)
                    AND ((? IS NOT NULL AND (p.workspace_id=? OR (p.workspace_id IS NULL AND p.workspace_alias=?)))
                      OR (? IS NULL AND (? IS NULL OR p.workspace_alias=?)))
                    AND (? IS NULL OR p.name LIKE ? OR p.id=?)";
                let mut args = vec![
                    SqlValue::Integer(if deleted { 1 } else { 0 }),
                    ws_id.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    ws_id.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    ws.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    ws_id.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    ws_id.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    ws.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    query.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    like.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                    query.clone().map(SqlValue::Text).unwrap_or(SqlValue::Null),
                ];
                let total: i64 = self.db.query_row(
                    &format!("SELECT COUNT(*) {base}"),
                    params_from_iter(args.iter()),
                    |row| row.get(0),
                )?;
                let sql = format!("SELECT p.*,
                    (SELECT COUNT(*) FROM todos t WHERE t.project_id=p.id) AS todo_total,
                    (SELECT COUNT(*) FROM todos t WHERE t.project_id=p.id AND t.status='done') AS todo_done,
                    (SELECT COUNT(*) FROM nodes x WHERE x.project_id=p.id) AS node_count,
                    (SELECT COUNT(DISTINCT x.file_path) FROM nodes x WHERE x.project_id=p.id) AS file_count,
                    (SELECT COALESCE(SUM(x.added),0) FROM nodes x WHERE x.project_id=p.id) AS added,
                    (SELECT COALESCE(SUM(x.removed),0) FROM nodes x WHERE x.project_id=p.id) AS removed,
                    (SELECT MAX(x.id) FROM nodes x WHERE x.project_id=p.id) AS last_node_id,
                    (SELECT x.created_at FROM nodes x WHERE x.project_id=p.id ORDER BY x.id DESC LIMIT 1) AS last_at
                    {base} ORDER BY p.updated_at DESC, p.created_at DESC, p.id DESC LIMIT ? OFFSET ?");
                args.push(SqlValue::Integer(n));
                args.push(SqlValue::Integer(off));
                let mut items = rows_values(&self.db, &sql, &args)?;
                let ids = items.iter()
                    .filter_map(|item| item["id"].as_str().map(|id| SqlValue::Text(id.to_string())))
                    .collect::<Vec<_>>();
                let mut maids = std::collections::HashMap::<String, Vec<Value>>::new();
                let mut work_topics = std::collections::HashMap::<String, Vec<Value>>::new();
                if !ids.is_empty() {
                    let placeholders = std::iter::repeat("?").take(ids.len()).collect::<Vec<_>>().join(",");
                    let rows = rows_values(&self.db,
                        &format!("SELECT b.project_id,b.maid,COUNT(DISTINCT b.id) AS batches
                            FROM batches b JOIN nodes x ON x.batch_id=b.id
                            WHERE b.project_id IN ({placeholders})
                            GROUP BY b.project_id,b.maid ORDER BY b.project_id,batches DESC,b.maid"),
                        &ids)?;
                    for row in rows {
                        if let Some(project) = row["project_id"].as_str() {
                            maids.entry(project.to_string()).or_default().push(row["maid"].clone());
                        }
                    }
                    let has_topics_table: bool = self.db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_work_topics')",
                        [], |r| r.get(0)).unwrap_or(false);
                    if has_topics_table {
                        let topics = rows_values(&self.db,
                            &format!("SELECT project_id,maid,registered_at,topic_id
                                FROM project_work_topics WHERE project_id IN ({placeholders})
                                ORDER BY project_id,registered_at DESC,maid,topic_id"),
                            &ids)?;
                        for mut row in topics {
                            if let Some(project) = row.as_object_mut().and_then(|row| row.remove("project_id")) {
                                if let Some(project) = project.as_str() {
                                    work_topics.entry(project.to_string()).or_default().push(row);
                                }
                            }
                        }
                    }
                }
                for item in &mut items {
                    let key = item["id"].as_str().unwrap_or_default().to_string();
                    item["maids"] = json!(maids.remove(&key).unwrap_or_default());
                    if let Some(topics) = work_topics.remove(&key) {
                        item["work_topics"] = json!(topics);
                    }
                }
                let shown = items.len() as i64;
                Ok(json!({"items":items,"total":total,"offset":off,"limit":n,"hasMore":off + shown < total}))
            }
            "store.listWorkTopics" => {
                let has_table: bool = self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_work_topics')",
                    [], |r| r.get(0)).unwrap_or(false);
                if !has_table {
                    return Ok(json!([]));
                }
                Ok(json!(rows(&self.db,
                    "SELECT maid,registered_at,topic_id FROM project_work_topics
                    WHERE project_id=? ORDER BY registered_at DESC,maid,topic_id",
                    &[&required(p,"projectId")?])?))
            }
            "store.listTodos" => Ok(json!(rows(&self.db, "SELECT * FROM todos WHERE project_id=? ORDER BY seq,id", &[&required(p,"projectId")?])?)),
            "store.getFileState" => {
                let row = first(&self.db, "SELECT hash FROM file_state WHERE project_id=? AND file_path=?",
                    &[&required(p,"projectId")?, &required(p,"filePath")?])?;
                Ok(if row.is_null() { json!({"known":false}) } else { json!({"known":true,"hash":row["hash"]}) })
            }
            "store.getNode" => first(&self.db, "SELECT * FROM nodes WHERE project_id=? AND id=?",
                &[&required(p,"projectId")?, &p.get("nodeId").and_then(Value::as_i64).ok_or("nodeId required")?]),
            "store.getBatch" => first(&self.db, "SELECT * FROM batches WHERE project_id=? AND id=?",
                &[&required(p,"projectId")?, &p.get("batchId").and_then(Value::as_i64).ok_or("batchId required")?]),
            "store.getBatchNodes" => Ok(json!(rows(&self.db, "SELECT * FROM nodes WHERE project_id=? AND batch_id=? ORDER BY id",
                &[&required(p,"projectId")?, &p.get("batchId").and_then(Value::as_i64).ok_or("batchId required")?])?)),
            "store.getBatchNodesBulk" => {
                let project_id = required(p, "projectId")?;
                let raw_ids = p.get("batchIds").and_then(Value::as_array).ok_or("batchIds array required")?;
                if raw_ids.len() > 500 {
                    return Err("batchIds count exceeds maximum budget of 500".into());
                }
                let mut batch_ids: Vec<i64> = Vec::with_capacity(raw_ids.len());
                for item in raw_ids {
                    let bid = item.as_i64().filter(|v| *v > 0).ok_or("batchIds must contain positive integers")?;
                    if !batch_ids.contains(&bid) {
                        batch_ids.push(bid);
                    }
                }
                let mut by_batch = Map::new();
                for bid in &batch_ids {
                    by_batch.insert(bid.to_string(), json!([]));
                }
                if batch_ids.is_empty() {
                    return Ok(json!({ "byBatch": by_batch, "totalNodes": 0 }));
                }
                let placeholders = std::iter::repeat("?").take(batch_ids.len()).collect::<Vec<_>>().join(",");
                let mut args = Vec::with_capacity(batch_ids.len() + 1);
                args.push(SqlValue::Text(project_id.to_string()));
                for bid in &batch_ids {
                    args.push(SqlValue::Integer(*bid));
                }
                let sql = format!(
                    "SELECT * FROM nodes WHERE project_id=? AND batch_id IN ({placeholders}) ORDER BY batch_id, id"
                );
                let all_rows = rows_values(&self.db, &sql, &args)?;
                let total_nodes = all_rows.len();
                for row in all_rows {
                    if let Some(bid) = row["batch_id"].as_i64() {
                        if let Some(Value::Array(arr)) = by_batch.get_mut(&bid.to_string()) {
                            arr.push(row);
                        }
                    }
                }
                Ok(json!({ "byBatch": by_batch, "totalNodes": total_nodes }))
            }
            "store.watermark" => {
                let data_version: i64 = self.db.query_row("PRAGMA data_version", [], |r| r.get(0))?;
                let mut wm = first(&self.db, "SELECT
                    (SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL) AS activeProjectCount,
                    (SELECT COUNT(*) FROM projects) AS totalProjectCount,
                    (SELECT MAX(updated_at) FROM projects) AS maxUpdatedAt,
                    (SELECT COALESCE(MAX(id), 0) FROM batches) AS maxBatchId,
                    (SELECT COALESCE(MAX(id), 0) FROM nodes) AS maxNodeId", &[])?;
                wm["dataVersion"] = json!(data_version);
                if let Some(since_batch) = p.get("sinceBatchId").and_then(Value::as_i64).filter(|v| *v >= 0) {
                    let max_batch = wm["maxBatchId"].as_i64().unwrap_or(0);
                    if max_batch > since_batch {
                        let changed = rows(&self.db,
                            "SELECT DISTINCT project_id FROM batches WHERE id > ? ORDER BY id DESC LIMIT 50",
                            &[&since_batch])?;
                        let ids: Vec<String> = changed.into_iter()
                            .filter_map(|r| r["project_id"].as_str().map(String::from))
                            .collect();
                        wm["changedProjectIds"] = json!(ids);
                    } else {
                        wm["changedProjectIds"] = json!([]);
                    }
                }
                Ok(wm)
            }
            "store.timeline" => {
                let n = limit(p, 20, 200)?;
                let cursor = match p.get("beforeBatch") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(v.as_i64().filter(|v| *v > 0).ok_or("invalid beforeBatch")?),
                };
                Ok(json!(rows(&self.db, "SELECT b.id,b.kind,b.reason,b.maid,b.created_at,
                    GROUP_CONCAT(DISTINCT n.file_path) AS files,COUNT(n.id) AS node_count,
                    COALESCE(SUM(n.added),0) AS added,COALESCE(SUM(n.removed),0) AS removed
                    FROM batches b JOIN nodes n ON n.batch_id=b.id
                    WHERE b.project_id=? AND (? IS NULL OR b.id<?)
                    GROUP BY b.id ORDER BY b.id DESC LIMIT ?", &[&required(p,"projectId")?,&cursor,&cursor,&n])?))
            }
            "store.projectStats" => {
                let id = required(p,"projectId")?;
                let mut stats = first(&self.db,"SELECT COUNT(*) AS nodeCount,COUNT(DISTINCT file_path) AS fileCount,
                    COALESCE(SUM(added),0) AS added,COALESCE(SUM(removed),0) AS removed FROM nodes WHERE project_id=?", &[&id])?;
                let last=first(&self.db,"SELECT id,created_at FROM nodes WHERE project_id=? ORDER BY id DESC LIMIT 1",&[&id])?;
                stats["lastNodeId"]=last["id"].clone(); stats["lastAt"]=last["created_at"].clone();
                Ok(stats)
            }
            "store.contributors" => Ok(json!(rows(&self.db,"SELECT b.maid AS maid,COUNT(DISTINCT b.id) AS batches,
                COALESCE(SUM(n.added),0) AS added,COALESCE(SUM(n.removed),0) AS removed,MAX(b.created_at) AS last_at
                FROM batches b JOIN nodes n ON n.batch_id=b.id WHERE b.project_id=?
                GROUP BY b.maid ORDER BY batches DESC",&[&required(p,"projectId")?])?)),
            "store.changedFiles" => Ok(json!(rows(&self.db,"SELECT file_path,COUNT(*) AS edits,SUM(added) AS added,
                SUM(removed) AS removed,MAX(id) AS last_node FROM nodes WHERE project_id=? GROUP BY file_path ORDER BY last_node DESC",
                &[&required(p,"projectId")?])?)),
            "store.lastBatch" => first(&self.db,"SELECT b.* FROM batches b WHERE b.project_id=?
                AND EXISTS(SELECT 1 FROM nodes n WHERE n.batch_id=b.id) ORDER BY b.id DESC LIMIT 1",&[&required(p,"projectId")?]),
            "store.nodesAfter" => {
                let file=nullable(p,"filePath")?;
                Ok(json!(rows(&self.db,"SELECT * FROM nodes WHERE project_id=? AND id>? AND (? IS NULL OR file_path=?) ORDER BY id",
                    &[&required(p,"projectId")?,&p.get("nodeId").and_then(Value::as_i64).ok_or("nodeId required")?,&file,&file])?))
            }
            "store.fileHashAt" => {
                let id=required(p,"projectId")?;
                let file=required(p,"filePath")?;
                let node=p.get("nodeId").and_then(Value::as_i64).ok_or("nodeId required")?;
                let mut row=first(&self.db,"SELECT after_hash AS hash FROM nodes WHERE project_id=? AND file_path=? AND id<=? ORDER BY id DESC LIMIT 1",
                    &[&id,&file,&node])?;
                if row.is_null() {
                    row=first(&self.db,"SELECT before_hash AS hash FROM nodes WHERE project_id=? AND file_path=? ORDER BY id LIMIT 1",&[&id,&file])?;
                }
                Ok(if row.is_null() {json!({"known":false})} else {json!({"known":true,"hash":row["hash"]})})
            }
            "store.getTodoBySeq" => first(&self.db,"SELECT * FROM todos WHERE project_id=? AND seq=?",
                &[&required(p,"projectId")?,&p.get("seq").and_then(Value::as_i64).ok_or("seq required")?]),
            "store.searchNodes" => {
                let n=limit(p,50,500)?;
                let off=offset(p)?;
                let project=nullable(p,"projectId")?;
                let file=nullable(p,"filePattern")?;
                let since=nullable(p,"since")?;
                let until=nullable(p,"until")?;
                let op=nullable(p,"op")?;
                let maid=nullable(p,"maid")?;
                let keyword=nullable(p,"keyword")?;
                let content_kw=nullable(p,"contentKeyword")?.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                let kw=keyword.as_ref().map(|s|format!("%{s}%"));
                let optional_id=|key:&str|->Result<Option<i64>> {
                    match p.get(key) {
                        None|Some(Value::Null)=>Ok(None),
                        Some(v)=>Ok(Some(v.as_i64().filter(|v|*v>0).ok_or("invalid history id")?)),
                    }
                };
                let batch=optional_id("batchId")?;
                let todo=optional_id("todoId")?;
                let sql_limit: i64 = if content_kw.is_some() { (n * 4).clamp(500, 2000) } else { n };
                let candidates = rows(&self.db,"SELECT n.*,COALESCE(n.reason,b.reason) AS effective_reason,b.kind AS batch_kind,
                    b.maid AS maid,p.name AS project_name FROM nodes n JOIN projects p ON p.id=n.project_id
                    LEFT JOIN batches b ON b.id=n.batch_id WHERE p.deleted_at IS NULL
                    AND (? IS NULL OR n.project_id=?) AND (? IS NULL OR n.file_path LIKE ?)
                    AND (? IS NULL OR n.created_at>=?) AND (? IS NULL OR n.created_at<=?)
                    AND (? IS NULL OR n.op=?) AND (? IS NULL OR LOWER(b.maid)=LOWER(?))
                    AND (? IS NULL OR n.batch_id=?) AND (? IS NULL OR n.todo_id=?)
                    AND (? IS NULL OR n.reason LIKE ? OR b.reason LIKE ? OR n.summary LIKE ? OR n.file_path LIKE ?)
                    ORDER BY n.id DESC LIMIT ? OFFSET ?",
                    &[&project,&project,&file,&file,&since,&since,&until,&until,&op,&op,&maid,&maid,
                    &batch,&batch,&todo,&todo,&keyword,&kw,&kw,&kw,&kw,&sql_limit,&off])?;
                let Some(needle) = content_kw else {
                    return Ok(json!(candidates));
                };
                let deadline = Instant::now() + Duration::from_secs(3);
                let byte_budget: usize = 64 * 1024 * 1024;
                let mut decompressed_bytes: usize = 0;
                let mut memo: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
                let mut matched = Vec::new();
                for row in candidates {
                    if matched.len() >= n as usize || Instant::now() >= deadline || decompressed_bytes >= byte_budget {
                        break;
                    }
                    let Some(after_hash) = row["after_hash"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    let hit = if let Some(&cached) = memo.get(after_hash) {
                        cached
                    } else {
                        let found = match Store::text_blob(self.db, after_hash) {
                            Ok(Some(text)) => {
                                decompressed_bytes = decompressed_bytes.saturating_add(text.len());
                                text.contains(&needle)
                            }
                            _ => false,
                        };
                        memo.insert(after_hash.to_string(), found);
                        found
                    };
                    if hit {
                        matched.push(row);
                    }
                }
                Ok(json!(matched))
            }
            "store.listOverlays" => {
                let has_table: bool = self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='federation_overlays')",
                    [], |r| r.get(0))?;
                if !has_table {
                    return Ok(json!([]));
                }
                let scope = nullable(p, "scope")?;
                let raw_rows = rows(&self.db,
                    "SELECT scope, item_key, payload, updated_at FROM federation_overlays
                     WHERE (? IS NULL OR scope=?) ORDER BY updated_at DESC, scope, item_key LIMIT 500",
                    &[&scope, &scope])?;
                let mut out = Vec::with_capacity(raw_rows.len());
                for mut item in raw_rows {
                    let parsed = item["payload"].as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                        .unwrap_or(Value::Null);
                    item["payload"] = parsed;
                    out.push(item);
                }
                Ok(json!(out))
            }
            "store.listCrossLedgerReverts" => {
                let has_table: bool = self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_ledger_reverts')",
                    [], |r| r.get(0))?;
                if !has_table {
                    return Ok(json!([]));
                }
                let source_ledger = nullable(p, "sourceLedger")?;
                let source_project = nullable(p, "sourceProjectId")?;
                let guardian_project = nullable(p, "guardianProjectId")?;
                Ok(json!(rows(&self.db,
                    "SELECT * FROM cross_ledger_reverts
                     WHERE (? IS NULL OR source_ledger=?)
                       AND (? IS NULL OR source_project_id=?)
                       AND (? IS NULL OR guardian_project_id=?)
                     ORDER BY id DESC LIMIT 500",
                    &[&source_ledger, &source_ledger, &source_project, &source_project, &guardian_project, &guardian_project])?))
            }
            "store.findNodesByAfterHash" => {
                const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
                let raw_list = p.get("afterHashes").and_then(Value::as_array).ok_or("afterHashes array required")?;
                let row_limit = limit(p, 250, 500)?;
                let mut hashes: Vec<String> = Vec::new();
                for item in raw_list {
                    let Some(s) = item.as_str() else { continue; };
                    let clean = s.trim().to_ascii_lowercase();
                    if clean.len() != 64 || clean == EMPTY_SHA256 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
                        continue;
                    }
                    if !hashes.contains(&clean) {
                        hashes.push(clean);
                        if hashes.len() >= 128 {
                            break;
                        }
                    }
                }
                if hashes.is_empty() {
                    return Ok(json!([]));
                }
                let placeholders = std::iter::repeat("?").take(hashes.len()).collect::<Vec<_>>().join(",");
                let mut args: Vec<SqlValue> = Vec::with_capacity(hashes.len() + 1);
                for h in hashes {
                    args.push(SqlValue::Text(h));
                }
                args.push(SqlValue::Integer(row_limit));
                let sql = format!(
                    "SELECT n.id, n.project_id, p.name AS project_name, p.root, p.subpath, p.workspace_alias,
                            n.batch_id, b.kind AS batch_kind, b.maid, b.reason AS batch_reason,
                            n.file_path, n.op, n.before_hash, n.after_hash,
                            n.reason, n.summary,
                            COALESCE(NULLIF(n.reason, ''), NULLIF(b.reason, ''), n.summary) AS effective_reason,
                            n.added, n.removed, n.created_at
                     FROM nodes n
                     JOIN projects p ON p.id = n.project_id
                     LEFT JOIN batches b ON b.id = n.batch_id
                     WHERE n.after_hash IN ({placeholders})
                     ORDER BY n.created_at DESC, n.id DESC
                     LIMIT ?"
                );
                Ok(json!(rows_values(&self.db, &sql, &args)?))
            }
            "store.nodeDiffSymbols" => {
                let (res, _) = crate::diff_symbols::query_node_diff_symbols(self.db, self.db, p)?;
                Ok(res)
            }
            "store.snapshotExports" => {
                crate::diff_symbols::query_project_snapshot_exports(self.db, p)
            }
            "store.exportSnapshot" => {
                // One SQLite read snapshot, not a sequence of potentially interleaved RPC reads.
                let tx=self.db.unchecked_transaction()?;
                let id=required(p,"projectId")?;
                let project=first(&tx,"SELECT * FROM projects WHERE id=?",&[&id])?;
                if project.is_null() {return Err("project missing".into());}
                let todos=rows(&tx,"SELECT * FROM todos WHERE project_id=? ORDER BY seq,id",&[&id])?;
                let mut batches=rows(&tx,"SELECT * FROM batches WHERE project_id=? ORDER BY created_at,id",&[&id])?;
                let nodes=rows(&tx,"SELECT * FROM nodes WHERE project_id=? ORDER BY created_at,id",&[&id])?;
                let mut by_batch=std::collections::HashMap::<i64,Vec<Value>>::new();
                for node in nodes {
                    if let Some(batch)=node["batch_id"].as_i64() {by_batch.entry(batch).or_default().push(node);}
                }
                for batch in &mut batches {
                    batch["nodes"]=json!(by_batch.remove(&batch["id"].as_i64().ok_or("invalid batch id")?).unwrap_or_default());
                }
                tx.commit()?;
                Ok(json!({"project":project,"todos":todos,"history":batches}))
            }
            "store.getBlob" => {
                let Some(h) = nullable(p,"hash")? else { return Ok(Value::Null); };
                let bytes = Store::blob(&self.db, &h)?;
                Ok(json!({"hash":h,"size":bytes.len(),"base64":STANDARD.encode(bytes)}))
            }
            "store.diffBlobs" => {
                let before_hash = nullable(p, "beforeHash")?;
                let after_hash = nullable(p, "afterHash")?;
                let before = match before_hash.as_deref() {
                    Some(h) => Store::text_blob(self.db, h)?,
                    None => Some(String::new()),
                };
                let after = match after_hash.as_deref() {
                    Some(h) => Store::text_blob(self.db, h)?,
                    None => Some(String::new()),
                };
                let (Some(before), Some(after)) = (before, after) else {
                    return Ok(json!({ "binary": true }));
                };
                let old_label = p.get("oldLabel").and_then(Value::as_str).unwrap_or("a");
                let new_label = p.get("newLabel").and_then(Value::as_str).unwrap_or("b");
                let context = p.get("context").and_then(Value::as_u64).unwrap_or(3).min(50) as usize;
                let max_lines = p.get("maxLines").and_then(Value::as_u64).unwrap_or(400).clamp(1, 50_000) as usize;
                let max_bytes = p.get("maxBytes").and_then(Value::as_u64).unwrap_or(512 * 1024).clamp(64, 4 * 1024 * 1024) as usize;
                let diff = crate::line_diff::unified(&before, &after, old_label, new_label, context, max_lines, max_bytes)?;
                Ok(json!({
                    "binary": false,
                    "text": diff.text,
                    "added": diff.added,
                    "removed": diff.removed,
                    "truncated": diff.truncated,
                    "totalLines": diff.total_lines,
                    "shownLines": diff.shown_lines,
                    "omittedLines": diff.omitted_lines,
                    "hunksTotal": diff.hunks_total,
                    "hunksShown": diff.hunks_shown,
                    "truncationReason": diff.reason,
                }))
            }
            "store.info" => Ok(Store::info_json(DEFAULT_MAX_READ_CONCURRENCY)),
            _ => Err(format!("unknown storage method: {method}").into()),
        }
    }
}

impl Store {
    pub(crate) fn blob(db: &Connection, h: &str) -> Result<Vec<u8>> {
        let (size, compressed): (i64, Vec<u8>) = db.query_row(
            "SELECT size,data FROM blobs WHERE hash=?", [h], |r| Ok((r.get(0)?,r.get(1)?)))?;
        if size < 0 || size as u64 > MAX_BLOB_BYTES as u64 { return Err("snapshot exceeds decompression budget".into()); }
        let mut bytes = Vec::new();
        GzDecoder::new(&compressed[..]).take(size as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() != size as usize || hash(&bytes) != h { return Err("snapshot size/hash integrity failure".into()); }
        Ok(bytes)
    }

    pub(crate) fn text_blob(db: &Connection, h: &str) -> Result<Option<String>> {
        let bytes = Self::blob(db, h)?;
        if bytes.iter().take(8000).any(|&b| b == 0) {
            return Ok(None);
        }
        let Ok(raw) = String::from_utf8(bytes) else {
            return Ok(None);
        };
        let stripped = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
        // Normalize CRLF/CR to LF for unified diff display parity across mixed-EOL snapshots.
        if stripped.contains('\r') {
            Ok(Some(stripped.replace("\r\n", "\n").replace('\r', "\n")))
        } else if stripped.len() == raw.len() {
            Ok(Some(raw))
        } else {
            Ok(Some(stripped.to_string()))
        }
    }

    /// Explicit business transaction, not an open transaction spanning RPC calls.
    /// This records DB history only; durable multi-file commit is a later layer.
    pub fn mutate(&mut self, method: &str, p: &Value) -> Result<Value> {
        self.mutate_authorized(method, p, None)
    }

    pub fn mutate_authorized(&mut self, method: &str, p: &Value, allowed_roots: Option<&[std::path::PathBuf]>) -> Result<Value> {
        if !matches!(method,
            "store.createProject"|"store.registerWorkTopic"|"store.recordBatch"|"store.updateProject"|"store.addTodos"|
            "store.updateTodo"|"store.removeTodo"|"store.softDeleteProjects"|
            "store.restoreProjects"|"store.purgeProjects"|"store.setOverlay"|"store.deleteOverlay") {
            return Err("unknown mutation".into());
        }
        let operation = required(p, "operationId")?;
        if operation.len() > 128 { return Err("operationId too long".into()); }
        let digest = hash(&serde_json::to_vec(&json!({"method":method,"params":p}))?);
        let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let old: Option<(String,String)> = tx.query_row("SELECT request_hash,result FROM service_operations WHERE id=?", [operation],
            |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((old_hash,result)) = old {
            if old_hash != digest { return Err("operationId reused with different request".into()); }
            return Ok(serde_json::from_str(&result)?);
        }
        let reserved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM file_commit_intents WHERE operation_id=?
             UNION ALL SELECT 1 FROM file_commit_plans WHERE operation_id=?)",
            params![operation,operation],|r|r.get(0))?;
        if reserved {return Err("operationId belongs to a file commit; query status".into());}
        let ts: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",[],|r| r.get(0))?;
        let result = match method {
            "store.createProject" => {
                let id = required(p,"projectId")?;
                if id.len()>64 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c==b'_' || c==b'-') {
                    return Err("invalid projectId".into());
                }
                required(p,"name")?;
                let root = required(p,"root")?;
                match p.get("createRoot") {
                    Some(Value::Bool(true)) => {
                        let roots = allowed_roots.ok_or("directory creation requires trusted service configuration")?;
                        let authorized = crate::project_path::resolve_new_root(Path::new(root), roots)?;
                        fs::create_dir_all(authorized)?;
                    }
                    None | Some(Value::Bool(false)) => {}
                    _ => return Err("createRoot must be a boolean".into()),
                }
                tx.execute("INSERT INTO projects(id,name,workspace_id,workspace_alias,root,subpath,created_by,created_at,updated_at)
                    VALUES (?,?,?,?,?,?,?,?,?)", params![id,required(p,"name")?,nullable(p,"workspaceId")?,
                    nullable(p,"workspaceAlias")?,required(p,"root")?,p.get("subpath").and_then(Value::as_str).unwrap_or(""),
                    nullable(p,"createdBy")?,ts,ts])?;
                first(&tx,"SELECT * FROM projects WHERE id=?", &[&id])?
            }
            "store.registerWorkTopic" => {
                let id = required(p,"projectId")?;
                let maid = required(p,"maid")?.trim();
                let topic = required(p,"topicId")?.trim();
                if maid.is_empty() || maid.chars().any(char::is_control) {
                    return Err("invalid maid".into());
                }
                if topic.is_empty() || topic.len() > 256 || topic.chars().any(|c| c.is_whitespace() || c.is_control()) {
                    return Err("invalid topicId".into());
                }
                let changed = tx.execute("INSERT INTO project_work_topics(project_id,maid,topic_id,registered_at)
                    SELECT id,?,?,? FROM projects WHERE id=? AND deleted_at IS NULL
                    ON CONFLICT(project_id,maid,topic_id) DO UPDATE SET registered_at=excluded.registered_at",
                    params![maid,topic,ts,id])?;
                if changed == 0 { return Err("project missing or deleted".into()); }
                json!({"maid":maid,"registered_at":ts,"topic_id":topic})
            }
            "store.updateProject" => {
                let id = required(p,"projectId")?;
                let patch = p.get("patch").and_then(Value::as_object).ok_or("patch object required")?;
                let touch = p.get("touch").and_then(Value::as_bool).unwrap_or(true);
                let mut fields: Vec<String> = Vec::new();
                let mut args: Vec<SqlValue> = Vec::new();
                for (key,column,allow_null) in [
                    ("name","name",false),("status","status",false),("report","report",true),
                    ("reportBy","report_by",true),("root","root",false),
                    ("workspaceAlias","workspace_alias",true),("deletedAt","deleted_at",true),
                ] {
                    let Some(value) = patch.get(key) else { continue; };
                    let bound = match value {
                        Value::Null if allow_null => SqlValue::Null,
                        Value::String(s) => SqlValue::Text(s.clone()),
                        _ => return Err(format!("invalid {key}").into()),
                    };
                    fields.push(format!("{column}=?"));
                    args.push(bound);
                }
                if touch {
                    fields.push("updated_at=?".into());
                    args.push(SqlValue::Text(ts.clone()));
                }
                if fields.is_empty() {
                    first(&tx,"SELECT * FROM projects WHERE id=?",&[&id])?
                } else {
                    args.push(SqlValue::Text(id.to_string()));
                    tx.execute(&format!("UPDATE projects SET {} WHERE id=?",fields.join(",")),
                        params_from_iter(args.iter()))?;
                    first(&tx,"SELECT * FROM projects WHERE id=?",&[&id])?
                }
            }
            "store.addTodos" => {
                let project = required(p,"projectId")?;
                let titles = p.get("titles").and_then(Value::as_array).ok_or("titles array required")?;
                let maid = nullable(p,"maid")?;
                let max_seq: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(seq),0) FROM todos WHERE project_id=?",
                    [project], |r| r.get(0))?;
                let mut ids = Vec::with_capacity(titles.len());
                for (index,title) in titles.iter().enumerate() {
                    let title = title.as_str().ok_or("todo title must be a string")?;
                    tx.execute("INSERT INTO todos(project_id,seq,title,status,updated_by,updated_at)
                        VALUES (?,?,?,'pending',?,?)",
                        params![project,max_seq + index as i64 + 1,title,maid.as_deref(),ts])?;
                    ids.push(tx.last_insert_rowid());
                }
                json!(ids)
            }
            "store.updateTodo" => {
                let project = required(p,"projectId")?;
                let seq = p.get("seq").and_then(Value::as_i64).ok_or("seq required")?;
                let patch = p.get("patch").and_then(Value::as_object).ok_or("patch object required")?;
                let mut fields: Vec<String> = Vec::new();
                let mut args: Vec<SqlValue> = Vec::new();
                if let Some(value) = patch.get("title") {
                    let title = value.as_str().ok_or("title must be a string")?;
                    fields.push("title=?".into());
                    args.push(SqlValue::Text(title.to_string()));
                }
                if let Some(value) = patch.get("status") {
                    let status = value.as_str().ok_or("status must be a string")?;
                    fields.push("status=?".into());
                    args.push(SqlValue::Text(status.to_string()));
                }
                if let Some(value) = patch.get("note") {
                    let note = match value {
                        Value::Null => SqlValue::Null,
                        Value::String(s) => SqlValue::Text(s.clone()),
                        _ => return Err("invalid note".into()),
                    };
                    fields.push("note=?".into());
                    args.push(note);
                }
                if fields.is_empty() {
                    json!(false)
                } else {
                    if let Some(value) = patch.get("updatedBy") {
                        match value {
                            Value::Null => {}
                            Value::String(s) if s.is_empty() => {}
                            Value::String(s) => {
                                fields.push("updated_by=?".into());
                                args.push(SqlValue::Text(s.clone()));
                            }
                            _ => return Err("invalid updatedBy".into()),
                        }
                    }
                    fields.push("updated_at=?".into());
                    args.push(SqlValue::Text(ts.clone()));
                    args.push(SqlValue::Text(project.to_string()));
                    args.push(SqlValue::Integer(seq));
                    let changed = tx.execute(
                        &format!("UPDATE todos SET {} WHERE project_id=? AND seq=?",fields.join(",")),
                        params_from_iter(args.iter()))?;
                    json!(changed > 0)
                }
            }
            "store.removeTodo" => {
                let project = required(p,"projectId")?;
                let seq = p.get("seq").and_then(Value::as_i64).ok_or("seq required")?;
                json!(tx.execute("DELETE FROM todos WHERE project_id=? AND seq=?",
                    params![project,seq])? > 0)
            }
            "store.softDeleteProjects" => {
                let ids = p.get("ids").and_then(Value::as_array).ok_or("ids array required")?;
                let maid = nullable(p,"maid")?;
                let mut done = Vec::new();
                for id in ids {
                    let id = id.as_str().filter(|s| !s.is_empty()).ok_or("invalid project id")?;
                    let changed = tx.execute("UPDATE projects SET deleted_at=?,deleted_by=?,updated_at=?
                        WHERE id=? AND deleted_at IS NULL",
                        params![ts,maid.as_deref(),ts,id])?;
                    if changed > 0 { done.push(id); }
                }
                json!(done)
            }
            "store.restoreProjects" => {
                let ids = p.get("ids").and_then(Value::as_array).ok_or("ids array required")?;
                let mut done = Vec::new();
                for id in ids {
                    let id = id.as_str().filter(|s| !s.is_empty()).ok_or("invalid project id")?;
                    let changed = tx.execute("UPDATE projects SET deleted_at=NULL,deleted_by=NULL,updated_at=?
                        WHERE id=? AND deleted_at IS NOT NULL",params![ts,id])?;
                    if changed > 0 { done.push(id); }
                }
                json!(done)
            }
            "store.purgeProjects" => {
                let ids = p.get("ids").and_then(Value::as_array).ok_or("ids array required")?;
                for id in ids {
                    let id = id.as_str().filter(|s| !s.is_empty()).ok_or("invalid project id")?;
                    let active: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM file_commit_intents
                            WHERE project_id=? AND state='prepared'
                            UNION ALL SELECT 1 FROM file_commit_plans
                            WHERE project_id=? AND state='prepared')",
                        params![id,id], |r| r.get(0))?;
                    if active {
                        return Err(format!("cannot purge project with prepared file intent: {id}").into());
                    }
                }
                let mut purged = Vec::new();
                for id in ids {
                    let id = id.as_str().filter(|s| !s.is_empty()).ok_or("invalid project id")?;
                    tx.execute("DELETE FROM file_commit_intents WHERE project_id=?",[id])?;
                    if tx.execute("DELETE FROM projects WHERE id=?",[id])? > 0 { purged.push(id); }
                }
                // Active intents are rejected above; surviving intents of other projects are GC roots.
                let freed = tx.execute("DELETE FROM blobs WHERE hash NOT IN (
                    SELECT before_hash FROM nodes WHERE before_hash IS NOT NULL
                    UNION SELECT after_hash FROM nodes WHERE after_hash IS NOT NULL
                    UNION SELECT hash FROM file_state WHERE hash IS NOT NULL
                    UNION SELECT before_hash FROM file_commit_intents
                    UNION SELECT after_hash FROM file_commit_intents
                    UNION SELECT before_hash FROM file_commit_changes WHERE before_hash IS NOT NULL
                    UNION SELECT after_hash FROM file_commit_changes WHERE after_hash IS NOT NULL
                )", [])?;
                json!({"purged":purged,"freedBlobs":freed})
            }
            "store.recordBatch" => {
                let project = required(p,"projectId")?;
                let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL)", [project], |r|r.get(0))?;
                if !exists { return Err("project missing or deleted".into()); }
                let nodes = p.get("nodes").and_then(Value::as_array).ok_or("nodes array required")?;
                if nodes.is_empty() || nodes.len()>MAX_BATCH_NODES { return Err("nodes count must be 1..=200".into()); }
                let mut total_bytes = 0usize;
                if let Some(blobs) = p.get("blobs") {
                    let blobs = blobs.as_array().ok_or("blobs must be an array")?;
                    if blobs.len() > MAX_BATCH_NODES * 2 { return Err("too many blobs".into()); }
                    for blob in blobs {
                        let encoded = blob.get("base64").and_then(Value::as_str).ok_or("base64 string required")?;
                        if encoded.len() > MAX_BLOB_BYTES.div_ceil(3) * 4 { return Err("snapshot too large".into()); }
                        let bytes = STANDARD.decode(encoded)?;
                        total_bytes = total_bytes.checked_add(bytes.len()).ok_or("blob budget overflow")?;
                        if total_bytes > MAX_BLOB_BYTES { return Err("batch snapshot budget exceeded".into()); }
                        let h = hash(&bytes);
                        if h != required(blob,"hash")? { return Err("supplied snapshot hash mismatch".into()); }
                        let mut gzip = GzEncoder::new(Vec::new(),Compression::default());
                        gzip.write_all(&bytes)?;
                        tx.execute("INSERT OR IGNORE INTO blobs(hash,size,data) VALUES (?,?,?)",params![h,bytes.len() as i64,gzip.finish()?])?;
                    }
                }
                tx.execute("INSERT INTO batches(project_id,kind,reason,maid,created_at) VALUES (?,?,?,?,?)",
                    params![project,required(p,"kind")?,nullable(p,"reason")?,nullable(p,"maid")?,ts])?;
                let batch = tx.last_insert_rowid();
                let mut ids = Vec::new();
                for node in nodes {
                    let before = nullable(node,"beforeHash")?;
                    let after = nullable(node,"afterHash")?;
                    for h in [&before,&after].into_iter().flatten() {
                        let present: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM blobs WHERE hash=?)",[h],|r|r.get(0))?;
                        if !present { return Err(format!("snapshot missing: {h}").into()); }
                    }
                    let file = required(node,"filePath")?;
                    let todo = match node.get("todoId") {
                        None | Some(Value::Null) => None,
                        Some(v) => Some(v.as_i64().filter(|v| *v>0).ok_or("invalid todoId")?),
                    };
                    if let Some(todo) = todo {
                        let owns: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM todos WHERE id=? AND project_id=?)",
                            params![todo,project],|r|r.get(0))?;
                        if !owns { return Err("todo does not belong to project".into()); }
                    }
                    let count = |key: &str| -> Result<i64> {
                        match node.get(key) {
                            None => Ok(0),
                            Some(v) => v.as_i64().filter(|v| *v>=0).ok_or_else(|| format!("invalid {key}").into()),
                        }
                    };
                    tx.execute("INSERT INTO nodes(project_id,batch_id,file_path,op,before_hash,after_hash,todo_id,reason,summary,added,removed,created_at)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",params![project,batch,file,required(node,"op")?,before,after,todo,
                        nullable(node,"reason")?,nullable(node,"summary")?,count("added")?,count("removed")?,ts])?;
                    ids.push(tx.last_insert_rowid());
                    tx.execute("INSERT INTO file_state(project_id,file_path,hash) VALUES (?,?,?)
                        ON CONFLICT(project_id,file_path) DO UPDATE SET hash=excluded.hash",params![project,file,after])?;
                }
                tx.execute("UPDATE projects SET updated_at=? WHERE id=?",params![ts,project])?;
                json!({"batchId":batch,"nodeIds":ids})
            }
            "store.setOverlay" => {
                let scope = required(p, "scope")?.trim();
                let item_key = required(p, "key")?.trim();
                if scope.is_empty() || scope.len() > 64 || scope.chars().any(char::is_control) {
                    return Err("invalid overlay scope".into());
                }
                if item_key.is_empty() || item_key.len() > 256 || item_key.chars().any(char::is_control) {
                    return Err("invalid overlay key".into());
                }
                let payload = p.get("payload").ok_or("payload required")?;
                let encoded = serde_json::to_string(payload)?;
                if encoded.len() > 65_536 {
                    return Err("overlay payload exceeds 64KiB budget".into());
                }
                tx.execute(
                    "INSERT INTO federation_overlays(scope, item_key, payload, updated_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT(scope, item_key) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
                    params![scope, item_key, encoded, ts],
                )?;
                json!({ "scope": scope, "key": item_key, "updatedAt": ts })
            }
            "store.deleteOverlay" => {
                let scope = required(p, "scope")?.trim();
                let item_key = required(p, "key")?.trim();
                let deleted = tx.execute(
                    "DELETE FROM federation_overlays WHERE scope=? AND item_key=?",
                    params![scope, item_key],
                )? > 0;
                json!({ "deleted": deleted, "scope": scope, "key": item_key })
            }
            _ => unreachable!(),
        };
        tx.execute("INSERT INTO service_operations(id,request_hash,result,created_at) VALUES (?,?,?,?)",
            params![operation,digest,serde_json::to_string(&result)?,ts])?;
        tx.commit()?;
        let _ = self.maybe_wal_checkpoint();
        Ok(result)
    }

    pub(crate) fn ensure_guardian_project(
        &mut self,
        guardian_id: &str,
        name: &str,
        workspace_id: Option<&str>,
        workspace_alias: Option<&str>,
        root: &str,
        subpath: &str,
        maid: Option<&str>,
    ) -> Result<()> {
        let ts: String = self.db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?;
        self.db.execute(
            "INSERT INTO projects(id, name, workspace_id, workspace_alias, root, subpath, created_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(id) DO UPDATE SET
               name=excluded.name,
               root=excluded.root,
               subpath=excluded.subpath,
               deleted_at=NULL,
               deleted_by=NULL,
               updated_at=excluded.updated_at",
            params![guardian_id, name, workspace_id, workspace_alias, root, subpath, maid, ts],
        )?;
        Ok(())
    }

    pub(crate) fn persist_diff_symbol_cache(&mut self, entries: &[(String, String)]) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        let ts: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?;
        for (cache_key, symbols_json) in entries {
            tx.execute(
                "INSERT INTO blob_diff_symbols(cache_key, symbols_json, created_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(cache_key) DO UPDATE SET symbols_json=excluded.symbols_json",
                params![cache_key, symbols_json, ts],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_cross_ledger_revert(
        &mut self,
        source_ledger: &str,
        source_db_path: &str,
        source_project_id: &str,
        source_batch_id: Option<i64>,
        source_node_id: i64,
        mode: &str,
        file_path: &str,
        target_hash: Option<&str>,
        guardian_project_id: &str,
        revert_batch_id: i64,
        revert_node_id: i64,
        maid: Option<&str>,
        reason: &str,
    ) -> Result<()> {
        let ts: String = self.db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))?;
        self.db.execute(
            "INSERT OR IGNORE INTO cross_ledger_reverts(
                source_ledger, source_db_path, source_project_id, source_batch_id, source_node_id,
                mode, file_path, target_hash, guardian_project_id, revert_batch_id, revert_node_id,
                maid, reason, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                source_ledger,
                source_db_path,
                source_project_id,
                source_batch_id,
                source_node_id,
                mode,
                file_path,
                target_hash,
                guardian_project_id,
                revert_batch_id,
                revert_node_id,
                maid,
                reason,
                ts,
            ],
        )?;
        Ok(())
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        let _ = self.wal_checkpoint_truncate();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open() -> (tempfile::TempDir,Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("pf.db")).unwrap();
        (dir,store)
    }
    fn project(store: &mut Store) {
        store.mutate("store.createProject",&json!({"operationId":"create","projectId":"ptest","name":"fixture","root":"test-root"})).unwrap();
    }
    #[test]
    fn ownership_and_unknown_schema_are_rejected() {
        let (dir,store)=open();
        assert!(Store::open(&dir.path().join("pf.db")).is_err());
        drop(store);
        let db=Connection::open(dir.path().join("pf.db")).unwrap();
        db.execute("UPDATE meta SET value='999' WHERE key='schema_version'",[]).unwrap();
        drop(db);
        assert!(Store::open(&dir.path().join("pf.db")).is_err());
        let db=Connection::open(dir.path().join("pf.db")).unwrap();
        assert_eq!(db.query_row("SELECT value FROM meta WHERE key='schema_version'",[],|r|r.get::<_,String>(0)).unwrap(),"999");
    }
    #[test]
    fn service_v1_pending_intent_migrates_without_fabricating_validation() {
        let (dir,mut store)=open();
        let root=dir.path();
        store.mutate("store.createProject",&json!({
            "operationId":"create","projectId":"p1","name":"migration",
            "root":root.to_str().unwrap()
        })).unwrap();
        let file=root.join("a.txt");
        fs::write(&file,b"before").unwrap();
        let roots=vec![root.to_path_buf()];
        let steps:Vec<crate::edit::Step>=serde_json::from_value(json!([
            {"step":1,"op":"target","target":"before","replace":"after"}
        ])).unwrap();
        let crate::edit_pipeline::Preparation::Ready(ready)=crate::edit_pipeline::prepare(
            root,"a.txt",&roots,&steps,false).unwrap() else {panic!("plan")};
        store.prepare_intent("edit",&hash(b"request"),"p1",&ready,"migration",None).unwrap();
        let before_hash=ready.plan.expected_hash.clone();
        let after_hash=ready.plan.after_hash.clone();
        // Reconstruct the actual pre-receipt development schema.
        store.db.execute_batch("ALTER TABLE file_commit_intents DROP COLUMN validation_receipt;
            UPDATE meta SET value='1' WHERE key='service_schema_version';").unwrap();
        drop(store);
        let mut store=Store::open(&root.join("pf.db")).unwrap();
        assert_eq!(store.query("store.info",&json!({})).unwrap()["serviceSchemaVersion"],5);
        assert_eq!(Store::blob(&store.db,&before_hash).unwrap(),b"before");
        assert_eq!(Store::blob(&store.db,&after_hash).unwrap(),b"after");
        let receipt:Option<String>=store.db.query_row(
            "SELECT validation_receipt FROM file_commit_intents WHERE operation_id='edit'",
            [],|r|r.get(0)).unwrap();
        assert!(receipt.is_none());
        let intent=store.load_intent("edit").unwrap();
        assert!(crate::commit_coordinator::resume(&mut store,&intent,&roots).is_err());
        assert_eq!(fs::read(&file).unwrap(),b"before");
        assert_eq!(store.intent_status("edit").unwrap().unwrap()["state"],"conflict");
        store.db.execute("UPDATE meta SET value='999' WHERE key='service_schema_version'",[]).unwrap();
        drop(store);
        assert!(Store::open(&root.join("pf.db")).is_err());
        let db=Connection::open(root.join("pf.db")).unwrap();
        assert_eq!(db.query_row("SELECT value FROM meta WHERE key='service_schema_version'",
            [],|r|r.get::<_,String>(0)).unwrap(),"999");
    }

    #[test]
    fn legacy_tables_migrate_without_losing_rows() {
        let dir=tempfile::tempdir().unwrap();
        let db=Connection::open(dir.path().join("pf.db")).unwrap();
        db.execute_batch("CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,workspace_id TEXT,workspace_alias TEXT,
            root TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',report TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
            CREATE TABLE batches(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT NOT NULL,kind TEXT NOT NULL,summary TEXT,created_at TEXT NOT NULL);
            INSERT INTO projects(id,name,root,created_at,updated_at) VALUES ('old','legacy','root','t','t');").unwrap();
        drop(db);
        let store=Store::open(&dir.path().join("pf.db")).unwrap();
        let row=store.query("store.getProject",&json!({"projectId":"old"})).unwrap();
        assert_eq!(row["name"],"legacy"); assert_eq!(row["subpath"],""); assert!(row["created_by"].is_null());
    }
    #[test]
    fn record_is_atomic_idempotent_and_survives_restart() {
        let (dir,mut store)=open(); project(&mut store);
        let bytes=b"\xef\xbb\xbfhello\r\n\0";
        let h=hash(bytes);
        let p=json!({"operationId":"batch","projectId":"ptest","kind":"create","maid":"Kerr",
            "blobs":[{"hash":h,"base64":STANDARD.encode(bytes)}],
            "nodes":[{"filePath":"a","op":"create","afterHash":h,"added":1}]});
        let result=store.mutate("store.recordBatch",&p).unwrap();
        assert_eq!(store.mutate("store.recordBatch",&p).unwrap(),result);
        let mut other=p.clone(); other["maid"]=json!("Other");
        assert!(store.mutate("store.recordBatch",&other).is_err());
        assert_eq!(store.query("store.getBlob",&json!({"hash":h})).unwrap()["base64"],STANDARD.encode(bytes));
        assert_eq!(store.query("store.getFileState",&json!({"projectId":"ptest","filePath":"missing"})).unwrap(),json!({"known":false}));
        let bad=json!({"operationId":"bad","projectId":"ptest","kind":"edit","nodes":[
            {"filePath":"a","op":"edit","afterHash":h},{"filePath":"b","op":"edit","afterHash":"missing"}]});
        assert!(store.mutate("store.recordBatch",&bad).is_err());
        assert_eq!(store.query("operation.status",&json!({"operationId":"bad"})).unwrap()["state"],"unknown");
        assert_eq!(store.query("store.timeline",&json!({"projectId":"ptest"})).unwrap().as_array().unwrap().len(),1);
        drop(store);
        let mut store=Store::open(&dir.path().join("pf.db")).unwrap();
        assert_eq!(store.mutate("store.recordBatch",&p).unwrap(),result);
        assert_eq!(store.query("operation.status",&json!({"operationId":"batch"})).unwrap()["state"],"committed");
    }
    #[test]
    fn corrupt_snapshots_are_not_returned() {
        let (_dir,store)=open();
        store.db.execute("INSERT INTO blobs VALUES ('bad',1,?)",[vec![1u8,2,3]]).unwrap();
        assert!(store.query("store.getBlob",&json!({"hash":"bad"})).is_err());
        let mut gzip=GzEncoder::new(Vec::new(),Compression::default());
        gzip.write_all(b"too long").unwrap();
        store.db.execute("INSERT INTO blobs VALUES ('wrong',1,?)",[gzip.finish().unwrap()]).unwrap();
        assert!(store.query("store.getBlob",&json!({"hash":"wrong"})).is_err());
    }

    #[test]
    fn read_only_connections_reject_writes_and_share_concurrent_wal_reads() {
        let (_dir,mut store)=open(); project(&mut store);
        let path=store.database_path().to_path_buf();
        let db=Store::open_read_only(&path).unwrap();
        // query_only turns any write into an error, so the pool can never become a writer.
        assert!(db.execute("INSERT INTO meta(key,value) VALUES ('leaked','x')",[]).is_err());
        assert!(db.execute_batch("CREATE TABLE leaked(x)").is_err());
        assert!(db.execute_batch("DELETE FROM projects").is_err());
        assert_eq!(Store::query_with_connection(&db,"store.listProjects",&json!({})).unwrap()
            .as_array().unwrap().len(),1);
        drop(db);
        // WAL readers never take the writer connection: eight readers run alongside it.
        let readers:Vec<_>=(0..8).map(|_| {
            let path=path.clone();
            std::thread::spawn(move|| {
                let db=Store::open_read_only(&path).unwrap();
                for _ in 0..25 {
                    let projects=Store::query_with_connection(&db,"store.listProjects",&json!({"limit":10})).unwrap();
                    assert_eq!(projects.as_array().unwrap().len(),1);
                }
            })
        }).collect();
        for reader in readers { reader.join().unwrap(); }
        assert_eq!(store.query("store.info",&json!({})).unwrap()["singleWriter"],true);
    }

    #[test]
    fn info_reports_single_writer_and_configured_read_budget() {
        let dir=tempfile::tempdir().unwrap();
        assert!(Store::open_with_read_concurrency(&dir.path().join("pf.db"),0).is_err());
        assert!(Store::open_with_read_concurrency(&dir.path().join("pf.db"),17).is_err());
        let store=Store::open_with_read_concurrency(&dir.path().join("pf.db"),9).unwrap();
        let info=store.query("store.info",&json!({})).unwrap();
        assert_eq!(info["singleWriter"],true);
        assert_eq!(info["readOnlyQueryPool"],true);
        assert_eq!(info["maxReadConcurrency"],9);
        // A bare read-only connection cannot learn the process budget from the database.
        assert_eq!(Store::query_with_connection(&store.db,"store.info",&json!({})).unwrap()["maxReadConcurrency"],
            DEFAULT_MAX_READ_CONCURRENCY);
    }

    /// A schema-4 database (both v5 intent columns absent) upgrades in place: legacy rows
    /// survive, both service columns appear, and the foreign-key graph stays clean yet enforced.
    #[test]
    fn schema4_upgrade_adds_v5_columns_without_losing_rows_or_foreign_keys() {
        let (dir,store)=open();
        let path=dir.path().join("pf.db");
        store.db.execute_batch("INSERT INTO projects(id,name,root,created_at,updated_at)
                VALUES ('old','legacy','root','t','t');
            INSERT INTO todos(project_id,seq,title,updated_at) VALUES ('old',1,'keep','t');
            INSERT INTO batches(project_id,kind,created_at) VALUES ('old','edit','t');").unwrap();
        // Reproduce the pre-v5 shape exactly: both intent columns are v5-only additions.
        store.db.execute_batch("ALTER TABLE file_commit_intents DROP COLUMN validation_receipt;
            ALTER TABLE file_commit_intents DROP COLUMN commit_context;
            UPDATE meta SET value='4' WHERE key='service_schema_version';").unwrap();
        // Fixture self-check: the downgrade must be real, otherwise the upgrade could pass vacuously.
        assert_eq!(store.db.query_row("SELECT value FROM meta WHERE key='service_schema_version'",[],|r|r.get::<_,String>(0)).unwrap(),"4");
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM pragma_table_info('file_commit_intents') WHERE name IN ('validation_receipt','commit_context')",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        drop(store);
        let store=Store::open(&path).unwrap();
        assert_eq!(store.query("store.info",&json!({})).unwrap()["serviceSchemaVersion"],5);
        assert_eq!(store.query("store.getProject",&json!({"projectId":"old"})).unwrap()["name"],"legacy");
        let columns=rows(&store.db,"PRAGMA table_info(file_commit_intents)",&[]).unwrap();
        for name in ["validation_receipt","commit_context"] {
            assert!(columns.iter().any(|c| c["name"].as_str()==Some(name)),"missing migrated column {name}");
        }
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM todos WHERE project_id='old'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM batches WHERE project_id='old'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        // The migrated graph still rejects orphans instead of advertising a broken constraint.
        assert!(store.db.execute("INSERT INTO todos(project_id,seq,title,updated_at) VALUES ('ghost',2,'orphan','t')",[]).is_err());
    }

    /// A migration that dies inside its transaction must not half-upgrade: the abort is
    /// injected at the version bump, i.e. after every DDL statement already ran.
    #[test]
    fn aborted_migration_rolls_back_without_half_upgrade_or_lost_rows() {
        let (dir,store)=open();
        let path=dir.path().join("pf.db");
        store.db.execute_batch("INSERT INTO projects(id,name,root,created_at,updated_at)
                VALUES ('old','legacy','root','t','t');
            ALTER TABLE file_commit_intents DROP COLUMN validation_receipt;
            ALTER TABLE file_commit_intents DROP COLUMN commit_context;
            UPDATE meta SET value='4' WHERE key='service_schema_version';
            CREATE TRIGGER fail_upgrade BEFORE INSERT ON meta
                WHEN NEW.key='service_schema_version' AND NEW.value='5'
                BEGIN SELECT RAISE(ABORT,'simulated crash'); END;").unwrap();
        // Fixture self-check: the abort must be staged on a genuine schema-4 shape.
        assert_eq!(store.db.query_row("SELECT value FROM meta WHERE key='service_schema_version'",[],|r|r.get::<_,String>(0)).unwrap(),"4");
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM pragma_table_info('file_commit_intents') WHERE name IN ('validation_receipt','commit_context')",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        drop(store);
        let error=Store::open(&path).err().expect("migration must fail");
        assert!(error.to_string().contains("simulated crash"),"unexpected error: {error}");
        // Rollback restored the v4 shape: version, old row and the still absent v5 columns.
        let db=Connection::open(&path).unwrap();
        assert_eq!(db.query_row("SELECT value FROM meta WHERE key='service_schema_version'",[],|r|r.get::<_,String>(0)).unwrap(),"4");
        assert_eq!(db.query_row("SELECT COUNT(*) FROM projects WHERE id='old'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        assert_eq!(db.query_row("SELECT COUNT(*) FROM pragma_table_info('file_commit_intents') WHERE name IN ('validation_receipt','commit_context')",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        db.execute_batch("DROP TRIGGER fail_upgrade").unwrap();
        drop(db);
        // A retry from scratch completes the very same migration.
        let store=Store::open(&path).unwrap();
        assert_eq!(store.query("store.info",&json!({})).unwrap()["serviceSchemaVersion"],5);
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM pragma_table_info('file_commit_intents') WHERE name IN ('validation_receipt','commit_context')",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        assert_eq!(store.db.query_row("SELECT COUNT(*) FROM projects WHERE id='old'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
    }

    /// WAL snapshots: a reader pinned by an open transaction keeps its snapshot across a
    /// committed write from the single writer, and never takes the writer lock.
    #[test]
    fn wal_readers_only_see_committed_snapshots() {
        let (_dir,mut store)=open(); project(&mut store);
        let path=store.database_path().to_path_buf();
        let reader=Store::open_read_only(&path).unwrap();
        // Pin the WAL snapshot before the writer commits anything.
        reader.execute_batch("BEGIN").unwrap();
        let pinned:i64=reader.query_row("SELECT COUNT(*) FROM projects",[],|r|r.get(0)).unwrap();
        assert_eq!(pinned,1);
        // The single writer commits a second project while that snapshot is still open.
        store.mutate("store.createProject",&json!({"operationId":"create2","projectId":"p2","name":"second","root":"root"})).unwrap();
        assert_eq!(reader.query_row("SELECT COUNT(*) FROM projects",[],|r|r.get::<_,i64>(0)).unwrap(),pinned);
        // A reader opened after the commit starts on the new snapshot and sees it.
        let fresh=Store::open_read_only(&path).unwrap();
        assert_eq!(fresh.query_row("SELECT COUNT(*) FROM projects",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        // Releasing the pinned snapshot moves the same connection onto the committed state.
        reader.execute_batch("COMMIT").unwrap();
        assert_eq!(reader.query_row("SELECT COUNT(*) FROM projects",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        // Readers never take the ownership lock, but a second writer is still rejected.
        assert!(Store::open(&path).is_err());
        drop(fresh); drop(reader); drop(store);
        let store=Store::open(&path).unwrap();
        assert_eq!(store.query("store.listProjects",&json!({})).unwrap().as_array().unwrap().len(),2);
    }

    #[test]
    fn wal_checkpoint_passive_and_truncate_flush_committed_frames() {
        let (_dir, mut store) = open();
        project(&mut store);
        let (busy_p, _log_p, _chk_p) = store.wal_checkpoint_passive().unwrap();
        assert_eq!(busy_p, 0);
        let (busy_t, log_t, chk_t) = store.wal_checkpoint_truncate().unwrap();
        assert_eq!(busy_t, 0);
        assert_eq!(log_t, chk_t);
    }
}