use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Weak},
    time::{Duration, UNIX_EPOCH},
};

use crate::{
    config::ServiceConfig,
    domain::{
        AvatarKey, AvatarOwnerType, ExistingMessageSnapshot, OwnerKey, OwnerRecord, OwnerType,
        PreparedIngestMessage, TopicDefinition, TopicKey, TopicSource,
    },
    storage::{
        extract_owner_hub_metadata, is_sidechat_topic, now_ms, AvatarSourceState, Database,
        IngestCommit, OwnerHubMetadata, SearchUpdate,
    },
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use sha2::{Digest, Sha256};
use tokio::time::sleep;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SnapshotStale(pub String);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileStats {
    pub owners_seen: usize,
    pub owners_deleted: usize,
    pub avatars_seen: usize,
    pub avatars_deleted: usize,
    pub avatars_hashed: usize,
    pub avatars_skipped: usize,
    pub topics_seen: usize,
    pub files_checked: usize,
    pub files_skipped: usize,
    pub files_ingested: usize,
    pub files_deleted: usize,
    pub files_invalid: usize,
    pub messages_ingested: usize,
    pub messages_deleted: usize,
    pub duration_ms: i64,
}

struct OwnerCandidate {
    key: OwnerKey,
    config_path: PathBuf,
}

struct ConfiguredOwner {
    record: OwnerRecord,
    owner_mode: String,
    metadata_json: String,
    archived_topics: Vec<TopicDefinition>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct AvatarFileVersion {
    mtime_ms: f64,
    file_size: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AvatarReconcileOutcome {
    Missing,
    Hashed,
    Skipped,
}

#[derive(Debug, Default)]
struct AvatarReconcileStats {
    seen: usize,
    deleted: usize,
    hashed: usize,
    skipped: usize,
}

#[derive(Clone)]
pub struct Reconciler {
    config: Arc<ServiceConfig>,
    database: Database,
    topic_locks: Arc<parking_lot::Mutex<HashMap<TopicKey, Weak<tokio::sync::Mutex<()>>>>>,
}

impl Reconciler {
    pub fn new(config: Arc<ServiceConfig>, database: Database) -> Self {
        Self {
            config,
            database,
            topic_locks: Arc::new(parking_lot::Mutex::new(HashMap::new())),
        }
    }

    fn topic_lock(&self, key: &TopicKey) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.topic_locks.lock();
        if let Some(existing) = locks.get(key).and_then(Weak::upgrade) {
            return existing;
        }
        if locks.len() > 256 {
            locks.retain(|_, weak| weak.strong_count() > 0);
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(key.clone(), Arc::downgrade(&lock));
        lock
    }

    /// Fast single-topic SQLite mirror path that only serializes on the target topic's
    /// lock (never contending on the global full-reconcile lock).
    pub async fn mirror_topic_now(&self, topic: &TopicKey) -> Result<Option<IngestCommit>> {
        let path = self
            .config
            .user_data_dir
            .join(&topic.owner_id)
            .join("topics")
            .join(&topic.topic_id)
            .join("history.json");
        self.ingest_path(&path, "chat-core").await
    }

    /// Zero-reread single-topic SQLite mirror accepting the exact in-memory `history.json` bytes
    /// and `(prev_source_hash, source_hash)` just committed by [`crate::core::history::History`].
    /// Eliminates secondary disk read + full-file SHA-256 and avoids same-millisecond equal-length
    /// `mtime_ns + file_size` shortcut blind spots while staying linearizable if superseded.
    pub async fn mirror_topic_bytes(
        &self,
        topic: &TopicKey,
        prev_source_hash: &str,
        source_hash: &str,
        bytes: Arc<[u8]>,
    ) -> Result<Option<IngestCommit>> {
        let path = self
            .config
            .user_data_dir
            .join(&topic.owner_id)
            .join("topics")
            .join(&topic.topic_id)
            .join("history.json");
        if !path.is_file()
            || self.topic_blocks_active_projection(&topic.owner_id, &topic.topic_id)?
        {
            return Ok(None);
        }

        let mut max_seq: Option<u64> = None;
        let source = if let Some(source) = self.database.live_topic_source_by_path(&path)? {
            source
        } else {
            let ConfiguredOwner {
                record,
                owner_mode,
                metadata_json,
                archived_topics,
            } = self.configured_owner_by_id(&topic.owner_id)?;
            let owner = self.effective_owner(record)?;
            let hub_meta =
                self.build_owner_hub_metadata(&owner, owner_mode, metadata_json, archived_topics);
            let topic_def = owner
                .topics
                .iter()
                .find(|item| item.topic_id == topic.topic_id)
                .cloned()
                .with_context(|| {
                    format!(
                        "physical history topic {} disappeared while preparing mirror",
                        topic.topic_id
                    )
                })?;
            let source = self.topic_source(&owner, &topic_def);
            max_seq = merge_max_seq(
                max_seq,
                self.database.upsert_owner_projected_with_options(
                    &owner,
                    &hub_meta,
                    &self.config.user_data_dir,
                    &HashSet::new(),
                    false,
                )?,
            );
            source
        };

        let result = self
            .ingest_source_with_in_memory_bytes(&source, prev_source_hash, source_hash, &bytes)
            .await;
        match result {
            Ok((commit, seq)) => {
                max_seq = merge_max_seq(max_seq, seq);
                self.database.publish_seq(max_seq);
                Ok(commit)
            }
            Err(error) => {
                self.database.publish_seq(max_seq);
                Err(error)
            }
        }
    }

    pub fn config(&self) -> &Arc<ServiceConfig> {
        &self.config
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub async fn reconcile(&self) -> Result<ReconcileStats> {
        let started = now_ms();
        let owner_candidates = self.scan_owner_candidates()?;
        let mut live_owner_keys = HashSet::new();
        let mut active_owner_keys = HashSet::new();
        let mut stats = ReconcileStats::default();

        for candidate in owner_candidates {
            let candidate_key = candidate.key.clone();
            let configured_owner = match self.owner_from_candidate(candidate) {
                Ok(Some(owner)) => owner,
                Ok(None) => continue,
                Err(error) => {
                    stats.files_invalid += 1;
                    // Retain the candidate key as active/live so a transient or malformed
                    // config.json does not falsely tombstone the owner or its avatar.
                    active_owner_keys.insert(candidate_key.clone());
                    live_owner_keys.insert(candidate_key.clone());
                    tracing::warn!(
                        owner_type = %candidate_key.owner_type,
                        owner_id = %candidate_key.owner_id,
                        error = ?error,
                        "skipping owner during reconcile due to config parse error"
                    );
                    continue;
                }
            };
            stats.owners_seen += 1;
            active_owner_keys.insert(configured_owner.record.key.clone());
            match self
                .reconcile_owner_record(configured_owner, &mut stats)
                .await
            {
                Ok(Some(key)) => {
                    live_owner_keys.insert(key);
                }
                Ok(None) => {}
                Err(error) => {
                    stats.files_invalid += 1;
                    live_owner_keys.insert(candidate_key.clone());
                    tracing::warn!(
                        owner_type = %candidate_key.owner_type,
                        owner_id = %candidate_key.owner_id,
                        error = ?error,
                        "skipping owner during reconcile due to reconcile error"
                    );
                }
            }
        }

        stats.owners_deleted = self.database.reconcile_missing_owners(&active_owner_keys)?;
        let avatar_stats = self.reconcile_avatars(&live_owner_keys)?;
        stats.avatars_seen = avatar_stats.seen;
        stats.avatars_deleted = avatar_stats.deleted;
        stats.avatars_hashed = avatar_stats.hashed;
        stats.avatars_skipped = avatar_stats.skipped;

        stats.duration_ms = now_ms() - started;
        Ok(stats)
    }

    async fn reconcile_owner_record(
        &self,
        configured_owner: ConfiguredOwner,
        stats: &mut ReconcileStats,
    ) -> Result<Option<OwnerKey>> {
        let ConfiguredOwner {
            record,
            owner_mode,
            metadata_json,
            archived_topics,
        } = configured_owner;
        let owner = self.effective_owner(record)?;
        let hub_meta =
            self.build_owner_hub_metadata(&owner, owner_mode, metadata_json, archived_topics);

        let mut max_seq: Option<u64> = None;
        let mut pre_ingested_topics: HashSet<String> = HashSet::new();
        let currently_archived = self
            .database
            .archived_topic_ids_for_owner(&owner.key)
            .unwrap_or_default();

        // Single-watermark unarchive barrier: while `is_archived` is still `1` in SQLite,
        // pre-ingest active `topics/<topic>/history.json` messages so no concurrent reader ever
        // observes `is_archived = 0` with empty/zero message counts.
        if !currently_archived.is_empty() {
            for topic in &owner.topics {
                if !currently_archived.contains(&topic.topic_id) {
                    continue;
                }
                let source = self.topic_source(&owner, topic);
                if let Ok((Some(commit), seq)) = self
                    .ingest_source_if_changed_inner(&source, false, true)
                    .await
                {
                    max_seq = merge_max_seq(max_seq, seq);
                    stats.topics_seen += 1;
                    stats.files_checked += 1;
                    stats.files_ingested += usize::from(commit.changed);
                    stats.files_skipped += usize::from(!commit.changed);
                    stats.messages_ingested += commit.message_count;
                    pre_ingested_topics.insert(topic.topic_id.clone());
                }
            }
        }

        let catalog_seq = self.database.upsert_owner_projected_with_options(
            &owner,
            &hub_meta,
            &self.config.user_data_dir,
            &pre_ingested_topics,
            false,
        )?;
        max_seq = merge_max_seq(max_seq, catalog_seq);

        for topic in &owner.topics {
            if pre_ingested_topics.contains(&topic.topic_id) {
                continue;
            }
            let source = self.topic_source(&owner, topic);
            stats.topics_seen += 1;
            stats.files_checked += 1;

            match self
                .ingest_source_if_changed_inner(&source, false, false)
                .await
            {
                Ok((Some(commit), seq)) => {
                    max_seq = merge_max_seq(max_seq, seq);
                    stats.files_ingested += usize::from(commit.changed);
                    stats.files_skipped += usize::from(!commit.changed);
                    stats.messages_ingested += commit.message_count;
                }
                Ok((None, _)) => {
                    if self.database.mark_history_source_missing(&source)? {
                        stats.files_invalid += 1;
                        tracing::warn!(
                            owner_type = %source.key.owner_type,
                            owner_id = %source.key.owner_id,
                            topic_id = %source.key.topic_id,
                            "previously indexed history source is missing"
                        );
                    } else {
                        stats.files_skipped += 1;
                    }
                }
                Err(error) => {
                    stats.files_invalid += 1;
                    tracing::warn!(
                        owner_type = %source.key.owner_type,
                        owner_id = %source.key.owner_id,
                        topic_id = %source.key.topic_id,
                        error = ?error,
                        "history source was not ingested"
                    );
                }
            }
        }

        self.database.publish_seq(max_seq);
        Ok(Some(owner.key))
    }

    pub async fn reconcile_owner_key(&self, key: &OwnerKey) -> Result<ReconcileStats> {
        let started = now_ms();
        let mut stats = ReconcileStats::default();
        match self.configured_owner_for_key(key)? {
            Some(owner) => {
                stats.owners_seen = 1;
                if let Some(live_key) = self.reconcile_owner_record(owner, &mut stats).await? {
                    let avatar_key = AvatarKey {
                        owner_type: match live_key.owner_type {
                            OwnerType::Agent => AvatarOwnerType::Agent,
                            OwnerType::Group => AvatarOwnerType::Group,
                        },
                        owner_id: live_key.owner_id,
                    };
                    let previous = self.database.avatar_source_state(&avatar_key)?;
                    match self.commit_physical_avatar(&avatar_key, previous.as_ref(), now_ms())? {
                        AvatarReconcileOutcome::Missing => {
                            if previous.as_ref().is_some_and(|st| st.deleted_at.is_none())
                                && self
                                    .database
                                    .mark_physical_avatar_missing(&avatar_key, now_ms())?
                            {
                                stats.avatars_deleted = 1;
                            }
                        }
                        AvatarReconcileOutcome::Hashed => {
                            stats.avatars_seen = 1;
                            stats.avatars_hashed = 1;
                        }
                        AvatarReconcileOutcome::Skipped => {
                            stats.avatars_seen = 1;
                            stats.avatars_skipped = 1;
                        }
                    }
                }
            }
            None => {
                stats.owners_deleted = usize::from(self.database.reconcile_missing_owner(key)?);
            }
        }
        stats.duration_ms = now_ms() - started;
        Ok(stats)
    }

    pub fn reconcile_avatar_key(&self, key: &AvatarKey) -> Result<bool> {
        if self.physical_avatar_path(key).is_some() {
            self.commit_avatar(key)?;
            return Ok(true);
        }
        self.database.mark_physical_avatar_missing(key, now_ms())?;
        Ok(false)
    }

    pub fn commit_avatar(&self, key: &AvatarKey) -> Result<()> {
        if let Some(owner_type) = key.owner_type.owner_type() {
            let parent_is_committed = self
                .database
                .owner_by_id(owner_type, &key.owner_id)?
                .is_some();
            if !parent_is_committed {
                let config_path = match key.owner_type {
                    AvatarOwnerType::Agent => self.config.agents_dir.join(&key.owner_id),
                    AvatarOwnerType::Group => self.config.groups_dir.join(&key.owner_id),
                    AvatarOwnerType::User => unreachable!(),
                }
                .join("config.json");
                anyhow::ensure!(
                    config_path.is_file(),
                    "avatar parent has not been committed and has no physical config"
                );
            }
        }

        let path = self
            .physical_avatar_path(key)
            .with_context(|| format!("avatar file is missing for {}", key.wire_id()))?;
        let (hash, version) = stable_avatar_hash(&path, None)?;
        self.database.upsert_avatar(
            key,
            &path,
            &hash,
            version.mtime_ms,
            version.file_size,
            now_ms(),
        )?;
        Ok(())
    }

    fn reconcile_avatars(&self, live_owners: &HashSet<OwnerKey>) -> Result<AvatarReconcileStats> {
        let detected_at = now_ms();
        let mut active = HashSet::new();
        let sources = self.database.avatar_source_states()?;
        let mut stats = AvatarReconcileStats::default();

        let user_key = AvatarKey {
            owner_type: AvatarOwnerType::User,
            owner_id: "user_avatar".to_string(),
        };
        match self.commit_physical_avatar(&user_key, sources.get(&user_key), detected_at)? {
            AvatarReconcileOutcome::Missing => {}
            AvatarReconcileOutcome::Hashed => {
                active.insert(user_key);
                stats.seen += 1;
                stats.hashed += 1;
            }
            AvatarReconcileOutcome::Skipped => {
                active.insert(user_key);
                stats.seen += 1;
                stats.skipped += 1;
            }
        }

        for owner in live_owners {
            let key = AvatarKey {
                owner_type: match owner.owner_type {
                    OwnerType::Agent => AvatarOwnerType::Agent,
                    OwnerType::Group => AvatarOwnerType::Group,
                },
                owner_id: owner.owner_id.clone(),
            };
            match self.commit_physical_avatar(&key, sources.get(&key), detected_at)? {
                AvatarReconcileOutcome::Missing => {}
                AvatarReconcileOutcome::Hashed => {
                    active.insert(key);
                    stats.seen += 1;
                    stats.hashed += 1;
                }
                AvatarReconcileOutcome::Skipped => {
                    active.insert(key);
                    stats.seen += 1;
                    stats.skipped += 1;
                }
            }
        }

        stats.deleted = self
            .database
            .reconcile_missing_avatars(&active, detected_at)?;
        Ok(stats)
    }

    fn commit_physical_avatar(
        &self,
        key: &AvatarKey,
        previous: Option<&AvatarSourceState>,
        detected_at: i64,
    ) -> Result<AvatarReconcileOutcome> {
        let Some(path) = self.physical_avatar_path(key) else {
            return Ok(AvatarReconcileOutcome::Missing);
        };
        let version = avatar_file_version(&path)
            .with_context(|| format!("failed to stat avatar {}", path.display()))?;
        if previous.is_some_and(|state| avatar_source_is_current(state, &path, version)) {
            return Ok(AvatarReconcileOutcome::Skipped);
        }
        let (hash, version) = stable_avatar_hash(&path, Some(version))?;
        self.database.upsert_avatar(
            key,
            &path,
            &hash,
            version.mtime_ms,
            version.file_size,
            detected_at,
        )?;
        Ok(AvatarReconcileOutcome::Hashed)
    }

    fn physical_avatar_path(&self, key: &AvatarKey) -> Option<std::path::PathBuf> {
        if key.owner_type == AvatarOwnerType::User {
            let path = self.config.user_data_dir.join("user_avatar.png");
            return path.is_file().then_some(path);
        }
        let directory = match key.owner_type {
            AvatarOwnerType::Agent => self.config.agents_dir.join(&key.owner_id),
            AvatarOwnerType::Group => self.config.groups_dir.join(&key.owner_id),
            AvatarOwnerType::User => unreachable!(),
        };
        for extension in ["png", "jpg", "jpeg", "webp", "gif"] {
            let path = directory.join(format!("avatar.{extension}"));
            if path.is_file() {
                return Some(path);
            }
        }
        None
    }

    pub async fn ingest_path(&self, path: &Path, _origin: &str) -> Result<Option<IngestCommit>> {
        let Some((owner_id, topic_id)) = parse_history_path(&self.config.user_data_dir, path)
        else {
            return Ok(None);
        };
        if !path.is_file() || self.topic_blocks_active_projection(&owner_id, &topic_id)? {
            return Ok(None);
        }

        if let Some(source) = self.database.live_topic_source_by_path(path)? {
            return self.ingest_source_if_changed(&source).await;
        }

        let ConfiguredOwner {
            record,
            owner_mode,
            metadata_json,
            archived_topics,
        } = self.configured_owner_by_id(&owner_id)?;
        let owner = self.effective_owner(record)?;
        let hub_meta =
            self.build_owner_hub_metadata(&owner, owner_mode, metadata_json, archived_topics);

        let topic = owner
            .topics
            .iter()
            .find(|topic| topic.topic_id == topic_id)
            .cloned()
            .with_context(|| {
                format!("physical history topic {topic_id} disappeared while preparing ingestion")
            })?;
        let source = self.topic_source(&owner, &topic);
        let mut max_seq = self.database.upsert_owner_projected_with_options(
            &owner,
            &hub_meta,
            &self.config.user_data_dir,
            &HashSet::new(),
            false,
        )?;
        match self
            .ingest_source_if_changed_inner(&source, false, false)
            .await
        {
            Ok((commit, seq)) => {
                max_seq = merge_max_seq(max_seq, seq);
                self.database.publish_seq(max_seq);
                Ok(commit)
            }
            Err(error) => {
                self.database.publish_seq(max_seq);
                Err(error)
            }
        }
    }

    fn topic_blocks_active_projection(&self, owner_id: &str, topic_id: &str) -> Result<bool> {
        let owner = self.config.user_data_dir.join(owner_id);
        for candidate in [
            owner
                .join("topic-archive-intents")
                .join(format!("{topic_id}.json")),
            owner.join("archived-topics").join(topic_id),
            owner
                .join("topic-archive-tombstones")
                .join(format!("{topic_id}.json")),
        ] {
            match fs::symlink_metadata(&candidate) {
                Ok(_) => return Ok(true),
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!("cannot read topic state at {}", candidate.display())
                    })
                }
            }
        }
        Ok(false)
    }

    fn effective_owner(&self, mut configured_owner: OwnerRecord) -> Result<OwnerRecord> {
        let owner_id = &configured_owner.key.owner_id;
        let mut physical_topic_ids = Vec::new();
        for topic_id in self.physical_topic_ids(owner_id)? {
            if !self.topic_blocks_active_projection(owner_id, &topic_id)? {
                physical_topic_ids.push(topic_id);
            }
        }
        let physical_topic_set = physical_topic_ids.iter().cloned().collect::<HashSet<_>>();
        let mut recovered_topics = Vec::new();
        let mut configured_topics = Vec::new();
        let mut active_topic_ids = HashSet::new();
        for topic in std::mem::take(&mut configured_owner.topics) {
            if !physical_topic_set.contains(&topic.topic_id)
                || !active_topic_ids.insert(topic.topic_id.clone())
            {
                continue;
            }
            let key = TopicKey {
                owner_type: configured_owner.key.owner_type,
                owner_id: configured_owner.key.owner_id.clone(),
                topic_id: topic.topic_id.clone(),
            };
            let normalized = self.normalize_recovered_timestamp(&key, topic)?;
            if is_synthetic_recovered_topic(&normalized) {
                recovered_topics.push(normalized);
            } else {
                configured_topics.push(normalized);
            }
        }

        for topic_id in physical_topic_ids {
            if active_topic_ids.contains(&topic_id) {
                continue;
            }
            let history_path = self
                .config
                .user_data_dir
                .join(&configured_owner.key.owner_id)
                .join("topics")
                .join(&topic_id)
                .join("history.json");
            if !history_path.is_file() {
                continue;
            }
            let key = TopicKey {
                owner_type: configured_owner.key.owner_type,
                owner_id: configured_owner.key.owner_id.clone(),
                topic_id: topic_id.clone(),
            };
            if let Some(mut recovered) = self.database.topic_recovery_definition(&key)? {
                recovered = self.normalize_recovered_timestamp(&key, recovered)?;
                recovered_topics.push(recovered);
                active_topic_ids.insert(topic_id);
                continue;
            }
            let recovered_name = format!("Recovered: {topic_id}");
            let created_at = self.recovery_timestamp(&key)?;
            let metadata = if key.owner_type == OwnerType::Agent {
                serde_json::json!({
                    "id": topic_id.clone(),
                    "name": recovered_name.clone(),
                    "createdAt": created_at,
                    "locked": true,
                    "unread": false,
                    "creatorSource": "recovery"
                })
            } else {
                serde_json::json!({
                    "id": topic_id.clone(),
                    "name": recovered_name.clone(),
                    "createdAt": created_at
                })
            };
            recovered_topics.push(TopicDefinition {
                topic_id,
                display_name: Some(recovered_name),
                created_at: Some(created_at),
                metadata,
            });
            active_topic_ids.insert(key.topic_id);
        }

        recovered_topics.extend(configured_topics);
        configured_owner.topics = recovered_topics;
        Ok(configured_owner)
    }

    fn normalize_recovered_timestamp(
        &self,
        key: &TopicKey,
        mut topic: TopicDefinition,
    ) -> Result<TopicDefinition> {
        if !is_synthetic_recovered_topic(&topic) {
            return Ok(topic);
        }
        let created_at = self.recovery_timestamp(key)?;
        topic.created_at = Some(created_at);
        let metadata = topic
            .metadata
            .as_object_mut()
            .context("recovered topic metadata must be an object")?;
        metadata.insert("createdAt".to_string(), Value::Number(created_at.into()));
        Ok(topic)
    }

    fn recovery_timestamp(&self, key: &TopicKey) -> Result<i64> {
        if let Some(timestamp) = topic_timestamp_from_id(&key.topic_id) {
            return Ok(timestamp);
        }
        let history_path = self
            .config
            .user_data_dir
            .join(&key.owner_id)
            .join("topics")
            .join(&key.topic_id)
            .join("history.json");
        let metadata = match fs::metadata(&history_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to inspect {}", history_path.display()));
            }
        };
        if !metadata.is_file() {
            return Ok(0);
        }
        Ok(metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
            .unwrap_or(0))
    }

    fn physical_topic_ids(&self, owner_id: &str) -> Result<Vec<String>> {
        let topics_directory = self.config.user_data_dir.join(owner_id).join("topics");
        let metadata = match fs::metadata(&topics_directory) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to inspect {}", topics_directory.display()));
            }
        };
        anyhow::ensure!(
            metadata.is_dir(),
            "physical topics path is not a directory: {}",
            topics_directory.display()
        );

        let mut topic_ids = Vec::new();
        for entry in fs::read_dir(&topics_directory)
            .with_context(|| format!("failed to read {}", topics_directory.display()))?
        {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                topic_ids.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        topic_ids.sort();
        Ok(topic_ids)
    }

    fn scan_owner_candidates(&self) -> Result<Vec<OwnerCandidate>> {
        let mut candidates = Vec::new();
        self.scan_owner_directory_candidates(
            OwnerType::Agent,
            &self.config.agents_dir,
            &mut candidates,
        )?;
        self.scan_owner_directory_candidates(
            OwnerType::Group,
            &self.config.groups_dir,
            &mut candidates,
        )?;
        Ok(candidates)
    }

    fn build_owner_hub_metadata(
        &self,
        owner: &OwnerRecord,
        owner_mode: String,
        metadata_json: String,
        archived_topics: Vec<TopicDefinition>,
    ) -> OwnerHubMetadata {
        let mut sidechat_topic_ids = HashSet::new();
        for topic in &owner.topics {
            let source = self.topic_source(owner, topic);
            if is_sidechat_topic(&topic.topic_id, &source.source_path) {
                sidechat_topic_ids.insert(topic.topic_id.clone());
            }
        }
        OwnerHubMetadata {
            owner_mode,
            metadata_json,
            sidechat_topic_ids,
            archived_topics,
        }
    }

    fn configured_owner_by_id(&self, owner_id: &str) -> Result<ConfiguredOwner> {
        for owner_type in [OwnerType::Agent, OwnerType::Group] {
            let key = OwnerKey {
                owner_type,
                owner_id: owner_id.to_string(),
            };
            if let Some(owner) = self.configured_owner_for_key(&key)? {
                return Ok(owner);
            }
        }
        anyhow::bail!("history owner {owner_id} has no Agent or Group config")
    }

    fn configured_owner_for_key(&self, key: &OwnerKey) -> Result<Option<ConfiguredOwner>> {
        let directory = match key.owner_type {
            OwnerType::Agent => &self.config.agents_dir,
            OwnerType::Group => &self.config.groups_dir,
        };
        let owner_directory = directory.join(&key.owner_id);
        if !owner_directory.is_dir() {
            return Ok(None);
        }
        let config_path = owner_directory.join("config.json");
        if config_path.is_file() {
            match parse_owner_config_projected(key.owner_type, key.owner_id.clone(), &config_path) {
                Ok(owner) => return Ok(Some(owner)),
                Err(error) => {
                    tracing::warn!(
                        owner_type = %key.owner_type,
                        owner_id = %key.owner_id,
                        config_path = %config_path.display(),
                        error = ?error,
                        "owner config is invalid; checking physical topics for recovery"
                    );
                    if let Some(owner) =
                        self.recovery_owner(key.owner_type, key.owner_id.clone(), config_path)?
                    {
                        return Ok(Some(owner));
                    }
                    return Err(error);
                }
            }
        }
        self.recovery_owner(key.owner_type, key.owner_id.clone(), config_path)
    }

    fn scan_owner_directory_candidates(
        &self,
        owner_type: OwnerType,
        directory: &Path,
        candidates: &mut Vec<OwnerCandidate>,
    ) -> Result<()> {
        if !directory.exists() {
            return Ok(());
        }

        for entry in fs::read_dir(directory)
            .with_context(|| format!("failed to read {}", directory.display()))?
        {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let owner_id = entry.file_name().to_string_lossy().to_string();
            let config_path = entry.path().join("config.json");
            candidates.push(OwnerCandidate {
                key: OwnerKey {
                    owner_type,
                    owner_id,
                },
                config_path,
            });
        }
        Ok(())
    }

    fn owner_from_candidate(&self, candidate: OwnerCandidate) -> Result<Option<ConfiguredOwner>> {
        let OwnerCandidate { key, config_path } = candidate;
        if !config_path.is_file() {
            tracing::warn!(
                owner_type = %key.owner_type,
                owner_id = %key.owner_id,
                config_path = %config_path.display(),
                "owner config is missing; checking physical topics for recovery"
            );
            return self.recovery_owner(key.owner_type, key.owner_id, config_path);
        }

        match parse_owner_config_projected(key.owner_type, key.owner_id.clone(), &config_path) {
            Ok(owner) => Ok(Some(owner)),
            Err(error) => {
                tracing::warn!(
                    owner_type = %key.owner_type,
                    owner_id = %key.owner_id,
                    config_path = %config_path.display(),
                    error = ?error,
                    "owner config is invalid; checking physical topics for recovery"
                );
                self.recovery_owner(key.owner_type, key.owner_id, config_path)
            }
        }
    }

    fn recovery_owner(
        &self,
        owner_type: OwnerType,
        owner_id: String,
        config_path: impl Into<std::path::PathBuf>,
    ) -> Result<Option<ConfiguredOwner>> {
        if self.physical_topic_ids(&owner_id)?.is_empty() {
            return Ok(None);
        }
        let display_name = self
            .database
            .owner_by_id(owner_type, &owner_id)?
            .map(|(_, display_name)| display_name)
            .unwrap_or_else(|| owner_id.clone());
        let (owner_mode, metadata_json) = self
            .database
            .owner_hub_metadata(owner_type, &owner_id)?
            .unwrap_or_else(|| {
                (
                    String::new(),
                    serde_json::json!({ "name": display_name.clone() }).to_string(),
                )
            });
        Ok(Some(ConfiguredOwner {
            record: OwnerRecord {
                key: OwnerKey {
                    owner_type,
                    owner_id,
                },
                display_name,
                config_path: config_path.into(),
                topics: Vec::new(),
            },
            owner_mode,
            metadata_json,
            archived_topics: Vec::new(),
        }))
    }

    fn topic_source(&self, owner: &OwnerRecord, topic: &TopicDefinition) -> TopicSource {
        TopicSource {
            key: TopicKey {
                owner_type: owner.key.owner_type,
                owner_id: owner.key.owner_id.clone(),
                topic_id: topic.topic_id.clone(),
            },
            source_path: self
                .config
                .user_data_dir
                .join(&owner.key.owner_id)
                .join("topics")
                .join(&topic.topic_id)
                .join("history.json"),
        }
    }

    async fn ingest_source_if_changed(&self, source: &TopicSource) -> Result<Option<IngestCommit>> {
        self.ingest_source_if_changed_inner(source, true, false)
            .await
            .map(|(commit, _)| commit)
    }

    async fn ingest_source_if_changed_inner(
        &self,
        source: &TopicSource,
        publish: bool,
        force_read: bool,
    ) -> Result<(Option<IngestCommit>, Option<u64>)> {
        let topic_lock = self.topic_lock(&source.key);
        let _topic_guard = topic_lock.lock().await;
        if !source.source_path.exists() {
            return Ok((None, None));
        }

        let metadata = fs::metadata(&source.source_path)?;
        if !metadata.is_file() || metadata.len() == 0 {
            anyhow::bail!("history source is empty or not a regular file");
        }
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos().min(i64::MAX as u128) as i64)
            .unwrap_or(0);
        let file_size = metadata.len().min(i64::MAX as u64) as i64;

        if !force_read {
            if let Some(previous) = self.database.topic_source_fingerprint(&source.key)? {
                if mtime_ns != 0
                    && previous.source_mtime_ns == mtime_ns
                    && previous.source_size == file_size
                    && previous.source_hash.is_some()
                {
                    let wm = self.database.topic_watermark_state(&source.key)?.unwrap_or(
                        crate::storage::TopicWatermarkState {
                            topic_row_id: previous.topic_row_id,
                            ..Default::default()
                        },
                    );
                    return Ok((
                        Some(IngestCommit {
                            topic_row_id: wm.topic_row_id,
                            revision: wm.content_revision,
                            changed: false,
                            search_update: SearchUpdate::for_revision_gap(
                                wm.content_revision,
                                wm.indexed_revision,
                            ),
                            message_count: wm.message_count,
                            hub_message_count: wm.hub_message_count,
                            msg_change_seq: wm.msg_change_seq,
                            history_reset_seq: wm.history_reset_seq,
                        }),
                        None,
                    ));
                }
            }
        }

        let (bytes, mtime_ns, file_size) =
            read_stable_file(&source.source_path, (mtime_ns, file_size)).await?;
        self.ingest_bytes_locked(source, &bytes, mtime_ns, file_size, None, publish)
    }

    async fn ingest_source_with_in_memory_bytes(
        &self,
        source: &TopicSource,
        prev_source_hash: &str,
        source_hash: &str,
        bytes: &[u8],
    ) -> Result<(Option<IngestCommit>, Option<u64>)> {
        let topic_lock = self.topic_lock(&source.key);
        let _topic_guard = topic_lock.lock().await;
        if !source.source_path.exists() {
            return Ok((None, None));
        }

        let target_hash_bytes = decode_sha256_hex(source_hash);
        let prev_hash_bytes = decode_sha256_hex(prev_source_hash);

        let previous = self.database.topic_source_fingerprint(&source.key)?;
        if let Some(ref prev) = previous {
            if prev.source_hash.is_some() && prev.source_hash == target_hash_bytes {
                let wm = self.database.topic_watermark_state(&source.key)?.unwrap_or(
                    crate::storage::TopicWatermarkState {
                        topic_row_id: prev.topic_row_id,
                        ..Default::default()
                    },
                );
                return Ok((
                    Some(IngestCommit {
                        topic_row_id: wm.topic_row_id,
                        revision: wm.content_revision,
                        changed: false,
                        search_update: SearchUpdate::for_revision_gap(
                            wm.content_revision,
                            wm.indexed_revision,
                        ),
                        message_count: wm.message_count,
                        hub_message_count: wm.hub_message_count,
                        msg_change_seq: wm.msg_change_seq,
                        history_reset_seq: wm.history_reset_seq,
                    }),
                    None,
                ));
            }
        }

        let can_use_in_memory = match previous.as_ref().and_then(|p| p.source_hash) {
            None => true,
            Some(stored_hash) => prev_hash_bytes == Some(stored_hash),
        };
        let (disk_mtime_ns, disk_file_size) =
            source_file_version(&source.source_path).unwrap_or((0, 0));
        if can_use_in_memory && disk_file_size == bytes.len() as i64 {
            return self.ingest_bytes_locked(
                source,
                bytes,
                disk_mtime_ns,
                bytes.len() as i64,
                target_hash_bytes,
                false,
            );
        }

        // Another concurrent write superseded `prev_source_hash` before we acquired `topic_lock`;
        // read the latest stable disk version (bypassing `mtime_ns + file_size` shortcut) so SQLite
        // never regresses to an older snapshot.
        if disk_file_size <= 0 {
            return Ok((None, None));
        }
        let (fresh_bytes, mtime_ns, file_size) =
            read_stable_file(&source.source_path, (disk_mtime_ns, disk_file_size)).await?;
        self.ingest_bytes_locked(source, &fresh_bytes, mtime_ns, file_size, None, false)
    }

    fn ingest_bytes_locked(
        &self,
        source: &TopicSource,
        bytes: &[u8],
        mtime_ns: i64,
        file_size: i64,
        precomputed_hash: Option<[u8; 32]>,
        publish: bool,
    ) -> Result<(Option<IngestCommit>, Option<u64>)> {
        let source_hash = precomputed_hash.unwrap_or_else(|| sha256_bytes(bytes));
        if let Some(commit) = self.database.touch_unchanged_topic_source(
            &source.key,
            mtime_ns,
            file_size,
            &source_hash,
        )? {
            return Ok((Some(commit), None));
        }

        let existing = self
            .database
            .existing_message_snapshots(&source.key)
            .unwrap_or_default();
        let raw_bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let messages = prepare_history_messages(
            raw_bytes,
            source.key.owner_type,
            &source.key.owner_id,
            &source.key.topic_id,
            &existing,
        )?;

        self.database
            .ingest_topic_with_publish(
                source,
                &messages,
                mtime_ns,
                file_size,
                &source_hash,
                publish,
            )
            .map(|(commit, seq)| (Some(commit), seq))
    }
}

