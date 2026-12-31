//! SQLite schema v6, database lifecycle, WAL connection pool, and core storage structs.

use std::{
    collections::HashMap,
    fs,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result};
use parking_lot::{Mutex, RwLock};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use tokio::sync::{broadcast, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use super::{
    visibility::is_hub_allowed_group_mode,
    watermark::{meta_optional_i64, now_ms},
};
use crate::config::SCHEMA_VERSION;

const HUB_READ_POOL_SIZE: usize = 10;
const HUB_BULK_READ_CONCURRENCY: usize = 4;
const HUB_SEQ_BROADCAST_CAPACITY: usize = 256;

const SCHEMA_V6: &str = r#"
CREATE TABLE IF NOT EXISTS owners (
    owner_type TEXT NOT NULL CHECK(owner_type IN ('agent', 'group')),
    owner_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    config_path TEXT NOT NULL,
    owner_mode TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    change_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (owner_type, owner_id)
);

CREATE TABLE IF NOT EXISTS avatars (
    owner_type TEXT NOT NULL CHECK(owner_type IN ('agent', 'group', 'user')),
    owner_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    hash TEXT NOT NULL,
    mtime_ms REAL NOT NULL DEFAULT 0,
    file_size INTEGER NOT NULL DEFAULT 0,
    change_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    PRIMARY KEY (owner_type, owner_id)
);

CREATE TABLE IF NOT EXISTS topics (
    topic_row_id INTEGER PRIMARY KEY,
    owner_type TEXT NOT NULL CHECK(owner_type IN ('agent', 'group')),
    owner_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    display_name TEXT,
    created_at INTEGER,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    source_path TEXT NOT NULL,
    source_mtime_ns INTEGER NOT NULL DEFAULT 0,
    source_size INTEGER NOT NULL DEFAULT 0,
    source_hash BLOB,
    content_revision INTEGER NOT NULL DEFAULT 0,
    indexed_revision INTEGER NOT NULL DEFAULT 0,
    change_seq INTEGER NOT NULL DEFAULT 0,
    msg_change_seq INTEGER NOT NULL DEFAULT 0,
    history_reset_seq INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    hub_message_count INTEGER NOT NULL DEFAULT 0,
    last_message_at INTEGER NOT NULL DEFAULT 0,
    is_sidechat INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE (owner_type, owner_id, topic_id),
    FOREIGN KEY (owner_type, owner_id)
        REFERENCES owners(owner_type, owner_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS messages (
    row_id INTEGER PRIMARY KEY,
    topic_row_id INTEGER NOT NULL REFERENCES topics(topic_row_id) ON DELETE CASCADE,
    msg_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    hub_visible INTEGER NOT NULL DEFAULT 1,
    hub_ordinal INTEGER,
    role TEXT NOT NULL,
    speaker_name TEXT,
    speaker_agent_id TEXT,
    content TEXT NOT NULL,
    timestamp INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    finish_reason TEXT,
    raw_hash BLOB NOT NULL,
    content_hash BLOB,
    extra_json TEXT,
    change_seq INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    UNIQUE (topic_row_id, msg_id)
);

CREATE INDEX IF NOT EXISTS idx_owners_change_seq
ON owners(change_seq);

CREATE INDEX IF NOT EXISTS idx_topics_change_seq
ON topics(change_seq);

CREATE INDEX IF NOT EXISTS idx_topics_source_path
ON topics(source_path);

CREATE INDEX IF NOT EXISTS idx_avatars_change_seq
ON avatars(change_seq);

CREATE INDEX IF NOT EXISTS idx_messages_topic_ordinal
ON messages(topic_row_id, ordinal);

CREATE INDEX IF NOT EXISTS idx_messages_topic_hub_ordinal
ON messages(topic_row_id, hub_ordinal)
WHERE deleted_at IS NULL AND hub_visible = 1;

CREATE INDEX IF NOT EXISTS idx_messages_topic_change_seq
ON messages(topic_row_id, change_seq);

CREATE INDEX IF NOT EXISTS idx_messages_visible_timestamp
ON messages(timestamp DESC, topic_row_id DESC, msg_id DESC)
WHERE deleted_at IS NULL AND hub_visible = 1;

CREATE TABLE IF NOT EXISTS service_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"#;

#[derive(Debug, Clone)]
pub struct AvatarSourceState {
    pub file_path: PathBuf,
    pub hash: String,
    pub mtime_ms: f64,
    pub file_size: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct IngestCommit {
    pub topic_row_id: i64,
    pub revision: i64,
    pub changed: bool,
    pub search_update: SearchUpdate,
    pub message_count: usize,
    pub hub_message_count: usize,
    pub msg_change_seq: u64,
    pub history_reset_seq: u64,
}

#[derive(Debug, Clone)]
pub enum SearchUpdate {
    None,
    Delta {
        upserted_row_ids: Vec<i64>,
        deleted_row_ids: Vec<i64>,
    },
    RewriteTopic,
}

impl SearchUpdate {
    pub(crate) fn for_revision_gap(content_revision: i64, indexed_revision: i64) -> Self {
        if content_revision > indexed_revision {
            Self::RewriteTopic
        } else {
            Self::None
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DatabaseStartupState {
    pub database_existed: bool,
    pub previous_clean_shutdown: bool,
    pub schema_migrated: bool,
    pub integrity_checked: bool,
}

impl DatabaseStartupState {
    pub fn requires_startup_reconcile(self) -> bool {
        !self.database_existed || !self.previous_clean_shutdown || self.schema_migrated
    }
}

#[derive(Clone)]
struct ReadPool {
    path: PathBuf,
    connections: Arc<Mutex<Vec<Connection>>>,
    semaphore: Arc<Semaphore>,
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> Result<Self> {
        let mut connections = Vec::with_capacity(size);
        for _ in 0..size {
            connections.push(open_read_only_connection(path)?);
        }
        Ok(Self {
            path: path.to_path_buf(),
            connections: Arc::new(Mutex::new(connections)),
            semaphore: Arc::new(Semaphore::new(size)),
        })
    }

    async fn acquire(&self) -> Result<ReadConnectionGuard> {
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .context("read pool semaphore closed")?;
        let connection = match self.connections.lock().pop() {
            Some(connection) => connection,
            None => open_read_only_connection(&self.path)?,
        };
        Ok(ReadConnectionGuard {
            connection: Some(connection),
            pool: self.connections.clone(),
            _permit: permit,
        })
    }

    /// Synchronous read-only checkout for non-async repository queries:
    /// prefers a pooled connection, falling back to an ephemeral WAL reader
    /// if all async permits are temporarily in flight so readers never contend
    /// on the single SQLite write lock.
    fn acquire_sync(&self) -> Result<SyncReadConn> {
        if let Ok(permit) = self.semaphore.clone().try_acquire_owned() {
            let connection = match self.connections.lock().pop() {
                Some(connection) => connection,
                None => open_read_only_connection(&self.path)?,
            };
            return Ok(SyncReadConn::Pooled(ReadConnectionGuard {
                connection: Some(connection),
                pool: self.connections.clone(),
                _permit: permit,
            }));
        }
        Ok(SyncReadConn::Ephemeral(open_read_only_connection(
            &self.path,
        )?))
    }

    #[cfg(test)]
    fn try_acquire(&self) -> Result<ReadConnectionGuard> {
        let permit = self
            .semaphore
            .clone()
            .try_acquire_owned()
            .context("read pool is exhausted")?;
        let connection = match self.connections.lock().pop() {
            Some(connection) => connection,
            None => open_read_only_connection(&self.path)?,
        };
        Ok(ReadConnectionGuard {
            connection: Some(connection),
            pool: self.connections.clone(),
            _permit: permit,
        })
    }
}

pub(crate) enum SyncReadConn {
    Pooled(ReadConnectionGuard),
    Ephemeral(Connection),
}

impl Deref for SyncReadConn {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Pooled(guard) => guard,
            Self::Ephemeral(conn) => conn,
        }
    }
}

impl DerefMut for SyncReadConn {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Self::Pooled(guard) => guard,
            Self::Ephemeral(conn) => conn,
        }
    }
}

fn open_read_only_connection(path: &Path) -> Result<Connection> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("failed to open read-only database {}", path.display()))?;
    connection.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;",
    )?;
    Ok(connection)
}

