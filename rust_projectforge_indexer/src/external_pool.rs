//! Short-lived, lock-free read-only connection pool for external ProjectForge SQLite ledgers.
//!
//! Physical invariants:
//! - Never acquires or creates `<db>.service.lock` for write ownership; `probe_live_writer`
//!   only performs a microsecond non-blocking shared-lock probe when `<db>.service.lock` exists.
//! - Never touches or derives `<db_stem>.index.db`.
//! - Every SQLite connection enforces `PRAGMA query_only = ON` immediately upon open.
//! - Idle connections expire after `IDLE_TTL` (5s) so external WAL/SHM files can be cleanly
//!   checkpointed and truncated when external MCP processes exit.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};

use crate::storage::{Result, Store};

const IDLE_TTL: Duration = Duration::from_secs(5);
const MAX_IDLE_PER_BUCKET: usize = 2;
const MAX_MOUNTED_BUCKETS: usize = 12;
const BUSY_TIMEOUT: Duration = Duration::from_millis(1500);

const ALLOWED_EXTERNAL_READ_METHODS: &[&str] = &[
    "store.info",
    "store.watermark",
    "store.getProject",
    "store.listProjects",
    "store.listProjectSummaries",
    "store.listWorkTopics",
    "store.listTodos",
    "store.getFileState",
    "store.getNode",
    "store.getBatch",
    "store.getBatchNodes",
    "store.getBatchNodesBulk",
    "store.timeline",
    "store.projectStats",
    "store.contributors",
    "store.changedFiles",
    "store.lastBatch",
    "store.nodesAfter",
    "store.fileHashAt",
    "store.getTodoBySeq",
    "store.searchNodes",
    "store.findNodesByAfterHash",
    "store.nodeDiffSymbols",
    "store.snapshotExports",
    "store.exportSnapshot",
    "store.getBlob",
    "store.diffBlobs",
];

struct IdleConn {
    conn: Connection,
    parked_at: Instant,
}

struct LedgerBucket {
    idle: Vec<IdleConn>,
    last_used: Instant,
}

pub struct ExternalLedgerPool {
    primary_db: PathBuf,
    buckets: Mutex<HashMap<PathBuf, LedgerBucket>>,
}

pub fn canonicalize_external_db_path(raw: &str) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\0') {
        return Err("invalid external database path".into());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("external database path must be absolute".into());
    }
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("external database inaccessible ({trimmed}): {e}"))?;
    if !meta.is_file() {
        return Err("external database path is not a regular file".into());
    }
    Ok(path.canonicalize()?)
}

fn normalize_compare_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let stripped = raw.strip_prefix("//?/").unwrap_or(&raw);
    if cfg!(windows) {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

pub fn is_same_db_path(a: &Path, b: &Path) -> bool {
    normalize_compare_key(a) == normalize_compare_key(b)
}

/// Non-blocking probe of `<db>.service.lock` to detect whether an external writer process
/// currently holds exclusive ownership. Never creates the lock file and never blocks.
pub fn probe_live_writer(canonical_db_path: &Path) -> bool {
    let lock_path = canonical_db_path.with_extension("service.lock");
    if !lock_path.is_file() {
        return false;
    }
    let Ok(file) = OpenOptions::new().read(true).open(&lock_path) else {
        return false;
    };
    match file.try_lock_shared() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(_) => true,
    }
}

fn verify_projectforge_ledger_schema(conn: &Connection) -> Result<(String, Option<String>)> {
    for required_table in ["meta", "projects", "batches", "nodes", "blobs"] {
        let present: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [required_table],
            |r| r.get(0),
        )?;
        if !present {
            return Err(format!(
                "not a valid ProjectForge database (missing table '{required_table}')"
            )
            .into());
        }
    }
    let schema_version: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(sv) = schema_version else {
        return Err("not a valid ProjectForge database (missing schema_version)".into());
    };
    if !matches!(sv.as_str(), "1" | "2") {
        return Err(format!("unsupported external ledger schema_version: {sv}").into());
    }
    let service_sv: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key='service_schema_version'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok((sv, service_sv))
}