fn merge_max_seq(current: Option<u64>, next: Option<u64>) -> Option<u64> {
    match (current, next) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn topic_timestamp_from_id(topic_id: &str) -> Option<i64> {
    ["topic_", "group_topic_"]
        .into_iter()
        .find_map(|prefix| topic_id.strip_prefix(prefix))
        .filter(|timestamp| {
            !timestamp.is_empty() && timestamp.bytes().all(|byte| byte.is_ascii_digit())
        })
        .and_then(|timestamp| timestamp.parse::<i64>().ok())
        .filter(|timestamp| (0..=((1_i64 << 53) - 1)).contains(timestamp))
}

fn is_synthetic_recovered_topic(topic: &TopicDefinition) -> bool {
    topic
        .display_name
        .as_deref()
        .and_then(|name| name.strip_prefix("Recovered: "))
        == Some(topic.topic_id.as_str())
}

fn parse_owner_config_projected(
    owner_type: OwnerType,
    owner_id: String,
    config_path: &Path,
) -> Result<ConfiguredOwner> {
    let bytes = fs::read(config_path)
        .with_context(|| format!("failed to read {}", config_path.display()))?;
    let root: Value = serde_json::from_slice(&bytes)
        .with_context(|| format!("invalid JSON in {}", config_path.display()))?;
    let object = root
        .as_object()
        .context("owner config root must be an object")?;
    let display_name = object
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&owner_id)
        .to_string();

    let topic_values = object
        .get("topics")
        .context("owner config requires topics")?
        .as_array()
        .context("owner config topics must be an array")?;
    let mut seen_topic_ids = HashSet::with_capacity(topic_values.len());
    let topics = topic_values
        .iter()
        .enumerate()
        .map(|(ordinal, value)| -> Result<TopicDefinition> {
            let topic = value.as_object().with_context(|| {
                format!("owner config Topic at ordinal {ordinal} must be an object")
            })?;
            let topic_id = topic
                .get("id")
                .and_then(Value::as_str)
                .filter(|topic_id| !topic_id.is_empty())
                .map(str::to_string)
                .with_context(|| {
                    format!("owner config Topic at ordinal {ordinal} requires a string id")
                })?;
            anyhow::ensure!(
                seen_topic_ids.insert(topic_id.clone()),
                "owner config contains duplicate Topic {topic_id}"
            );
            Ok(TopicDefinition {
                topic_id,
                display_name: string_value(topic.get("name")),
                created_at: integer_value(topic.get("createdAt")),
                metadata: value.clone(),
            })
        })
        .collect::<Result<Vec<_>>>()?;

    let mut archived_topics = Vec::new();
    if let Some(archived_values) = object.get("archivedTopics").and_then(Value::as_array) {
        let mut seen_archived_ids = HashSet::with_capacity(archived_values.len());
        for value in archived_values {
            let Some(topic) = value.as_object() else {
                continue;
            };
            let Some(topic_id) = topic
                .get("id")
                .and_then(Value::as_str)
                .filter(|topic_id| !topic_id.is_empty())
                .map(str::to_string)
            else {
                continue;
            };
            if seen_topic_ids.contains(&topic_id) || !seen_archived_ids.insert(topic_id.clone()) {
                continue;
            }
            archived_topics.push(TopicDefinition {
                topic_id,
                display_name: string_value(topic.get("name")),
                created_at: integer_value(topic.get("createdAt")),
                metadata: value.clone(),
            });
        }
    }

    let (owner_mode, metadata_json) = extract_owner_hub_metadata(owner_type, &root);
    Ok(ConfiguredOwner {
        record: OwnerRecord {
            key: OwnerKey {
                owner_type,
                owner_id,
            },
            display_name,
            config_path: config_path.to_path_buf(),
            topics,
        },
        owner_mode,
        metadata_json,
        archived_topics,
    })
}