fn open_writable_connection(path: &Path, fresh_page_size: bool) -> Result<Connection> {
    let connection = Connection::open(path)
        .with_context(|| format!("failed to open database {}", path.display()))?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    if fresh_page_size {
        connection.execute_batch("PRAGMA page_size=8192;")?;
    }
    connection.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA foreign_keys=ON;
         PRAGMA temp_store=MEMORY;",
    )?;
    Ok(connection)
}

fn remove_sqlite_files(path: &Path) -> Result<()> {
    for candidate in [
        path.to_path_buf(),
        PathBuf::from(format!("{}-wal", path.display())),
        PathBuf::from(format!("{}-shm", path.display())),
    ] {
        match fs::remove_file(&candidate) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("failed to remove stale mirror file {}", candidate.display())
                });
            }
        }
    }
    Ok(())
}

pub struct ReadConnectionGuard {
    connection: Option<Connection>,
    pool: Arc<Mutex<Vec<Connection>>>,
    _permit: OwnedSemaphorePermit,
}

impl Deref for ReadConnectionGuard {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.connection
            .as_ref()
            .expect("pooled read connection is present")
    }
}

impl DerefMut for ReadConnectionGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.connection
            .as_mut()
            .expect("pooled read connection is present")
    }
}

impl Drop for ReadConnectionGuard {
    fn drop(&mut self) {
        if let Some(connection) = self.connection.take() {
            if !connection.is_autocommit() {
                let _ = connection.execute_batch("ROLLBACK;");
            }
            self.pool.lock().push(connection);
        }
    }
}

