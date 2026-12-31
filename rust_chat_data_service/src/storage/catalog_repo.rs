//! Owners, topics, and avatars catalog persistence, archive transitions, and soft-delete cascades.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

use anyhow::{Context, Result};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{value::RawValue, Value};

use super::{
    schema::Database,
    visibility::{is_hub_allowed_group_mode, is_sidechat_topic, OwnerHubMetadata},
    watermark::{next_global_revision, now_ms, TxSeqAllocator},
};
use crate::{
    domain::{AvatarKey, AvatarOwnerType, OwnerKey, OwnerRecord, OwnerType, TopicKey},
    ingest::{sha256_bytes, source_file_version},
};

#[derive(Debug, Clone)]
struct ArchivedHistoryStats {
    message_count: i64,
    hub_message_count: i64,
    last_message_at: i64,
    mtime_ns: i64,
    file_size: i64,
    source_hash: [u8; 32],
}

fn compute_archived_history_stats(path: &Path) -> Option<ArchivedHistoryStats> {
    let (mtime_ns, file_size) = source_file_version(path).ok()?;
    if file_size <= 0 {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let source_hash = sha256_bytes(&bytes);
    let raw_slice = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let items: Vec<Box<RawValue>> = serde_json::from_slice(raw_slice).ok()?;

    #[derive(Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ArchivedMsgProbe {
        #[serde(default)]
        timestamp: Option<vcp_hub_contract::LooseI64>,
        #[serde(default)]
        updated_at: Option<vcp_hub_contract::LooseI64>,
    }

    let message_count = items.len() as i64;
    let mut hub_message_count: i64 = 0;
    let mut last_message_at: i64 = 0;
    for raw in &items {
        if !vcp_hub_contract::is_hub_visible_raw_message(raw.get(), "") {
            continue;
        }
        hub_message_count += 1;
        if let Ok(probe) = serde_json::from_str::<ArchivedMsgProbe>(raw.get()) {
            let ts = probe
                .timestamp
                .and_then(|v| v.0)
                .filter(|v| (0..=vcp_hub_contract::MAX_SAFE_JSON_INTEGER).contains(v))
                .unwrap_or(0);
            let upd = probe
                .updated_at
                .and_then(|v| v.0)
                .filter(|v| (0..=vcp_hub_contract::MAX_SAFE_JSON_INTEGER).contains(v))
                .unwrap_or(ts);
            last_message_at = last_message_at.max(upd.max(ts));
        }
    }

    Some(ArchivedHistoryStats {
        message_count,
        hub_message_count,
        last_message_at,
        mtime_ns,
        file_size,
        source_hash,
    })
}

impl Database {
    #[cfg(test)]
    pub(crate) fn upsert_owner_projected(
        &self,
        owner: &OwnerRecord,
        hub_meta: &OwnerHubMetadata,
        user_data_dir: &Path,
    ) -> Result<()> {
        self.upsert_owner_projected_with_options(
            owner,
            hub_meta,
            user_data_dir,
            &HashSet::new(),
            true,
        )?;
        Ok(())
    }