#[derive(Default, Deserialize)]
struct IdOnlyProbe {
    #[serde(default)]
    id: Option<vcp_hub_contract::LooseString>,
}

/// Zero-DOM raw JSON slice diffing: parses top-level `history.json` array into borrowed
/// `&RawValue` slices, skips unchanged messages via 32-byte `raw_hash` match without deserializing
/// fields, and projects only newly added or modified messages in a single streaming pass.
pub(crate) fn prepare_history_messages<'a>(
    bytes: &'a [u8],
    owner_type: OwnerType,
    owner_id: &str,
    topic_id: &str,
    existing: &[ExistingMessageSnapshot],
) -> Result<Vec<PreparedIngestMessage<'a>>> {
    let raw_items: Vec<&'a RawValue> =
        serde_json::from_slice(bytes).context("history root must be an array")?;
    let mut existing_by_id: HashMap<&str, &ExistingMessageSnapshot> =
        HashMap::with_capacity(existing.len());
    for row in existing {
        existing_by_id.insert(row.msg_id.as_str(), row);
    }

    let mut seen_ids = HashSet::with_capacity(raw_items.len());
    let mut out = Vec::with_capacity(raw_items.len());

    for (ordinal, raw_val) in raw_items.into_iter().enumerate() {
        let raw_json = raw_val.get();
        let trimmed = raw_json.trim_start();
        anyhow::ensure!(
            trimmed.starts_with('{'),
            "Topic {topic_id} message at ordinal {ordinal} must be an object"
        );
        let raw_hash = sha256_bytes(raw_json.as_bytes());

        // Fast path 1: positional `raw_hash` hit -> zero JSON field deserialization.
        if let Some(prev) = existing.get(ordinal).filter(|row| row.raw_hash == raw_hash) {
            anyhow::ensure!(
                seen_ids.insert(prev.msg_id.clone()),
                "history contains duplicate message id {}",
                prev.msg_id
            );
            out.push(PreparedIngestMessage::Reused {
                msg_id: prev.msg_id.clone(),
                ordinal: ordinal as i64,
                raw_hash,
                raw_json,
                hub_visible: prev.hub_visible,
            });
            continue;
        }

        // Fast path 2: shifted message whose `raw_hash` still matches an active row by `id`.
        if !existing_by_id.is_empty() {
            if let Ok(probe) = serde_json::from_str::<IdOnlyProbe>(raw_json) {
                if let Some(id) = probe.id.and_then(|v| v.0).filter(|s| !s.is_empty()) {
                    if let Some(prev) = existing_by_id
                        .get(id.as_str())
                        .filter(|row| row.raw_hash == raw_hash)
                    {
                        anyhow::ensure!(
                            seen_ids.insert(prev.msg_id.clone()),
                            "history contains duplicate message id {}",
                            prev.msg_id
                        );
                        out.push(PreparedIngestMessage::Reused {
                            msg_id: prev.msg_id.clone(),
                            ordinal: ordinal as i64,
                            raw_hash,
                            raw_json,
                            hub_visible: prev.hub_visible,
                        });
                        continue;
                    }
                }
            }
        }

        // Changed or brand-new message: single-pass streaming projection.
        let projected = vcp_hub_contract::project_raw_message_for_storage(
            raw_json,
            owner_type.as_str(),
            owner_id,
        )
        .map_err(|err| anyhow::anyhow!("Topic {topic_id} message at ordinal {ordinal}: {err}"))?;
        anyhow::ensure!(
            seen_ids.insert(projected.msg_id.clone()),
            "history contains duplicate message id {}",
            projected.msg_id
        );
        out.push(PreparedIngestMessage::Projected {
            ordinal: ordinal as i64,
            raw_hash,
            projected,
        });
    }

    Ok(out)
}