pub struct BulkReadConnectionGuard {
    connection: Connection,
    _permit: OwnedSemaphorePermit,
}

impl Deref for BulkReadConnectionGuard {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        &self.connection
    }
}

impl DerefMut for BulkReadConnectionGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.connection
    }
}

#[derive(Clone)]
pub struct Database {
    pub(crate) connection: Arc<Mutex<Connection>>,
    read_pool: ReadPool,
    bulk_semaphore: Arc<Semaphore>,
    seq_tx: broadcast::Sender<u64>,
    hub_epoch: Arc<str>,
    group_allow_cache: Arc<RwLock<HashMap<String, bool>>>,
    path: PathBuf,
    startup_state: DatabaseStartupState,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).with_context(|| {
                format!("failed to create database directory {}", parent.display())
            })?;
        }

        let database_existed = path.exists();
        let (connection, mut startup_state, hub_epoch) =
            match Self::open_and_migrate(path, database_existed) {
                Ok(result) => result,
                Err(error) => {
                    if path.exists() {
                        let isolated = path.with_extension(format!("corrupt.{}.sqlite3", now_ms()));
                        fs::rename(path, &isolated).with_context(|| {
                            format!(
                                "database failed to open and could not be isolated at {}",
                                isolated.display()
                            )
                        })?;
                        for suffix in ["-wal", "-shm"] {
                            let mut companion = path.as_os_str().to_os_string();
                            companion.push(suffix);
                            let companion_path = PathBuf::from(companion);
                            if companion_path.exists() {
                                let mut isolated_companion = isolated.as_os_str().to_os_string();
                                isolated_companion.push(suffix);
                                if let Err(rename_err) =
                                    fs::rename(&companion_path, PathBuf::from(isolated_companion))
                                {
                                    if let Err(remove_err) = fs::remove_file(&companion_path) {
                                        tracing::warn!(
                                            path = %companion_path.display(),
                                            rename_error = ?rename_err,
                                            remove_error = ?remove_err,
                                            "failed to isolate or remove companion WAL/SHM file"
                                        );
                                    }
                                }
                            }
                        }
                        tracing::error!(
                            error = ?error,
                            isolated_path = %isolated.display(),
                            "isolated unusable chat database"
                        );
                        Self::open_and_migrate(path, false)?
                    } else {
                        return Err(error);
                    }
                }
            };
        startup_state.database_existed = database_existed && !startup_state.schema_migrated;
        let initial_group_cache = load_initial_group_allow_cache(&connection)?;
        let read_pool = ReadPool::open(path, HUB_READ_POOL_SIZE)?;
        let (seq_tx, _) = broadcast::channel(HUB_SEQ_BROADCAST_CAPACITY);

        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
            read_pool,
            bulk_semaphore: Arc::new(Semaphore::new(HUB_BULK_READ_CONCURRENCY)),
            seq_tx,
            hub_epoch: Arc::from(hub_epoch),
            group_allow_cache: Arc::new(RwLock::new(initial_group_cache)),
            path: path.to_path_buf(),
            startup_state,
        })
    }

    pub async fn acquire_read_conn(&self) -> Result<ReadConnectionGuard> {
        self.read_pool.acquire().await
    }

    pub(crate) fn acquire_read_conn_sync(&self) -> Result<SyncReadConn> {
        self.read_pool.acquire_sync()
    }

    pub async fn acquire_bulk_read_conn(&self) -> Result<BulkReadConnectionGuard> {
        let permit = self
            .bulk_semaphore
            .clone()
            .acquire_owned()
            .await
            .context("bulk read semaphore closed")?;
        let path = self.path.clone();
        let connection = tokio::task::spawn_blocking(move || open_read_only_connection(&path))
            .await
            .context("failed to open dedicated bulk read connection")??;
        Ok(BulkReadConnectionGuard {
            connection,
            _permit: permit,
        })
    }

    #[cfg(test)]
    pub(crate) fn try_acquire_read_conn(&self) -> Result<ReadConnectionGuard> {
        self.read_pool.try_acquire()
    }

    pub fn subscribe_seq(&self) -> broadcast::Receiver<u64> {
        self.seq_tx.subscribe()
    }

    #[cfg(test)]
    pub(crate) fn current_hub_seq(&self) -> u64 {
        self.latest_seq().unwrap_or(0)
    }

    pub fn latest_seq(&self) -> Result<u64> {
        let connection = self.acquire_read_conn_sync()?;
        Ok(meta_optional_i64(&connection, "hub_seq")?
            .and_then(|v| u64::try_from(v).ok())
            .unwrap_or(0))
    }

    #[inline]
    pub(crate) fn is_hub_allowed_group_cached(&self, owner_id: &str) -> Option<bool> {
        self.group_allow_cache.read().get(owner_id).copied()
    }

    pub(crate) fn set_cached_group_allowed(&self, owner_id: &str, allowed: bool) {
        self.group_allow_cache
            .write()
            .insert(owner_id.to_string(), allowed);
    }

    pub(crate) fn warm_group_allow_cache_from_disk(&self, groups_dir: &Path) {
        let Ok(entries) = fs::read_dir(groups_dir) else {
            return;
        };
        let mut updates: Vec<(String, bool)> = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let owner_id = entry.file_name().to_string_lossy().to_string();
            if !vcp_hub_contract::is_valid_path_segment(&owner_id) {
                continue;
            }
            if self.group_allow_cache.read().contains_key(&owner_id) {
                continue;
            }
            let config_path = entry.path().join("config.json");
            let allowed = fs::read(&config_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                .is_some_and(|root| {
                    vcp_hub_contract::is_allowed_group_mode(
                        root.get("mode").and_then(serde_json::Value::as_str),
                    )
                });
            updates.push((owner_id, allowed));
        }
        if !updates.is_empty() {
            let mut guard = self.group_allow_cache.write();
            for (owner_id, allowed) in updates {
                guard.entry(owner_id).or_insert(allowed);
            }
        }
    }

    pub fn hub_epoch(&self) -> &str {
        &self.hub_epoch
    }

    pub(crate) fn publish_seq(&self, seq: Option<u64>) {
        if let Some(seq) = seq {
            let _ = self.seq_tx.send(seq);
        }
    }

    fn open_and_migrate(
        path: &Path,
        database_existed: bool,
    ) -> Result<(Connection, DatabaseStartupState, String)> {
        let mut connection = open_writable_connection(path, !database_existed)?;

        let has_service_meta = connection.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM sqlite_master
                WHERE type='table' AND name='service_meta'
             )",
            [],
            |row| row.get::<_, bool>(0),
        )?;
        let stored_schema = if has_service_meta {
            connection
                .query_row(
                    "SELECT value FROM service_meta WHERE key='schema_version'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .and_then(|value| value.parse::<u32>().ok())
        } else {
            None
        };
        anyhow::ensure!(
            stored_schema.is_none_or(|version| version <= SCHEMA_VERSION),
            "database schema {} is newer than runtime schema {SCHEMA_VERSION}",
            stored_schema.unwrap_or_default()
        );

        let schema_migrated = stored_schema != Some(SCHEMA_VERSION);
        let (previous_clean_shutdown, integrity_checked) = if schema_migrated {
            if database_existed {
                tracing::info!(
                    old_schema = ?stored_schema,
                    new_schema = SCHEMA_VERSION,
                    database = %path.display(),
                    "rebuilding disposable chat mirror for clean schema"
                );
                drop(connection);
                remove_sqlite_files(path)?;
                connection = open_writable_connection(path, true)?;
            }
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(SCHEMA_V6)?;
            transaction.execute(
                "INSERT INTO service_meta(key, value) VALUES('schema_version', ?1)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [SCHEMA_VERSION.to_string()],
            )?;
            transaction.execute(
                "INSERT INTO service_meta(key, value) VALUES
                 ('global_content_revision', '0'),
                 ('clean_shutdown', '0'),
                 ('hub_epoch', ?1),
                 ('hub_seq', '0')
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [Uuid::new_v4().to_string()],
            )?;
            transaction.commit()?;
            (false, false)
        } else {
            let previous_clean_shutdown =
                meta_optional_i64(&connection, "clean_shutdown")? == Some(1);
            let integrity_checked = !previous_clean_shutdown;
            if integrity_checked {
                crate::startup::progress("integrity_check");
                let integrity_started = std::time::Instant::now();
                let integrity: String =
                    connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
                if integrity != "ok" {
                    anyhow::bail!("SQLite quick_check failed: {integrity}");
                }
                tracing::info!(
                    elapsed_ms = integrity_started.elapsed().as_millis(),
                    "startup integrity check completed"
                );
                crate::startup::progress("integrity_complete");
            }
            (previous_clean_shutdown, integrity_checked)
        };

        // Ensure hub watermark keys exist on every open.
        connection.execute(
            "INSERT OR IGNORE INTO service_meta(key, value) VALUES('hub_epoch', ?1)",
            [Uuid::new_v4().to_string()],
        )?;
        connection.execute(
            "INSERT OR IGNORE INTO service_meta(key, value) VALUES('hub_seq', '0')",
            [],
        )?;
        let hub_epoch: String = connection.query_row(
            "SELECT value FROM service_meta WHERE key='hub_epoch'",
            [],
            |row| row.get(0),
        )?;

        // Mark the currently running generation as unclean before publishing
        // readiness. Graceful shutdown is the only path that changes it to 1.
        connection.execute(
            "INSERT INTO service_meta(key, value) VALUES('clean_shutdown', '0')
             ON CONFLICT(key) DO UPDATE SET value='0'",
            [],
        )?;

        Ok((
            connection,
            DatabaseStartupState {
                database_existed,
                previous_clean_shutdown,
                schema_migrated,
                integrity_checked,
            },
            hub_epoch,
        ))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn startup_state(&self) -> DatabaseStartupState {
        self.startup_state
    }

    pub fn mark_clean_shutdown(&self) -> Result<()> {
        let connection = self.connection.lock();
        connection.execute(
            "INSERT INTO service_meta(key, value) VALUES('clean_shutdown', '1')
             ON CONFLICT(key) DO UPDATE SET value='1'",
            [],
        )?;
        Ok(())
    }

    pub fn checkpoint(&self) -> Result<()> {
        let connection = self.connection.lock();
        connection.execute_batch("PRAGMA wal_checkpoint(PASSIVE);")?;
        Ok(())
    }
}

fn load_initial_group_allow_cache(connection: &Connection) -> Result<HashMap<String, bool>> {
    let mut stmt = connection.prepare(
        "SELECT owner_id, owner_mode, deleted_at
         FROM owners
         WHERE owner_type = 'group'",
    )?;
    let rows = stmt.query_map([], |row| {
        let owner_id: String = row.get(0)?;
        let owner_mode: String = row.get(1)?;
        let deleted_at: Option<i64> = row.get(2)?;
        Ok((
            owner_id,
            deleted_at.is_none() && is_hub_allowed_group_mode(&owner_mode),
        ))
    })?;
    rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
}