    pub(crate) fn upsert_owner_projected_with_options(
        &self,
        owner: &OwnerRecord,
        hub_meta: &OwnerHubMetadata,
        user_data_dir: &Path,
        pre_ingested_topics: &HashSet<String>,
        publish: bool,
    ) -> Result<Option<u64>> {
        let now = now_ms();
        let owner_user_dir = user_data_dir.join(&owner.key.owner_id);

        // Pre-collect all filesystem metadata (sidechat markers, archive protection probes,
        // and archived history message counts) BEFORE acquiring the SQLite write lock.
        let mut pre_active_sidechat: HashMap<String, (String, i64)> =
            HashMap::with_capacity(owner.topics.len());
        let mut pre_active_ids: HashSet<&str> = HashSet::with_capacity(owner.topics.len());
        for topic in &owner.topics {
            pre_active_ids.insert(topic.topic_id.as_str());
            let source_path = owner_user_dir
                .join("topics")
                .join(&topic.topic_id)
                .join("history.json");
            let is_sc = i64::from(
                hub_meta.sidechat_topic_ids.contains(&topic.topic_id)
                    || is_sidechat_topic(&topic.topic_id, &source_path),
            );
            pre_active_sidechat.insert(
                topic.topic_id.clone(),
                (source_path.to_string_lossy().to_string(), is_sc),
            );
        }

        let mut pre_archived_sidechat: HashMap<String, (std::path::PathBuf, String, i64)> =
            HashMap::with_capacity(hub_meta.archived_topics.len());
        let mut pre_archived_ids: HashSet<&str> =
            HashSet::with_capacity(hub_meta.archived_topics.len());
        for topic in &hub_meta.archived_topics {
            if pre_active_ids.contains(topic.topic_id.as_str()) {
                continue;
            }
            pre_archived_ids.insert(topic.topic_id.as_str());
            let source_path = owner_user_dir
                .join("archived-topics")
                .join(&topic.topic_id)
                .join("history.json");
            let is_sc = i64::from(is_sidechat_topic(&topic.topic_id, &source_path));
            let source_path_str = source_path.to_string_lossy().to_string();
            pre_archived_sidechat.insert(
                topic.topic_id.clone(),
                (source_path, source_path_str, is_sc),
            );
        }

        struct PreExistingTopic {
            deleted_at: Option<i64>,
            message_count: i64,
            hub_message_count: i64,
            source_path: String,
            source_mtime_ns: i64,
            source_size: i64,
            has_source_hash: bool,
        }

        let pre_existing_topics: HashMap<String, PreExistingTopic> = {
            let read_conn = self.acquire_read_conn_sync()?;
            let mut stmt = read_conn.prepare(
                "SELECT topic_id, deleted_at, message_count, hub_message_count,
                        source_path, source_mtime_ns, source_size, source_hash IS NOT NULL
                 FROM topics
                 WHERE owner_type=?1 AND owner_id=?2",
            )?;
            let rows = stmt.query_map(
                params![owner.key.owner_type.as_str(), owner.key.owner_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        PreExistingTopic {
                            deleted_at: row.get(1)?,
                            message_count: row.get(2)?,
                            hub_message_count: row.get(3)?,
                            source_path: row.get(4)?,
                            source_mtime_ns: row.get(5)?,
                            source_size: row.get(6)?,
                            has_source_hash: row.get::<_, i64>(7)? != 0,
                        },
                    ))
                },
            )?;
            rows.collect::<rusqlite::Result<_>>()?
        };

        let mut pre_archive_statuses: HashMap<String, TopicArchiveStatus> = HashMap::new();
        for (topic_id, prev) in &pre_existing_topics {
            if prev.deleted_at.is_some()
                || pre_active_ids.contains(topic_id.as_str())
                || pre_archived_ids.contains(topic_id.as_str())
            {
                continue;
            }
            let status = topic_archive_status(owner, topic_id, user_data_dir)?;
            pre_archive_statuses.insert(topic_id.clone(), status);
        }

        let mut pre_archived_stats: HashMap<String, ArchivedHistoryStats> = HashMap::new();
        let mut maybe_collect_archived_stats =
            |topic_id: &str, source_path: &Path, source_path_str: &str| {
                let Ok((mtime_ns, file_size)) = source_file_version(source_path) else {
                    return;
                };
                if file_size <= 0 {
                    return;
                }
                let existing = pre_existing_topics.get(topic_id);
                let revived = existing.is_some_and(|prev| prev.deleted_at.is_some());
                let has_counts = existing.is_some_and(|prev| {
                    prev.deleted_at.is_none()
                        && (prev.message_count > 0 || prev.hub_message_count > 0)
                });
                let source_matches = existing.is_some_and(|prev| {
                    mtime_ns != 0
                        && prev.source_path == source_path_str
                        && prev.source_mtime_ns == mtime_ns
                        && prev.source_size == file_size
                        && prev.has_source_hash
                });
                if !revived && has_counts && source_matches {
                    return;
                }
                if let Some(stats) = compute_archived_history_stats(source_path) {
                    pre_archived_stats.insert(topic_id.to_string(), stats);
                }
            };

        for (topic_id, (source_path, source_path_str, _)) in &pre_archived_sidechat {
            maybe_collect_archived_stats(topic_id, source_path, source_path_str);
        }
        for (topic_id, status) in &pre_archive_statuses {
            if *status == TopicArchiveStatus::Archived {
                let source_path = owner_user_dir
                    .join("archived-topics")
                    .join(topic_id)
                    .join("history.json");
                let source_path_str = source_path.to_string_lossy().to_string();
                maybe_collect_archived_stats(topic_id, &source_path, &source_path_str);
            }
        }

        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();

        let existing_owner: Option<(String, String, String, String, Option<i64>)> = transaction
            .query_row(
                "SELECT display_name, config_path, owner_mode, metadata_json, deleted_at
                 FROM owners
                 WHERE owner_type=?1 AND owner_id=?2",
                params![owner.key.owner_type.as_str(), owner.key.owner_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;

        let config_path_str = owner.config_path.to_string_lossy().to_string();
        let owner_hub_changed = match &existing_owner {
            None => true,
            Some((prev_name, _, prev_mode, prev_meta, deleted_at)) => {
                deleted_at.is_some()
                    || prev_name != &owner.display_name
                    || prev_mode != &hub_meta.owner_mode
                    || prev_meta != &hub_meta.metadata_json
            }
        };
        let owner_path_changed = existing_owner
            .as_ref()
            .is_some_and(|(_, prev_path, _, _, _)| prev_path != &config_path_str);
        let restored_group_mode = owner.key.owner_type == OwnerType::Group
            && existing_owner
                .as_ref()
                .is_some_and(|(_, _, prev_mode, _, deleted_at)| {
                    deleted_at.is_none()
                        && !is_hub_allowed_group_mode(prev_mode)
                        && is_hub_allowed_group_mode(&hub_meta.owner_mode)
                });

        if owner_hub_changed {
            let tx_seq = seq.next(&transaction)?;
            transaction.execute(
                "INSERT INTO owners(
                    owner_type, owner_id, display_name, config_path,
                    owner_mode, metadata_json, change_seq, updated_at, deleted_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)
                 ON CONFLICT(owner_type, owner_id) DO UPDATE SET
                    display_name=excluded.display_name,
                    config_path=excluded.config_path,
                    owner_mode=excluded.owner_mode,
                    metadata_json=excluded.metadata_json,
                    change_seq=excluded.change_seq,
                    updated_at=excluded.updated_at,
                    deleted_at=NULL",
                params![
                    owner.key.owner_type.as_str(),
                    owner.key.owner_id,
                    owner.display_name,
                    config_path_str,
                    hub_meta.owner_mode,
                    hub_meta.metadata_json,
                    tx_seq as i64,
                    now,
                ],
            )?;
        } else if owner_path_changed {
            transaction.execute(
                "UPDATE owners SET config_path=?3
                 WHERE owner_type=?1 AND owner_id=?2",
                params![
                    owner.key.owner_type.as_str(),
                    owner.key.owner_id,
                    config_path_str,
                ],
            )?;
        }

        struct ExistingTopicRow {
            display_name: Option<String>,
            created_at: Option<i64>,
            metadata_json: String,
            source_path: String,
            is_sidechat: i64,
            is_archived: i64,
            message_count: i64,
            hub_message_count: i64,
            last_message_at: i64,
            deleted_at: Option<i64>,
        }

        let existing_topics: HashMap<String, ExistingTopicRow> = {
            let mut statement = transaction.prepare(
                "SELECT topic_id, display_name, created_at,
                        metadata_json, source_path, is_sidechat, is_archived,
                        message_count, hub_message_count, last_message_at, deleted_at
                 FROM topics
                 WHERE owner_type=?1 AND owner_id=?2",
            )?;
            let rows = statement.query_map(
                params![owner.key.owner_type.as_str(), owner.key.owner_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        ExistingTopicRow {
                            display_name: row.get(1)?,
                            created_at: row.get(2)?,
                            metadata_json: row.get(3)?,
                            source_path: row.get(4)?,
                            is_sidechat: row.get(5)?,
                            is_archived: row.get(6)?,
                            message_count: row.get(7)?,
                            hub_message_count: row.get(8)?,
                            last_message_at: row.get(9)?,
                            deleted_at: row.get(10)?,
                        },
                    ))
                },
            )?;
            rows.collect::<rusqlite::Result<_>>()?
        };

        let mut active_topic_ids = HashSet::new();
        for topic in &owner.topics {
            let existing_topic = existing_topics.get(&topic.topic_id);
            active_topic_ids.insert(topic.topic_id.as_str());
            let (source_path_str, is_sidechat) = pre_active_sidechat
                .get(&topic.topic_id)
                .cloned()
                .unwrap_or_else(|| {
                    let source_path = owner_user_dir
                        .join("topics")
                        .join(&topic.topic_id)
                        .join("history.json");
                    let is_sc = i64::from(
                        hub_meta.sidechat_topic_ids.contains(&topic.topic_id)
                            || is_sidechat_topic(&topic.topic_id, &source_path),
                    );
                    (source_path.to_string_lossy().to_string(), is_sc)
                });
            let topic_metadata_str = topic.metadata.to_string();
            let revived = existing_topic.is_some_and(|prev| prev.deleted_at.is_some());
            let unarchived = existing_topic
                .is_some_and(|prev| prev.deleted_at.is_none() && prev.is_archived != 0);
            let hub_visible_changed = match existing_topic {
                None => true,
                Some(prev) => {
                    revived
                        || unarchived
                        || prev.display_name != topic.display_name
                        || prev.created_at != topic.created_at
                        || prev.metadata_json != topic_metadata_str
                        || prev.is_sidechat != is_sidechat
                }
            };
            let source_path_changed =
                existing_topic.is_some_and(|prev| prev.source_path != source_path_str);

            if hub_visible_changed {
                let tx_seq = seq.next(&transaction)?;
                let reset_source_fingerprint = i64::from(
                    (unarchived || revived) && !pre_ingested_topics.contains(&topic.topic_id),
                );
                transaction.execute(
                    "INSERT INTO topics(
                        owner_type, owner_id, topic_id, display_name, created_at,
                        metadata_json, source_path,
                        change_seq, msg_change_seq, is_sidechat, is_archived, updated_at, deleted_at
                     ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, 0, ?10, NULL)
                     ON CONFLICT(owner_type, owner_id, topic_id) DO UPDATE SET
                        display_name=excluded.display_name,
                        created_at=excluded.created_at,
                        metadata_json=excluded.metadata_json,
                        source_path=excluded.source_path,
                        source_mtime_ns=CASE WHEN ?11 != 0 THEN 0 ELSE topics.source_mtime_ns END,
                        source_size=CASE WHEN ?11 != 0 THEN 0 ELSE topics.source_size END,
                        source_hash=CASE WHEN ?11 != 0 THEN NULL ELSE topics.source_hash END,
                        change_seq=excluded.change_seq,
                        msg_change_seq=CASE
                            WHEN topics.deleted_at IS NOT NULL OR topics.is_archived != 0 THEN excluded.change_seq
                            ELSE topics.msg_change_seq
                        END,
                        history_reset_seq=CASE
                            WHEN topics.deleted_at IS NOT NULL OR topics.is_archived != 0 THEN excluded.change_seq
                            ELSE topics.history_reset_seq
                        END,
                        message_count=CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.message_count
                        END,
                        hub_message_count=CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.hub_message_count
                        END,
                        last_message_at=CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.last_message_at
                        END,
                        is_sidechat=excluded.is_sidechat,
                        is_archived=0,
                        updated_at=excluded.updated_at,
                        deleted_at=NULL",
                    params![
                        owner.key.owner_type.as_str(),
                        owner.key.owner_id,
                        topic.topic_id,
                        topic.display_name,
                        topic.created_at,
                        topic_metadata_str,
                        source_path_str,
                        tx_seq as i64,
                        is_sidechat,
                        now,
                        reset_source_fingerprint,
                    ],
                )?;
            } else if source_path_changed {
                transaction.execute(
                    "UPDATE topics SET source_path=?4
                     WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3",
                    params![
                        owner.key.owner_type.as_str(),
                        owner.key.owner_id,
                        topic.topic_id,
                        source_path_str,
                    ],
                )?;
            }
        }

        let mut archived_topic_ids = HashSet::new();
        for topic in &hub_meta.archived_topics {
            if active_topic_ids.contains(topic.topic_id.as_str()) {
                continue;
            }
            archived_topic_ids.insert(topic.topic_id.as_str());
            let existing_topic = existing_topics.get(&topic.topic_id);
            let (_, source_path_str, is_sidechat) = pre_archived_sidechat
                .get(&topic.topic_id)
                .cloned()
                .unwrap_or_else(|| {
                    let source_path = owner_user_dir
                        .join("archived-topics")
                        .join(&topic.topic_id)
                        .join("history.json");
                    let source_path_str = source_path.to_string_lossy().to_string();
                    let is_sc = i64::from(is_sidechat_topic(&topic.topic_id, &source_path));
                    (source_path, source_path_str, is_sc)
                });
            let topic_metadata_str = topic.metadata.to_string();
            let revived = existing_topic.is_some_and(|prev| prev.deleted_at.is_some());
            let archived_stats = pre_archived_stats.get(&topic.topic_id);
            let stats_changed = archived_stats.is_some_and(|st| {
                existing_topic.is_none_or(|prev| {
                    prev.hub_message_count != st.hub_message_count
                        || prev.last_message_at != st.last_message_at
                        || prev.message_count != st.message_count
                })
            });
            let hub_visible_changed = match existing_topic {
                None => true,
                Some(prev) => {
                    revived
                        || stats_changed
                        || prev.display_name != topic.display_name
                        || prev.created_at != topic.created_at
                        || prev.metadata_json != topic_metadata_str
                        || prev.is_sidechat != is_sidechat
                        || prev.is_archived != 1
                }
            };
            let source_path_changed =
                existing_topic.is_some_and(|prev| prev.source_path != source_path_str);

            if hub_visible_changed {
                let tx_seq = seq.next(&transaction)?;
                let archived_updated_at = topic
                    .metadata
                    .get("archivedAt")
                    .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
                    .unwrap_or(now);
                let init_msg_count = archived_stats.map_or(0, |st| st.message_count);
                let init_hub_count = archived_stats.map_or(0, |st| st.hub_message_count);
                let init_last_at = archived_stats.map_or(0, |st| st.last_message_at);
                let opt_msg_count = archived_stats.map(|st| st.message_count);
                let opt_hub_count = archived_stats.map(|st| st.hub_message_count);
                let opt_last_at = archived_stats.map(|st| st.last_message_at);

                transaction.execute(
                    "INSERT INTO topics(
                        owner_type, owner_id, topic_id, display_name, created_at,
                        metadata_json, source_path, source_mtime_ns, source_size, source_hash,
                        change_seq, msg_change_seq, message_count, hub_message_count, last_message_at,
                        is_sidechat, is_archived, updated_at, deleted_at
                     ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?17, ?18, ?19, ?8, 0, ?11, ?12, ?13, ?9, 1, ?10, NULL)
                     ON CONFLICT(owner_type, owner_id, topic_id) DO UPDATE SET
                        display_name=excluded.display_name,
                        created_at=excluded.created_at,
                        metadata_json=excluded.metadata_json,
                        source_path=excluded.source_path,
                        source_mtime_ns=excluded.source_mtime_ns,
                        source_size=excluded.source_size,
                        source_hash=excluded.source_hash,
                        change_seq=excluded.change_seq,
                        msg_change_seq=CASE
                            WHEN topics.deleted_at IS NOT NULL THEN excluded.change_seq
                            ELSE topics.msg_change_seq
                        END,
                        history_reset_seq=CASE
                            WHEN topics.deleted_at IS NOT NULL THEN excluded.change_seq
                            ELSE topics.history_reset_seq
                        END,
                        message_count=COALESCE(?14, CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.message_count
                        END),
                        hub_message_count=COALESCE(?15, CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.hub_message_count
                        END),
                        last_message_at=COALESCE(?16, CASE
                            WHEN topics.deleted_at IS NOT NULL THEN 0
                            ELSE topics.last_message_at
                        END),
                        is_sidechat=excluded.is_sidechat,
                        is_archived=1,
                        updated_at=excluded.updated_at,
                        deleted_at=NULL",
                    params![
                        owner.key.owner_type.as_str(),
                        owner.key.owner_id,
                        topic.topic_id,
                        topic.display_name,
                        topic.created_at,
                        topic_metadata_str,
                        source_path_str,
                        tx_seq as i64,
                        is_sidechat,
                        archived_updated_at,
                        init_msg_count,
                        init_hub_count,
                        init_last_at,
                        opt_msg_count,
                        opt_hub_count,
                        opt_last_at,
                        archived_stats.map_or(0, |st| st.mtime_ns),
                        archived_stats.map_or(0, |st| st.file_size),
                        archived_stats.map(|st| st.source_hash.as_slice()),
                    ],
                )?;
            } else if source_path_changed || archived_stats.is_some() {
                transaction.execute(
                    "UPDATE topics SET
                        source_path=?4,
                        source_mtime_ns=COALESCE(?5, source_mtime_ns),
                        source_size=COALESCE(?6, source_size),
                        source_hash=COALESCE(?7, source_hash)
                     WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3",
                    params![
                        owner.key.owner_type.as_str(),
                        owner.key.owner_id,
                        topic.topic_id,
                        source_path_str,
                        archived_stats.map(|st| st.mtime_ns),
                        archived_stats.map(|st| st.file_size),
                        archived_stats.map(|st| st.source_hash.as_slice()),
                    ],
                )?;
            }
        }

        let mut known_live_topics: Vec<(String, i64, String, i64, i64)> = existing_topics
            .iter()
            .filter(|(_, row)| row.deleted_at.is_none())
            .map(|(topic_id, row)| {
                (
                    topic_id.clone(),
                    row.is_archived,
                    row.source_path.clone(),
                    row.hub_message_count,
                    row.last_message_at,
                )
            })
            .collect();
        known_live_topics.sort_unstable_by(|a, b| a.0.cmp(&b.0));

        for (topic_id, prev_is_archived, prev_source_path, prev_hub_cnt, prev_last_at) in
            known_live_topics
        {
            if active_topic_ids.contains(topic_id.as_str())
                || archived_topic_ids.contains(topic_id.as_str())
            {
                continue;
            }
            let status = match pre_archive_statuses.get(&topic_id).copied() {
                Some(status) => status,
                None => topic_archive_status(owner, &topic_id, user_data_dir)?,
            };
            match status {
                TopicArchiveStatus::NotProtected => {
                    mark_topic_deleted(
                        &transaction,
                        &TopicKey {
                            owner_type: owner.key.owner_type,
                            owner_id: owner.key.owner_id.clone(),
                            topic_id,
                        },
                        now,
                        &mut seq,
                    )?;
                }
                TopicArchiveStatus::Archived => {
                    let archived_source_path = owner_user_dir
                        .join("archived-topics")
                        .join(&topic_id)
                        .join("history.json")
                        .to_string_lossy()
                        .to_string();
                    let archived_stats = pre_archived_stats.get(&topic_id);
                    let stats_changed = archived_stats.is_some_and(|st| {
                        st.hub_message_count != prev_hub_cnt || st.last_message_at != prev_last_at
                    });
                    if prev_is_archived != 1
                        || prev_source_path != archived_source_path
                        || stats_changed
                    {
                        let tx_seq = if prev_is_archived != 1 || stats_changed {
                            Some(seq.next(&transaction)? as i64)
                        } else {
                            None
                        };
                        transaction.execute(
                            "UPDATE topics SET
                                is_archived=1,
                                source_path=?4,
                                source_mtime_ns=?9,
                                source_size=?10,
                                source_hash=?11,
                                change_seq=COALESCE(?5, change_seq),
                                message_count=COALESCE(?6, message_count),
                                hub_message_count=COALESCE(?7, hub_message_count),
                                last_message_at=COALESCE(?8, last_message_at)
                             WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3
                               AND deleted_at IS NULL",
                            params![
                                owner.key.owner_type.as_str(),
                                owner.key.owner_id,
                                topic_id,
                                archived_source_path,
                                tx_seq,
                                archived_stats.map(|st| st.message_count),
                                archived_stats.map(|st| st.hub_message_count),
                                archived_stats.map(|st| st.last_message_at),
                                archived_stats.map_or(0, |st| st.mtime_ns),
                                archived_stats.map_or(0, |st| st.file_size),
                                archived_stats.map(|st| st.source_hash.as_slice()),
                            ],
                        )?;
                    }
                }
                TopicArchiveStatus::ProtectedActive => {}
            }
        }

        if restored_group_mode {
            let tx_seq = seq.next(&transaction)?;
            // Advance all live non-sidechat topics (both active and archived) so clients
            // returning from disallowed -> allowed mode drop any stale windows cleanly.
            transaction.execute(
                "UPDATE topics SET
                    change_seq=?3,
                    msg_change_seq=CASE WHEN is_archived=0 THEN ?3 ELSE msg_change_seq END,
                    history_reset_seq=CASE WHEN is_archived=0 THEN ?3 ELSE history_reset_seq END
                 WHERE owner_type=?1 AND owner_id=?2
                   AND deleted_at IS NULL AND is_sidechat=0",
                params![
                    owner.key.owner_type.as_str(),
                    owner.key.owner_id,
                    tx_seq as i64,
                ],
            )?;
            transaction.execute(
                "UPDATE avatars SET change_seq=?3
                 WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
                params![
                    owner.key.owner_type.as_str(),
                    owner.key.owner_id,
                    tx_seq as i64,
                ],
            )?;
        }

        transaction.commit()?;
        drop(connection);
        if owner.key.owner_type == OwnerType::Group {
            self.set_cached_group_allowed(
                &owner.key.owner_id,
                is_hub_allowed_group_mode(&hub_meta.owner_mode),
            );
        }
        if publish {
            self.publish_seq(seq.allocated());
        }
        Ok(seq.allocated())
    }

    pub fn upsert_avatar(
        &self,
        key: &AvatarKey,
        file_path: &Path,
        hash: &str,
        mtime_ms: f64,
        file_size: i64,
        updated_at: i64,
    ) -> Result<bool> {
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();

        let existing: Option<(String, String, f64, i64, Option<i64>)> = transaction
            .query_row(
                "SELECT file_path, hash, mtime_ms, file_size, deleted_at
                 FROM avatars
                 WHERE owner_type=?1 AND owner_id=?2",
                params![key.owner_type.as_str(), key.owner_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        let file_path_str = file_path.to_string_lossy().to_string();
        let revived = existing
            .as_ref()
            .is_some_and(|(_, _, _, _, deleted_at)| deleted_at.is_some());
        let hub_visible_changed = revived
            || existing
                .as_ref()
                .is_none_or(|(_, prev_hash, _, _, _)| prev_hash != hash);
        let row_changed = revived
            || existing
                .as_ref()
                .is_none_or(|(prev_path, prev_hash, prev_mtime, prev_size, _)| {
                    prev_path != &file_path_str
                        || prev_hash != hash
                        || *prev_mtime != mtime_ms
                        || *prev_size != file_size
                });

        if row_changed {
            let change_seq = if hub_visible_changed {
                Some(seq.next(&transaction)? as i64)
            } else {
                None
            };
            transaction.execute(
                "INSERT INTO avatars(
                    owner_type, owner_id, file_path, hash, mtime_ms, file_size,
                    change_seq, updated_at, deleted_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, COALESCE(?7, 0), ?8, NULL)
                 ON CONFLICT(owner_type, owner_id) DO UPDATE SET
                    file_path=excluded.file_path,
                    hash=excluded.hash,
                    mtime_ms=excluded.mtime_ms,
                    file_size=excluded.file_size,
                    change_seq=CASE
                        WHEN ?7 IS NOT NULL THEN ?7
                        ELSE avatars.change_seq
                    END,
                    updated_at=CASE
                        WHEN avatars.deleted_at IS NOT NULL THEN excluded.updated_at
                        WHEN avatars.hash IS excluded.hash THEN avatars.updated_at
                        ELSE excluded.updated_at
                    END,
                    deleted_at=NULL",
                params![
                    key.owner_type.as_str(),
                    key.owner_id,
                    file_path_str,
                    hash,
                    mtime_ms,
                    file_size,
                    change_seq,
                    updated_at,
                ],
            )?;
        }

        transaction.commit()?;
        self.publish_seq(seq.allocated());
        Ok(true)
    }

    pub fn reconcile_missing_avatars(
        &self,
        active: &HashSet<AvatarKey>,
        deleted_at: i64,
    ) -> Result<usize> {
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();
        let known = {
            let mut statement = transaction
                .prepare("SELECT owner_type, owner_id FROM avatars WHERE deleted_at IS NULL")?;
            let rows = statement.query_map([], |row| {
                Ok(AvatarKey {
                    owner_type: parse_avatar_owner_type(row.get::<_, String>(0)?),
                    owner_id: row.get(1)?,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut deleted = 0;
        for key in known {
            if active.contains(&key) {
                continue;
            }
            mark_avatar_deleted(&transaction, &key, deleted_at, &mut seq)?;
            deleted += 1;
        }
        transaction.commit()?;
        self.publish_seq(seq.allocated());
        Ok(deleted)
    }

    pub fn mark_physical_avatar_missing(&self, key: &AvatarKey, deleted_at: i64) -> Result<bool> {
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();
        let live = transaction
            .query_row(
                "SELECT 1 FROM avatars
                 WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
                params![key.owner_type.as_str(), key.owner_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if live {
            mark_avatar_deleted(&transaction, key, deleted_at, &mut seq)?;
        }
        transaction.commit()?;
        self.publish_seq(seq.allocated());
        Ok(live)
    }

    pub fn reconcile_missing_owners(&self, active: &HashSet<OwnerKey>) -> Result<usize> {
        let now = now_ms();
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();
        let known = {
            let mut statement = transaction
                .prepare("SELECT owner_type, owner_id FROM owners WHERE deleted_at IS NULL")?;
            let rows = statement.query_map([], |row| {
                Ok(OwnerKey {
                    owner_type: parse_owner_type(row.get::<_, String>(0)?),
                    owner_id: row.get(1)?,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut deleted = 0;
        let mut deleted_groups: Vec<String> = Vec::new();
        for owner in known {
            if active.contains(&owner) {
                continue;
            }
            if mark_owner_deleted(&transaction, &owner, now, &mut seq)? {
                deleted += 1;
                if owner.owner_type == OwnerType::Group {
                    deleted_groups.push(owner.owner_id);
                }
            }
        }

        transaction.commit()?;
        drop(connection);
        for group_id in deleted_groups {
            self.set_cached_group_allowed(&group_id, false);
        }
        self.publish_seq(seq.allocated());
        Ok(deleted)
    }

    pub fn reconcile_missing_owner(&self, key: &OwnerKey) -> Result<bool> {
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seq = TxSeqAllocator::new();
        let deleted = mark_owner_deleted(&transaction, key, now_ms(), &mut seq)?;
        transaction.commit()?;
        drop(connection);
        if deleted && key.owner_type == OwnerType::Group {
            self.set_cached_group_allowed(&key.owner_id, false);
        }
        self.publish_seq(seq.allocated());
        Ok(deleted)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TopicArchiveStatus {
    NotProtected,
    Archived,
    ProtectedActive,
}

fn topic_archive_status(
    owner: &OwnerRecord,
    topic_id: &str,
    user_data_dir: &Path,
) -> Result<TopicArchiveStatus> {
    if !vcp_hub_contract::is_valid_path_segment(&owner.key.owner_id)
        || !vcp_hub_contract::is_valid_path_segment(topic_id)
    {
        return Ok(TopicArchiveStatus::NotProtected);
    }
    let dir = user_data_dir.join(&owner.key.owner_id);
    match fs::symlink_metadata(dir.join("archived-topics").join(topic_id)) {
        Ok(_) => return Ok(TopicArchiveStatus::Archived),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "cannot check archive protection at {}",
                    dir.join("archived-topics").join(topic_id).display()
                )
            })
        }
    }

    let mut has_active_probe = false;
    for candidate in [
        dir.join("topic-archive-intents")
            .join(format!("{topic_id}.json")),
        dir.join("topics").join(topic_id).join("history.json"),
    ] {
        match fs::symlink_metadata(&candidate) {
            Ok(_) => {
                has_active_probe = true;
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("cannot check archive protection at {}", candidate.display())
                })
            }
        }
    }

    let bytes = match fs::read(&owner.config_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(if has_active_probe {
                TopicArchiveStatus::ProtectedActive
            } else {
                TopicArchiveStatus::NotProtected
            });
        }
        Err(error) => return Err(error).context("cannot recheck topic membership before deletion"),
    };
    let config: Value = serde_json::from_slice(&bytes)
        .context("cannot verify topic membership in invalid owner config")?;
    let in_topics = config["topics"].as_array().is_some_and(|topics| {
        topics
            .iter()
            .any(|row| row["id"].as_str() == Some(topic_id))
    });
    let in_archived = config["archivedTopics"].as_array().is_some_and(|topics| {
        topics
            .iter()
            .any(|row| row["id"].as_str() == Some(topic_id))
    });
    if in_archived && !in_topics {
        Ok(TopicArchiveStatus::Archived)
    } else if in_topics || has_active_probe {
        Ok(TopicArchiveStatus::ProtectedActive)
    } else {
        Ok(TopicArchiveStatus::NotProtected)
    }
}

fn mark_avatar_deleted(
    transaction: &Transaction<'_>,
    key: &AvatarKey,
    deleted_at: i64,
    seq: &mut TxSeqAllocator,
) -> Result<()> {
    let existing: Option<Option<i64>> = transaction
        .query_row(
            "SELECT deleted_at FROM avatars WHERE owner_type=?1 AND owner_id=?2",
            params![key.owner_type.as_str(), key.owner_id],
            |row| row.get(0),
        )
        .optional()?;
    if !matches!(existing, Some(None)) {
        return Ok(());
    }
    let tx_seq = seq.next(transaction)?;
    transaction.execute(
        "UPDATE avatars SET
            file_path='',
            hash='',
            mtime_ms=0,
            file_size=0,
            change_seq=?4,
            updated_at=?3,
            deleted_at=?3
         WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
        params![
            key.owner_type.as_str(),
            key.owner_id,
            deleted_at,
            tx_seq as i64,
        ],
    )?;
    Ok(())
}

fn mark_owner_deleted(
    transaction: &Transaction<'_>,
    key: &OwnerKey,
    deleted_at: i64,
    seq: &mut TxSeqAllocator,
) -> Result<bool> {
    let live = transaction
        .query_row(
            "SELECT 1 FROM owners
             WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
            params![key.owner_type.as_str(), key.owner_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !live {
        return Ok(false);
    }

    let tx_seq = seq.next(transaction)?;
    let topic_ids = {
        let mut statement = transaction.prepare(
            "SELECT topic_id FROM topics
             WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
        )?;
        let rows = statement.query_map(params![key.owner_type.as_str(), key.owner_id], |row| {
            row.get(0)
        })?;
        rows.collect::<rusqlite::Result<Vec<String>>>()?
    };
    for topic_id in topic_ids {
        mark_topic_deleted(
            transaction,
            &TopicKey {
                owner_type: key.owner_type,
                owner_id: key.owner_id.clone(),
                topic_id,
            },
            deleted_at,
            seq,
        )?;
    }
    transaction.execute(
        "UPDATE owners SET change_seq=?4, deleted_at=?3, updated_at=?3
         WHERE owner_type=?1 AND owner_id=?2 AND deleted_at IS NULL",
        params![
            key.owner_type.as_str(),
            key.owner_id,
            deleted_at,
            tx_seq as i64
        ],
    )?;
    mark_avatar_deleted(
        transaction,
        &AvatarKey {
            owner_type: avatar_owner_type_from_owner(key.owner_type),
            owner_id: key.owner_id.clone(),
        },
        deleted_at,
        seq,
    )?;
    Ok(true)
}

fn mark_topic_deleted(
    transaction: &Transaction<'_>,
    key: &TopicKey,
    deleted_at: i64,
    seq: &mut TxSeqAllocator,
) -> Result<()> {
    let topic_state: Option<(i64, Option<i64>)> = transaction
        .query_row(
            "SELECT topic_row_id, deleted_at FROM topics
             WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3",
            params![key.owner_type.as_str(), key.owner_id, key.topic_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((topic_row_id, prev_deleted_at)) = topic_state else {
        return Ok(());
    };
    let has_active_messages: bool = transaction.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM messages WHERE topic_row_id=?1 AND deleted_at IS NULL
         )",
        [topic_row_id],
        |row| row.get(0),
    )?;
    let is_live_topic = prev_deleted_at.is_none();

    if !is_live_topic && !has_active_messages {
        return Ok(());
    }

    let tx_seq = seq.next(transaction)?;
    let revision = next_global_revision(transaction)?;
    if has_active_messages {
        transaction.execute(
            "UPDATE messages SET
                change_seq=?3,
                deleted_at=?2,
                hub_ordinal=NULL,
                updated_at=MAX(updated_at, ?2)
             WHERE topic_row_id=?1 AND deleted_at IS NULL",
            params![topic_row_id, deleted_at, tx_seq as i64],
        )?;
    }

    transaction.execute(
        "UPDATE topics SET
            deleted_at=?2,
            updated_at=MAX(updated_at, ?2),
            content_revision=?3,
            change_seq=?4,
            msg_change_seq=?4,
            message_count=0,
            hub_message_count=0,
            last_message_at=0,
            source_mtime_ns=0,
            source_size=0,
            source_hash=NULL
         WHERE topic_row_id=?1",
        params![topic_row_id, deleted_at, revision, tx_seq as i64],
    )?;

    Ok(())
}

pub(crate) fn parse_owner_type(value: String) -> OwnerType {
    if value == "group" {
        OwnerType::Group
    } else {
        OwnerType::Agent
    }
}

pub(crate) fn parse_avatar_owner_type(value: String) -> AvatarOwnerType {
    match value.as_str() {
        "group" => AvatarOwnerType::Group,
        "user" => AvatarOwnerType::User,
        _ => AvatarOwnerType::Agent,
    }
}

const fn avatar_owner_type_from_owner(owner_type: OwnerType) -> AvatarOwnerType {
    match owner_type {
        OwnerType::Agent => AvatarOwnerType::Agent,
        OwnerType::Group => AvatarOwnerType::Group,
    }
}