pub fn parse_history_path(user_data_dir: &Path, path: &Path) -> Option<(String, String)> {
    let relative = path.strip_prefix(user_data_dir).ok()?;
    let components: Vec<String> = relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_string())
        .collect();
    if components.len() == 4
        && components[1] == "topics"
        && components[3].eq_ignore_ascii_case("history.json")
    {
        Some((components[0].clone(), components[2].clone()))
    } else {
        None
    }
}

pub fn parse_sidechat_marker_path(user_data_dir: &Path, path: &Path) -> Option<(String, String)> {
    let relative = path.strip_prefix(user_data_dir).ok()?;
    let components: Vec<String> = relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_string())
        .collect();
    if components.len() == 4
        && components[1] == "topics"
        && components[3].eq_ignore_ascii_case("sidechat-child.json")
    {
        Some((components[0].clone(), components[2].clone()))
    } else {
        None
    }
}

pub fn is_avatar_path(
    path: &Path,
    agents_dir: &Path,
    groups_dir: &Path,
    user_data_dir: &Path,
) -> bool {
    if path == user_data_dir.join("user_avatar.png") {
        return true;
    }
    [agents_dir, groups_dir].into_iter().any(|root| {
        let Ok(relative) = path.strip_prefix(root) else {
            return false;
        };
        let components = relative.components().collect::<Vec<_>>();
        if components.len() != 2 {
            return false;
        }
        let file_name = components[1].as_os_str().to_string_lossy();
        [
            "avatar.png",
            "avatar.jpg",
            "avatar.jpeg",
            "avatar.webp",
            "avatar.gif",
        ]
        .iter()
        .any(|candidate| file_name.eq_ignore_ascii_case(candidate))
    })
}

