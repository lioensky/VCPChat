//! Read-only repository queries for Search, Identity, Watcher, and LiveAll views.
//! All queries run through `ReadPool` (never acquiring the single SQLite write connection lock).

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use super::{
    catalog_repo::{parse_avatar_owner_type, parse_owner_type},
    schema::{AvatarSourceState, Database},
    visibility::is_hub_allowed_group_mode,
};
use crate::domain::{
    AvatarKey, ExistingMessageSnapshot, MessageView, OwnerKey, OwnerType, TopicDefinition,
    TopicKey, TopicSource, TopicSourceFingerprint,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TopicWatermarkState {
    pub topic_row_id: i64,
    pub content_revision: i64,
    pub indexed_revision: i64,
    pub msg_change_seq: u64,
    pub history_reset_seq: u64,
    pub hub_message_count: usize,
    pub message_count: usize,
}

impl Database {
    pub fn live_topic_source_by_path(&self, source_path: &Path) -> Result<Option<TopicSource>> {
        let connection = self.acquire_read_conn_sync()?;
        let source_path_text = source_path.to_string_lossy();
        connection
            .query_row(
                "SELECT t.owner_type, t.owner_id, t.topic_id
                 FROM topics t
                 JOIN owners o
                   ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
                 WHERE t.source_path=?1
                   AND t.deleted_at IS NULL AND t.is_archived=0 AND o.deleted_at IS NULL",
                [source_path_text.as_ref()],
                |row| {
                    Ok(TopicSource {
                        key: TopicKey {
                            owner_type: parse_owner_type(row.get::<_, String>(0)?),
                            owner_id: row.get(1)?,
                            topic_id: row.get(2)?,
                        },
                        source_path: source_path.to_path_buf(),
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn topic_source_fingerprint_by_path(
        &self,
        source_path: &Path,
    ) -> Result<Option<TopicSourceFingerprint>> {
        let connection = self.acquire_read_conn_sync()?;
        let source_path_text = source_path.to_string_lossy();
        connection
            .query_row(
                "SELECT t.topic_row_id, t.source_mtime_ns, t.source_size, t.source_hash
                 FROM topics t
                 JOIN owners o
                   ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
                 WHERE t.source_path=?1
                   AND t.deleted_at IS NULL AND t.is_archived=0 AND o.deleted_at IS NULL",
                [source_path_text.as_ref()],
                row_to_source_fingerprint,
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn topic_source_fingerprint(
        &self,
        key: &TopicKey,
    ) -> Result<Option<TopicSourceFingerprint>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT topic_row_id, source_mtime_ns, source_size, source_hash
                 FROM topics
                 WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3
                   AND deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id, key.topic_id],
                row_to_source_fingerprint,
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn avatar_source_states(&self) -> Result<HashMap<AvatarKey, AvatarSourceState>> {
        let connection = self.acquire_read_conn_sync()?;
        let mut statement = connection.prepare(
            "SELECT owner_type, owner_id, file_path, hash, mtime_ms, file_size, deleted_at
             FROM avatars",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                AvatarKey {
                    owner_type: parse_avatar_owner_type(row.get::<_, String>(0)?),
                    owner_id: row.get(1)?,
                },
                AvatarSourceState {
                    file_path: PathBuf::from(row.get::<_, String>(2)?),
                    hash: row.get(3)?,
                    mtime_ms: row.get(4)?,
                    file_size: row.get(5)?,
                    deleted_at: row.get(6)?,
                },
            ))
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    pub(crate) fn avatar_source_state(&self, key: &AvatarKey) -> Result<Option<AvatarSourceState>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT file_path, hash, mtime_ms, file_size, deleted_at
                 FROM avatars
                 WHERE owner_type=?1 AND owner_id=?2",
                params![key.owner_type.as_str(), key.owner_id],
                |row| {
                    Ok(AvatarSourceState {
                        file_path: PathBuf::from(row.get::<_, String>(0)?),
                        hash: row.get(1)?,
                        mtime_ms: row.get(2)?,
                        file_size: row.get(3)?,
                        deleted_at: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub(crate) fn archived_topic_ids_for_owner(&self, key: &OwnerKey) -> Result<HashSet<String>> {
        let connection = self.acquire_read_conn_sync()?;
        let mut statement = connection.prepare(
            "SELECT topic_id
             FROM topics
             WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL AND is_archived != 0",
        )?;
        let rows = statement.query_map(params![key.owner_type.as_str(), key.owner_id], |row| {
            row.get::<_, String>(0)
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    pub(crate) fn existing_message_snapshots(
        &self,
        key: &TopicKey,
    ) -> Result<Vec<ExistingMessageSnapshot>> {
        let connection = self.acquire_read_conn_sync()?;
        let topic_row_id: Option<i64> = connection
            .query_row(
                "SELECT topic_row_id FROM topics
                 WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3 AND deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id, key.topic_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(topic_row_id) = topic_row_id else {
            return Ok(Vec::new());
        };
        let mut statement = connection.prepare(
            "SELECT msg_id, hub_visible, raw_hash
             FROM messages
             WHERE topic_row_id=?1 AND deleted_at IS NULL
             ORDER BY ordinal ASC",
        )?;
        let rows = statement.query_map([topic_row_id], |row| {
            let raw_hash_vec: Vec<u8> = row.get(2)?;
            let raw_hash = <[u8; 32]>::try_from(raw_hash_vec.as_slice()).unwrap_or([0u8; 32]);
            Ok(ExistingMessageSnapshot {
                msg_id: row.get(0)?,
                hub_visible: row.get::<_, i64>(1)? != 0,
                raw_hash,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    pub(crate) fn question_watermark(
        &self,
        key: &TopicKey,
        msg_id: &str,
    ) -> Result<Option<(u64, u64, i64, i64)>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT t.history_reset_seq, t.msg_change_seq, t.hub_message_count, m.hub_ordinal
                 FROM topics t
                 INNER JOIN messages m ON m.topic_row_id = t.topic_row_id
                 WHERE t.owner_type=?1 AND t.owner_id=?2 AND t.topic_id=?3 AND m.msg_id=?4
                   AND m.deleted_at IS NULL AND m.hub_visible = 1 AND m.hub_ordinal IS NOT NULL
                   AND t.deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id, key.topic_id, msg_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?.max(0) as u64,
                        row.get::<_, i64>(1)?.max(0) as u64,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn topic_revision_state(&self, topic_row_id: i64) -> Result<Option<(i64, i64)>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT content_revision, indexed_revision FROM topics
                 WHERE topic_row_id=?1",
                [topic_row_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Reads watermark counters for a live topic in a single read-pool query.
    pub fn topic_watermark_state(&self, key: &TopicKey) -> Result<Option<TopicWatermarkState>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT topic_row_id, content_revision, indexed_revision, msg_change_seq,
                        history_reset_seq, hub_message_count, message_count
                 FROM topics
                 WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3 AND deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id, key.topic_id],
                |row| {
                    Ok(TopicWatermarkState {
                        topic_row_id: row.get::<_, i64>(0)?,
                        content_revision: row.get::<_, i64>(1)?,
                        indexed_revision: row.get::<_, i64>(2)?,
                        msg_change_seq: row.get::<_, i64>(3)?.max(0) as u64,
                        history_reset_seq: row.get::<_, i64>(4)?.max(0) as u64,
                        hub_message_count: row.get::<_, i64>(5)?.max(0) as usize,
                        message_count: row.get::<_, i64>(6)?.max(0) as usize,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn has_topics_needing_index(&self) -> Result<bool> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM topics WHERE content_revision > indexed_revision)",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }

    pub fn topics_needing_index(&self) -> Result<Vec<(i64, TopicKey, i64, bool)>> {
        let connection = self.acquire_read_conn_sync()?;
        let mut statement = connection.prepare(
            "SELECT t.topic_row_id, t.owner_type, t.owner_id, t.topic_id,
                    t.content_revision,
                    (t.deleted_at IS NOT NULL OR o.deleted_at IS NOT NULL) AS is_deleted
             FROM topics t
             JOIN owners o ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
             WHERE t.content_revision > t.indexed_revision",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get(0)?,
                TopicKey {
                    owner_type: parse_owner_type(row.get::<_, String>(1)?),
                    owner_id: row.get(2)?,
                    topic_id: row.get(3)?,
                },
                row.get(4)?,
                row.get::<_, i64>(5)? != 0,
            ))
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    pub fn all_active_topic_revisions(&self) -> Result<Vec<(i64, TopicKey, i64)>> {
        let connection = self.acquire_read_conn_sync()?;
        let mut statement = connection.prepare(
            "SELECT t.topic_row_id, t.owner_type, t.owner_id, t.topic_id, t.content_revision
             FROM topics t
             JOIN owners o ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
             WHERE t.deleted_at IS NULL AND o.deleted_at IS NULL",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get(0)?,
                TopicKey {
                    owner_type: parse_owner_type(row.get::<_, String>(1)?),
                    owner_id: row.get(2)?,
                    topic_id: row.get(3)?,
                },
                row.get(4)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
    }

    pub fn topic_search_snapshot(&self, topic_row_id: i64) -> Result<(i64, Vec<MessageView>)> {
        let mut connection = self.acquire_read_conn_sync()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (revision, is_live): (i64, bool) = tx.query_row(
            "SELECT t.content_revision,
                    (t.deleted_at IS NULL AND o.deleted_at IS NULL)
             FROM topics t
             JOIN owners o ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
             WHERE t.topic_row_id=?1",
            [topic_row_id],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)),
        )?;
        if !is_live {
            tx.commit()?;
            return Ok((revision, Vec::new()));
        }
        let messages = load_message_views(
            &tx,
            "WHERE m.topic_row_id=?1 AND m.deleted_at IS NULL AND m.hub_visible=1
             ORDER BY m.ordinal ASC",
            [topic_row_id],
        )?;
        tx.commit()?;
        Ok((revision, messages))
    }

    pub fn messages_by_row_ids(&self, row_ids: &[i64]) -> Result<HashMap<i64, MessageView>> {
        if row_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.acquire_read_conn_sync()?;
        let placeholders = std::iter::repeat_n("?", row_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT m.row_id, m.topic_row_id, t.owner_type, t.owner_id, t.topic_id,
                    m.msg_id, m.ordinal, m.role, m.speaker_name, m.speaker_agent_id,
                    m.content, m.timestamp
             FROM messages m
             JOIN topics t ON t.topic_row_id = m.topic_row_id
             JOIN owners o ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
             WHERE m.row_id IN ({placeholders})
               AND m.deleted_at IS NULL AND m.hub_visible = 1
               AND t.deleted_at IS NULL AND o.deleted_at IS NULL"
        );
        let mut statement = connection.prepare(&sql)?;
        let rows = statement.query_map(rusqlite::params_from_iter(row_ids), message_from_row)?;
        let messages: Vec<MessageView> = rows.collect::<rusqlite::Result<_>>()?;
        Ok(messages
            .into_iter()
            .map(|message| (message.row_id, message))
            .collect())
    }

    pub fn context_messages(
        &self,
        topic_row_id: i64,
        start_ordinal: i64,
        end_ordinal: i64,
    ) -> Result<Vec<MessageView>> {
        let connection = self.acquire_read_conn_sync()?;
        load_message_views(
            &connection,
            "WHERE m.topic_row_id=?1
               AND m.ordinal BETWEEN ?2 AND ?3
               AND m.deleted_at IS NULL AND m.hub_visible=1
             ORDER BY m.ordinal ASC",
            params![topic_row_id, start_ordinal, end_ordinal],
        )
    }

    pub fn topic_name(&self, topic_row_id: i64) -> Result<Option<String>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT display_name FROM topics WHERE topic_row_id=?1",
                [topic_row_id],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.flatten())
            .map_err(Into::into)
    }

    pub fn topic_recovery_definition(&self, key: &TopicKey) -> Result<Option<TopicDefinition>> {
        let connection = self.acquire_read_conn_sync()?;
        let row = connection
            .query_row(
                "SELECT display_name, created_at, metadata_json
                 FROM topics
                 WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3
                   AND deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id, key.topic_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((display_name, created_at, metadata_json)) = row else {
            return Ok(None);
        };
        let metadata = serde_json::from_str(&metadata_json)
            .context("stored topic recovery metadata is invalid")?;
        Ok(Some(TopicDefinition {
            topic_id: key.topic_id.clone(),
            display_name,
            created_at,
            metadata,
        }))
    }

    pub fn owner_by_id(
        &self,
        owner_type: OwnerType,
        owner_id: &str,
    ) -> Result<Option<(String, String)>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT owner_id, display_name FROM owners
                 WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
                params![owner_type.as_str(), owner_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(Into::into)
    }

    pub(crate) fn owner_hub_metadata(
        &self,
        owner_type: OwnerType,
        owner_id: &str,
    ) -> Result<Option<(String, String)>> {
        let connection = self.acquire_read_conn_sync()?;
        connection
            .query_row(
                "SELECT owner_mode, metadata_json FROM owners
                 WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
                params![owner_type.as_str(), owner_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Checks whether a group ID is allowed in Mobile Hub according to the in-memory cache
    /// backed by the SQLite projection. Returns `Ok(None)` when the group is not yet mirrored.
    pub(crate) fn is_hub_allowed_group_id(&self, owner_id: &str) -> Result<Option<bool>> {
        if let Some(allowed) = self.is_hub_allowed_group_cached(owner_id) {
            return Ok(Some(allowed));
        }
        let connection = self.acquire_read_conn_sync()?;
        let row: Option<(String, Option<i64>)> = connection
            .query_row(
                "SELECT owner_mode, deleted_at FROM owners
                 WHERE owner_type='group' AND owner_id=?1",
                [owner_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((mode, deleted_at)) = row {
            let allowed = deleted_at.is_none() && is_hub_allowed_group_mode(&mode);
            self.set_cached_group_allowed(owner_id, allowed);
            Ok(Some(allowed))
        } else {
            Ok(None)
        }
    }

    pub fn resolve_owner_ids_by_name(
        &self,
        owner_type: OwnerType,
        name: &str,
    ) -> Result<Vec<(String, String)>> {
        let connection = self.acquire_read_conn_sync()?;
        let exact: Vec<(String, String)> = {
            let mut statement = connection.prepare(
                "SELECT owner_id, display_name FROM owners
                 WHERE owner_type=?1 AND deleted_at IS NULL AND display_name=?2",
            )?;
            let rows = statement.query_map(params![owner_type.as_str(), name], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        if !exact.is_empty() {
            return Ok(exact);
        }
        let pattern = format!("%{name}%");
        let mut statement = connection.prepare(
            "SELECT owner_id, display_name FROM owners
             WHERE owner_type=?1 AND deleted_at IS NULL AND display_name LIKE ?2",
        )?;
        let rows = statement.query_map(params![owner_type.as_str(), pattern], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        let matches = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(matches)
    }
}

fn row_to_source_fingerprint(row: &rusqlite::Row<'_>) -> rusqlite::Result<TopicSourceFingerprint> {
    let hash_vec: Option<Vec<u8>> = row.get(3)?;
    let source_hash = hash_vec
        .as_deref()
        .and_then(|b| <[u8; 32]>::try_from(b).ok());
    Ok(TopicSourceFingerprint {
        topic_row_id: row.get(0)?,
        source_mtime_ns: row.get(1)?,
        source_size: row.get(2)?,
        source_hash,
    })
}

fn load_message_views<P: rusqlite::Params>(
    connection: &Connection,
    suffix: &str,
    parameters: P,
) -> Result<Vec<MessageView>> {
    let sql = format!(
        "SELECT m.row_id, m.topic_row_id, t.owner_type, t.owner_id, t.topic_id,
                m.msg_id, m.ordinal, m.role, m.speaker_name, m.speaker_agent_id,
                m.content, m.timestamp
         FROM messages m
         JOIN topics t ON t.topic_row_id = m.topic_row_id
         {suffix}"
    );
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(parameters, message_from_row)?;
    rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
}

fn message_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MessageView> {
    Ok(MessageView {
        row_id: row.get(0)?,
        topic_row_id: row.get(1)?,
        owner_type: parse_owner_type(row.get::<_, String>(2)?),
        owner_id: row.get(3)?,
        topic_id: row.get(4)?,
        msg_id: row.get(5)?,
        ordinal: row.get(6)?,
        role: row.get(7)?,
        speaker_name: row.get(8)?,
        speaker_agent_id: row.get(9)?,
        content: row.get(10)?,
        timestamp: row.get(11)?,
    })
}