/// Opens a strictly query-only SQLite connection to an external ProjectForge database.
/// Prefers `READ_WRITE | NO_MUTEX` + `PRAGMA query_only = ON` so SQLite WAL can map `-shm`
/// cleanly even right after an external process truncated `-wal`; falls back to `READ_ONLY`
/// when the filesystem or ACL is read-only.
pub fn open_external_observer(canonical_db_path: &Path) -> Result<(Connection, String, Option<String>)> {
    let rw_flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(canonical_db_path, rw_flags) {
        Ok(c) => c,
        Err(_) => Connection::open_with_flags(canonical_db_path, ro_flags)?,
    };
    conn.busy_timeout(BUSY_TIMEOUT)?;
    conn.pragma_update(None, "query_only", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    let query_only: i64 = conn.query_row("PRAGMA query_only", [], |r| r.get(0))?;
    if query_only != 1 {
        return Err("failed to enforce PRAGMA query_only=ON on external database".into());
    }
    let (sv, ssv) = verify_projectforge_ledger_schema(&conn)?;
    Ok((conn, sv, ssv))
}

impl ExternalLedgerPool {
    pub fn new(primary_db: PathBuf) -> Self {
        Self {
            primary_db,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn sweep_expired(&self) -> usize {
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_locked(&mut guard)
    }

    fn sweep_locked(map: &mut HashMap<PathBuf, LedgerBucket>) -> usize {
        let now = Instant::now();
        let mut dropped = 0usize;
        map.retain(|_, bucket| {
            let before = bucket.idle.len();
            bucket.idle.retain(|item| now.duration_since(item.parked_at) < IDLE_TTL);
            dropped += before.saturating_sub(bucket.idle.len());
            !bucket.idle.is_empty() || now.duration_since(bucket.last_used) < IDLE_TTL
        });
        dropped
    }

    fn take_idle(&self, canonical: &Path) -> Option<Connection> {
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_locked(&mut guard);
        let bucket = guard.get_mut(canonical)?;
        bucket.last_used = Instant::now();
        let now = Instant::now();
        while let Some(item) = bucket.idle.pop() {
            if now.duration_since(item.parked_at) < IDLE_TTL {
                return Some(item.conn);
            }
        }
        None
    }

    fn recycle(&self, canonical: PathBuf, conn: Connection) {
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_locked(&mut guard);
        if !guard.contains_key(&canonical) && guard.len() >= MAX_MOUNTED_BUCKETS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, b)| b.last_used)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
        }
        let now = Instant::now();
        let bucket = guard.entry(canonical).or_insert_with(|| LedgerBucket {
            idle: Vec::new(),
            last_used: now,
        });
        bucket.last_used = now;
        if bucket.idle.len() < MAX_IDLE_PER_BUCKET {
            bucket.idle.push(IdleConn {
                conn,
                parked_at: now,
            });
        }
    }

    pub fn evict(&self, raw_path: Option<&str>) -> Result<Value> {
        let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        let mut dropped = 0usize;
        if let Some(raw) = raw_path.filter(|s| !s.trim().is_empty()) {
            if let Ok(canonical) = canonicalize_external_db_path(raw) {
                if let Some(bucket) = guard.remove(&canonical) {
                    dropped += bucket.idle.len();
                }
            }
        } else {
            for (_, bucket) in guard.drain() {
                dropped += bucket.idle.len();
            }
        }
        Ok(json!({ "evictedConnections": dropped }))
    }

    pub fn inspect(&self, raw_path: &str) -> Result<Value> {
        let canonical = canonicalize_external_db_path(raw_path)?;
        if is_same_db_path(&canonical, &self.primary_db) {
            return Err("cannot mount primary authority database as an external observer".into());
        }
        let live_writer = probe_live_writer(&canonical);
        let (conn, schema_version, service_schema_version) = open_external_observer(&canonical)?;
        let watermark = Store::query_with_connection(&conn, "store.watermark", &json!({}))?;
        self.recycle(canonical.clone(), conn);
        Ok(json!({
            "valid": true,
            "canonicalPath": canonical.to_string_lossy(),
            "liveWriter": live_writer,
            "schemaVersion": schema_version,
            "serviceSchemaVersion": service_schema_version,
            "watermark": watermark,
        }))
    }

    pub fn with_connection<T>(
        &self,
        raw_path: &str,
        f: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let canonical = canonicalize_external_db_path(raw_path)?;
        if is_same_db_path(&canonical, &self.primary_db) {
            return Err("use primary store methods for the primary authority database".into());
        }
        let conn = match self.take_idle(&canonical) {
            Some(c) => c,
            None => open_external_observer(&canonical)?.0,
        };
        let outcome = f(&conn);
        if outcome.is_ok() {
            self.recycle(canonical, conn);
        }
        outcome
    }

    pub fn query(&self, raw_path: &str, query_method: &str, query_params: &Value) -> Result<Value> {
        if !ALLOWED_EXTERNAL_READ_METHODS.contains(&query_method) {
            return Err(format!("disallowed external read method: {query_method}").into());
        }
        self.with_connection(raw_path, |conn| {
            Store::query_with_connection(conn, query_method, query_params)
        })
    }
}