async fn read_stable_file(path: &Path, initial: (i64, i64)) -> Result<(Vec<u8>, i64, i64)> {
    let mut delay = Duration::from_millis(75);
    let mut before = Some(initial);
    let mut last_error = None;

    for _ in 0..6 {
        let current = match before.take() {
            Some(current) => Ok(current),
            None => source_file_version(path),
        };
        match current {
            Ok((mtime_ns, file_size)) if file_size > 0 => match fs::read(path) {
                Ok(bytes) => match source_file_version(path) {
                    Ok(after)
                        if after == (mtime_ns, file_size) && bytes.len() == file_size as usize =>
                    {
                        return Ok((bytes, mtime_ns, file_size));
                    }
                    Ok(_) => {}
                    Err(error) => last_error = Some(error),
                },
                Err(error) => last_error = Some(error),
            },
            Ok(_) => anyhow::bail!("history source is empty or not a regular file"),
            Err(error) => last_error = Some(error),
        }
        sleep(delay).await;
        delay = (delay * 2).min(Duration::from_millis(800));
    }

    if let Some(error) = last_error {
        Err(error).with_context(|| format!("failed to read stable file {}", path.display()))
    } else {
        anyhow::bail!("file did not become stable: {}", path.display())
    }
}

pub(crate) fn source_file_version(path: &Path) -> std::io::Result<(i64, i64)> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() {
        return Ok((0, 0));
    }
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0);
    let file_size = metadata.len().min(i64::MAX as u64) as i64;
    Ok((mtime_ns, file_size))
}

/// Fast transient search-text cleaner without HTML parser dependencies.
/// Short-circuits plain text without `<` or `&` to a single whitespace-collapse pass.
pub(crate) fn clean_search_text(value: &str) -> String {
    if !value.contains('<') && !value.contains('&') {
        return collapse_whitespace(value);
    }

    let stripped = strip_html_tags_and_blocks(value);
    if stripped.contains('&') {
        let decoded = html_escape::decode_html_entities(&stripped);
        collapse_whitespace(decoded.as_ref())
    } else {
        collapse_whitespace(&stripped)
    }
}

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pending_space = false;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(ch);
        }
    }
    out
}

fn strip_html_tags_and_blocks(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let Some(rel_lt) = input[i..].find('<') else {
            out.push_str(&input[i..]);
            break;
        };
        let lt = i + rel_lt;
        out.push_str(&input[i..lt]);

        let rest = &input[lt + 1..];
        let next_byte = rest.as_bytes().first().copied();
        let looks_like_tag =
            next_byte.is_some_and(|b| b.is_ascii_alphabetic() || matches!(b, b'/' | b'!' | b'?'));
        if !looks_like_tag {
            out.push('<');
            i = lt + 1;
            continue;
        }

        // Skip entire `<style>...</style>` or `<script>...</script>` blocks.
        if let Some(closing) = match_block_tag(rest) {
            if let Some(tag_end) = rest.find('>') {
                let self_closing = rest[..tag_end].trim_end().ends_with('/');
                let after_open = lt + 1 + tag_end + 1;
                if self_closing {
                    i = after_open;
                    continue;
                }
                if let Some(close_pos) = find_ascii_case_insensitive(&input[after_open..], closing)
                {
                    let after_close_tag = after_open + close_pos + closing.len();
                    if let Some(gt) = input[after_close_tag..].find('>') {
                        i = after_close_tag + gt + 1;
                        continue;
                    }
                    break;
                }
                break;
            }
        }

        if let Some(gt) = rest.find('>') {
            if !out.ends_with(char::is_whitespace) && !out.is_empty() {
                out.push(' ');
            }
            i = lt + 1 + gt + 1;
        } else {
            out.push('<');
            i = lt + 1;
        }
    }
    out
}

fn match_block_tag(after_lt: &str) -> Option<&'static str> {
    let bytes = after_lt.as_bytes();
    for (open, close) in [("style", "</style"), ("script", "</script")] {
        if bytes
            .get(..open.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(open.as_bytes()))
        {
            let boundary = bytes.get(open.len()).copied();
            if boundary.is_none_or(|b| b.is_ascii_whitespace() || b == b'>' || b == b'/') {
                return Some(close);
            }
        }
    }
    None
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len())
        .position(|window| window.eq_ignore_ascii_case(n))
}

fn string_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(value) => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

fn integer_value(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(value) => value.as_i64().or_else(|| value.as_f64().map(|v| v as i64)),
        Value::String(value) => value.parse().ok(),
        _ => None,
    }
}

pub use vcp_hub_contract::sha256_hex;

#[inline]
pub(crate) fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(crate) fn decode_sha256_hex(hex_str: &str) -> Option<[u8; 32]> {
    if hex_str.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    hex::decode_to_slice(hex_str, &mut out).ok()?;
    Some(out)
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn avatar_file_version(path: &Path) -> std::io::Result<AvatarFileVersion> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            "avatar source is not a regular file",
        ));
    }
    let mtime_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1_000.0)
        .unwrap_or(0.0);
    let file_size = metadata.len().min(i64::MAX as u64) as i64;
    Ok(AvatarFileVersion {
        mtime_ms,
        file_size,
    })
}

fn avatar_source_is_current(
    state: &AvatarSourceState,
    path: &Path,
    version: AvatarFileVersion,
) -> bool {
    state.deleted_at.is_none()
        && state.file_path == path
        && state.mtime_ms > 0.0
        && state.mtime_ms == version.mtime_ms
        && state.file_size == version.file_size
        && is_internal_sha256(Some(&state.hash))
}

fn stable_avatar_hash(
    path: &Path,
    initial: Option<AvatarFileVersion>,
) -> Result<(String, AvatarFileVersion)> {
    let mut before = initial;
    for _ in 0..3 {
        let version = match before.take() {
            Some(version) => version,
            None => avatar_file_version(path)
                .with_context(|| format!("failed to stat avatar {}", path.display()))?,
        };
        let hash = sha256_file(path)
            .with_context(|| format!("failed to hash avatar {}", path.display()))?;
        let after = avatar_file_version(path)
            .with_context(|| format!("failed to restat avatar {}", path.display()))?;
        if version == after {
            return Ok((hash, after));
        }
        before = Some(after);
    }
    anyhow::bail!("avatar did not become stable: {}", path.display())
}

fn is_internal_sha256(value: Option<&str>) -> bool {
    value.is_some_and(vcp_hub_contract::is_sha256_hex_lower)
}

fn history_replace_lock(path: &Path) -> Arc<parking_lot::Mutex<()>> {
    static LOCKS: LazyLock<parking_lot::Mutex<HashMap<PathBuf, Weak<parking_lot::Mutex<()>>>>> =
        LazyLock::new(|| parking_lot::Mutex::new(HashMap::new()));
    let key = if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    };
    let mut map = LOCKS.lock();
    if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    if map.len() > 256 {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    let lock = Arc::new(parking_lot::Mutex::new(()));
    map.insert(key, Arc::downgrade(&lock));
    lock
}

pub(crate) struct CommittedHistoryVersion {
    pub(crate) source_hash: String,
}

#[cfg(test)]
pub(crate) fn write_history_atomic(
    path: &Path,
    bytes: &[u8],
    expected_source_hash: Option<&str>,
) -> Result<Option<CommittedHistoryVersion>> {
    write_history_atomic_with_version(path, bytes, expected_source_hash, None)
}

pub(crate) fn write_history_atomic_with_version(
    path: &Path,
    bytes: &[u8],
    expected_source_hash: Option<&str>,
    expected_file_version: Option<(i64, i64)>,
) -> Result<Option<CommittedHistoryVersion>> {
    let parent = path.parent().context("history path has no parent")?;
    if expected_source_hash.is_none() {
        fs::create_dir_all(parent)?;
    } else if !parent.is_dir() {
        // 读与写之间话题被删除：不为它重建目录，按来源已变处理。
        return Err(SnapshotStale(
            "history was removed concurrently; retry the topic write".to_string(),
        )
        .into());
    }
    let temporary = temporary_path(path);
    let source_hash = sha256_hex(bytes);
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .context("failed to create unique history temporary file")?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&temporary);
        return Err(error).context("failed to durably write history temporary file");
    }
    drop(file);

    // 同一话题路径内可能存在并发写入者，按目标路径加锁隔离 CAS 比对与原子替换（跨话题零串行争用）。
    let replace_lock = history_replace_lock(path);
    let _replace = replace_lock.lock();
    let version_matched = expected_source_hash.is_some()
        && expected_file_version.is_some_and(|(exp_mtime, exp_size)| {
            exp_mtime != 0
                && exp_size > 0
                && source_file_version(path).is_ok_and(|cur| cur == (exp_mtime, exp_size))
        });
    if !version_matched {
        let current_hash = match sha256_file(path) {
            Ok(current_hash) => Some(current_hash),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => {
                let _ = fs::remove_file(&temporary);
                return Err(error).context("failed to revalidate history before commit");
            }
        };
        if current_hash.as_deref() != expected_source_hash {
            let _ = fs::remove_file(&temporary);
            return Err(SnapshotStale(
                "history changed concurrently; retry the topic write".to_string(),
            )
            .into());
        }
    }
    if Some(source_hash.as_str()) == expected_source_hash {
        fs::remove_file(&temporary)?;
        return Ok(None);
    }

    if let Err(error) = atomic_replace(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error).context("failed to atomically replace history");
    }
    sync_parent_directory(parent)?;
    Ok(Some(CommittedHistoryVersion { source_hash }))
}

fn temporary_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("history.json");
    path.with_file_name(format!("{name}.cds-{}.tmp", uuid::Uuid::new_v4()))
}

#[cfg(not(windows))]
fn atomic_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}

#[cfg(windows)]
fn atomic_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let from = from
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let to = to
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let result = unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn sync_parent_directory(parent: &Path) -> Result<()> {
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
fn sync_parent_directory(_parent: &Path) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{fs, sync::Arc};

    use tempfile::TempDir;

    use super::{sha256_hex, write_history_atomic, Reconciler, SnapshotStale};
    use crate::{
        config::{Cli, ServiceConfig},
        domain::{OwnerType, TopicKey},
        storage::Database,
    };

    fn fixture() -> (TempDir, Arc<ServiceConfig>, Database, Reconciler) {
        let temp = TempDir::new().expect("create temp directory");
        let app_data = temp.path().join("AppData");
        fs::create_dir_all(app_data.join("Agents")).expect("create Agents");
        fs::create_dir_all(app_data.join("AgentGroups")).expect("create AgentGroups");
        fs::create_dir_all(app_data.join("UserData")).expect("create UserData");

        let config = Arc::new(
            ServiceConfig::from_cli(Cli {
                app_data,
                require_topic_archive_v1: false,
                host: "127.0.0.1".to_string(),
                port: 0,
                notify_enabled: false,
                tantivy_enabled: false,
                raw_event_capacity: 64,
                coalesced_path_capacity: 64,
                ingest_capacity: 16,
            })
            .expect("create config"),
        );
        let database = Database::open(&config.database_path).expect("open database");
        let reconciler = Reconciler::new(config.clone(), database.clone());
        (temp, config, database, reconciler)
    }

    fn write_owner(
        config: &ServiceConfig,
        owner_type: OwnerType,
        owner_id: &str,
        display_name: &str,
        topic_ids: &[&str],
    ) {
        let base = match owner_type {
            OwnerType::Agent => &config.agents_dir,
            OwnerType::Group => &config.groups_dir,
        };
        let directory = base.join(owner_id);
        fs::create_dir_all(&directory).expect("create owner directory");
        let topics = topic_ids
            .iter()
            .enumerate()
            .map(|(index, id)| {
                serde_json::json!({
                    "id": id,
                    "name": format!("Topic {index}"),
                    "createdAt": 1_700_000_000_000_i64 + index as i64
                })
            })
            .collect::<Vec<_>>();
        fs::write(
            directory.join("config.json"),
            serde_json::to_vec_pretty(&serde_json::json!({
                "id": owner_id,
                "name": display_name,
                "topics": topics
            }))
            .expect("serialize config"),
        )
        .expect("write config");
    }

    fn write_history(
        config: &ServiceConfig,
        owner_id: &str,
        topic_id: &str,
        history: serde_json::Value,
    ) {
        let directory = config
            .user_data_dir
            .join(owner_id)
            .join("topics")
            .join(topic_id);
        fs::create_dir_all(&directory).expect("create topic directory");
        fs::write(
            directory.join("history.json"),
            serde_json::to_vec_pretty(&history).expect("serialize history"),
        )
        .expect("write history");
    }

    #[test]
    fn atomic_history_write_streams_hash_and_rejects_a_preexisting_stale_source() {
        let temp = TempDir::new().expect("create temp directory");
        let path = temp.path().join("history.json");
        let original = vec![b'a'; 128 * 1024 + 17];
        let replacement = vec![b'b'; 96 * 1024 + 11];
        fs::write(&path, &original).expect("write original history");

        let original_hash = sha256_hex(&original);
        let committed = write_history_atomic(&path, &replacement, Some(&original_hash))
            .expect("commit matching history snapshot")
            .expect("replacement should change the source");
        assert_eq!(committed.source_hash, sha256_hex(&replacement));
        assert_eq!(
            fs::read(&path).expect("read committed history"),
            replacement
        );

        let concurrent = vec![b'c'; 80 * 1024 + 5];
        fs::write(&path, &concurrent).expect("write concurrent history");
        let error = match write_history_atomic(&path, b"next", Some(&committed.source_hash)) {
            Ok(_) => panic!("stale source hash must reject replacement"),
            Err(error) => error,
        };
        assert!(error.downcast_ref::<SnapshotStale>().is_some());
        assert_eq!(
            fs::read(&path).expect("read preserved concurrent history"),
            concurrent
        );
    }

    #[tokio::test]
    async fn archive_transition_does_not_tombstone_cds_history() {
        let (_temp, config, database, reconciler) = fixture();
        let owner_id = "agent_archive";
        let topic_id = "topic_archive";
        write_owner(&config, OwnerType::Agent, owner_id, "Archive", &[topic_id]);
        write_history(
            &config,
            owner_id,
            topic_id,
            serde_json::json!([
                {"id":"preserved","role":"user","content":"keep","timestamp":1}
            ]),
        );
        reconciler.reconcile().await.expect("initial ingest");

        let owner_dir = config.user_data_dir.join(owner_id);
        let active = owner_dir.join("topics").join(topic_id);
        let archive = owner_dir.join("archived-topics").join(topic_id);
        let journal = owner_dir
            .join("topic-archive-intents")
            .join(format!("{topic_id}.json"));
        fs::create_dir_all(journal.parent().unwrap()).unwrap();
        fs::write(&journal, b"{}").unwrap();
        fs::create_dir_all(archive.parent().unwrap()).unwrap();
        fs::rename(&active, &archive).unwrap();
        assert_eq!(reconciler.reconcile().await.unwrap().topics_seen, 0);
        write_owner(&config, OwnerType::Agent, owner_id, "Archive", &[]);
        fs::remove_file(&journal).unwrap();
        assert_eq!(reconciler.reconcile().await.unwrap().topics_seen, 0);

        let key = TopicKey {
            owner_type: OwnerType::Agent,
            owner_id: owner_id.into(),
            topic_id: topic_id.into(),
        };
        let topic_state = || -> (Option<i64>, i64) {
            database
                .connection
                .lock()
                .query_row(
                    "SELECT deleted_at, is_archived FROM topics
                     WHERE owner_type='agent' AND owner_id=?1 AND topic_id=?2",
                    rusqlite::params![&key.owner_id, &key.topic_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("read archived topic state")
        };
        assert_eq!(topic_state(), (None, 1));
        let live_msg_count: i64 = database
            .connection
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE deleted_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(live_msg_count, 1);

        fs::rename(&archive, &active).unwrap();
        write_owner(&config, OwnerType::Agent, owner_id, "Archive", &[topic_id]);
        assert_eq!(reconciler.reconcile().await.unwrap().topics_seen, 1);
        assert_eq!(topic_state(), (None, 0));
    }

    #[tokio::test]
    async fn deleting_owner_config_soft_deletes_its_namespace() {
        let (_temp, config, database, reconciler) = fixture();
        write_owner(
            &config,
            OwnerType::Agent,
            "agent_deleted",
            "Deleted Agent",
            &["topic_1"],
        );
        write_history(
            &config,
            "agent_deleted",
            "topic_1",
            serde_json::json!([
                {
                    "id": "msg_1",
                    "role": "user",
                    "content": "owner will be removed"
                }
            ]),
        );
        reconciler.reconcile().await.expect("initial reconcile");

        fs::remove_dir_all(config.agents_dir.join("agent_deleted"))
            .expect("delete owner config directory");
        let result = reconciler
            .reconcile()
            .await
            .expect("owner deletion reconcile");

        assert_eq!(result.owners_deleted, 1);
        let (owners, topics, messages): (i64, i64, i64) = {
            let conn = database.connection.lock();
            (
                conn.query_row(
                    "SELECT COUNT(*) FROM owners WHERE deleted_at IS NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
                conn.query_row(
                    "SELECT COUNT(*) FROM topics WHERE deleted_at IS NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
                conn.query_row(
                    "SELECT COUNT(*) FROM messages WHERE deleted_at IS NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
            )
        };
        assert_eq!((owners, topics, messages), (0, 0, 0));
        assert!(database
            .owner_by_id(OwnerType::Agent, "agent_deleted")
            .expect("query deleted owner")
            .is_none());
    }

    #[test]
    fn clean_search_text_handles_multibyte_utf8_in_tag_prefixes() {
        assert_eq!(super::clean_search_text("<span顶>正文</span顶>"), "正文");
        assert_eq!(super::clean_search_text("<div中文>内容</div>"), "内容");
        assert_eq!(
            super::clean_search_text("<style>body{color:red}</style>保留"),
            "保留"
        );
        assert_eq!(super::clean_search_text("<script/>保留"), "保留");
        assert_eq!(super::clean_search_text("a &amp; <顶> b"), "a & <顶> b");
    }
}
