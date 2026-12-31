//! 历史提交：读取、修改、比对来源后原子替换。未改动的消息保持原始字节，不经过重新序列化。
//! 同一话题的调用由它唯一的所有者串行发出。

use std::{
    fmt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use serde::{
    de::{MapAccess, Visitor},
    ser::SerializeMap,
    Deserialize, Deserializer, Serialize, Serializer,
};
use serde_json::value::RawValue;
use tokio::{sync::Mutex, time::Instant};

use crate::{
    domain::TopicKey,
    error::{ConflictKind, ServiceError},
    ingest::{
        sha256_hex, source_file_version, write_history_atomic_with_version, Reconciler,
        SnapshotStale,
    },
    search::SearchRuntime,
    storage::{now_ms, Database, IngestCommit},
};

/// Handle returned by [`History::mutate_if_with_mirror`] when a write triggered a single-topic SQLite mirror.
pub type MirrorHandle = tokio::task::JoinHandle<Option<IngestCommit>>;

/// Pre-read zero-DOM snapshot of a topic's `history.json` reusable by CAS mutations to eliminate
/// redundant disk reads and SHA-256 passes.
pub struct HistorySnapshot {
    pub revision: String,
    pub file_version: (i64, i64),
    pub messages: Messages,
}

/// 其他程序短暂占用文件时的总等待时间。
const BLOCKED_FOR: Duration = Duration::from_secs(5);
const STALE_RETRIES: usize = 20;

pub type Messages = Vec<Box<RawValue>>;

#[derive(Default, Deserialize)]
struct Head {
    #[serde(default, deserialize_with = "lenient")]
    id: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    role: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    timestamp: Option<f64>,
}

/// 旧数据里字段类型不一，读不懂就当没有。
fn lenient<'de, D: Deserializer<'de>, T: serde::de::DeserializeOwned>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

fn head(message: &RawValue) -> Head {
    serde_json::from_str(message.get()).unwrap_or_default()
}

pub fn message_id(message: &RawValue) -> Option<String> {
    head(message).id
}

pub fn message_role(message: &RawValue) -> Option<String> {
    head(message).role
}

pub fn position(messages: &Messages, id: &str) -> Option<usize> {
    messages
        .iter()
        .rposition(|message| message_id(message).as_deref() == Some(id))
}

/// Computes the dense Hub-visible ordinal of `messages[at]`, or `None` if `messages[at]`
/// is filtered out by `vcp_hub_contract::is_hub_visible_raw_message`.
pub fn hub_ordinal_at(messages: &Messages, at: usize) -> Option<usize> {
    let target = messages.get(at)?;
    if !vcp_hub_contract::is_hub_visible_raw_message(target.get(), "") {
        return None;
    }
    let count = messages[..at]
        .iter()
        .filter(|message| vcp_hub_contract::is_hub_visible_raw_message(message.get(), ""))
        .count();
    Some(count)
}

/// 入场时间：不早于历史里最晚的一条，保证按时间排序时次序不变。
pub fn next_timestamp(messages: &Messages) -> i64 {
    let latest = messages
        .iter()
        .filter_map(|message| head(message).timestamp)
        .fold(0.0, f64::max);
    now_ms().max(latest as i64 + 1)
}

/// 只改时间戳，其余字段的顺序与写法不变。
pub fn with_timestamp(
    message: &RawValue,
    timestamp: i64,
) -> Result<Box<RawValue>, serde_json::Error> {
    set_timestamp(message, RawValue::from_string(timestamp.to_string())?)
}

/// 改写历史里已有的消息时沿用原来的时间：消息进历史的时间由核心定（入场时不早于此前最晚的一条），
/// 改写方手里的往往是入场之前的那份。
pub fn keep_timestamp(old: &RawValue, new: &RawValue) -> Box<RawValue> {
    #[derive(Deserialize)]
    struct Stamp {
        timestamp: Option<Box<RawValue>>,
    }
    let stamp = |message: &RawValue| {
        serde_json::from_str::<Stamp>(message.get())
            .ok()
            .and_then(|stamp| stamp.timestamp)
    };
    match (stamp(old), stamp(new)) {
        (Some(kept), given) if given.as_ref().map(|given| given.get()) != Some(kept.get()) => {
            set_timestamp(new, kept).unwrap_or_else(|_| new.to_owned())
        }
        _ => new.to_owned(),
    }
}

fn set_timestamp(
    message: &RawValue,
    value: Box<RawValue>,
) -> Result<Box<RawValue>, serde_json::Error> {
    struct Fields(Vec<(String, Box<RawValue>)>);
    impl<'de> Deserialize<'de> for Fields {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct Collect;
            impl<'de> Visitor<'de> for Collect {
                type Value = Fields;
                fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                    formatter.write_str("a message object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Fields, A::Error> {
                    let mut fields = vec![];
                    while let Some(entry) = map.next_entry()? {
                        fields.push(entry);
                    }
                    Ok(Fields(fields))
                }
            }
            deserializer.deserialize_map(Collect)
        }
    }
    impl Serialize for Fields {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            let mut map = serializer.serialize_map(Some(self.0.len()))?;
            for (key, value) in &self.0 {
                map.serialize_entry(key, value)?;
            }
            map.end()
        }
    }
    let Fields(mut fields) = serde_json::from_str(message.get())?;
    match fields.iter_mut().find(|(key, _)| key == "timestamp") {
        Some((_, current)) => *current = value,
        None => fields.push(("timestamp".into(), value)),
    }
    RawValue::from_string(serde_json::to_string(&Fields(fields))?)
}

#[derive(Clone)]
pub struct History {
    reconciler: Reconciler,
    search: Option<SearchRuntime>,
}

impl History {
    pub fn new(
        reconciler: Reconciler,
        search: Option<SearchRuntime>,
        _reconcile_lock: Arc<Mutex<()>>,
    ) -> Self {
        Self { reconciler, search }
    }

    pub fn database(&self) -> &Database {
        self.reconciler.database()
    }

    pub fn check(topic: &TopicKey) -> Result<(), ServiceError> {
        if valid_segment(&topic.owner_id) && valid_segment(&topic.topic_id) {
            Ok(())
        } else {
            Err(ServiceError::InvalidRequest("无效的话题标识".into()))
        }
    }

    fn path(&self, topic: &TopicKey) -> PathBuf {
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        owner
            .join("topics")
            .join(&topic.topic_id)
            .join("history.json")
    }

    pub async fn exists(&self, topic: &TopicKey) -> Result<bool, ServiceError> {
        Self::check(topic)?;
        tokio::fs::try_exists(self.path(topic))
            .await
            .map_err(ServiceError::internal)
    }

    /// 只读扫描历史消息，不计算文件哈希、不触发落盘或 SQLite 镜像。
    pub async fn inspect<T, F>(&self, topic: &TopicKey, reader: F) -> Result<T, ServiceError>
    where
        T: Send + 'static,
        F: Fn(&Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        Self::check(topic)?;
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        let topic_id = topic.topic_id.clone();
        let path = self.path(topic);
        let reader = Arc::new(reader);
        let began = Instant::now();
        let mut pause = Duration::from_millis(20);
        loop {
            let (owner, topic_id, path, reader) = (
                owner.clone(),
                topic_id.clone(),
                path.clone(),
                reader.clone(),
            );
            let attempt = tokio::task::spawn_blocking(move || {
                refuse_archived(&owner, &topic_id)?;
                let bytes = match std::fs::read(&path) {
                    Ok(bytes) => bytes,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Err(ServiceError::NotFound("话题已删除".into()));
                    }
                    Err(error) => {
                        return Err(ServiceError::Internal(
                            anyhow::Error::new(error).context("读取历史失败"),
                        ));
                    }
                };
                let messages: Messages =
                    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                        .context("历史记录已损坏")
                        .map_err(ServiceError::Internal)?;
                reader(&messages)
            })
            .await
            .map_err(ServiceError::internal)?;
            match attempt {
                Err(ServiceError::Internal(error))
                    if blocked(&error) && began.elapsed() < BLOCKED_FOR =>
                {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_millis(500));
                }
                other => return other,
            }
        }
    }

    /// 一次性读取 `history.json` 零 DOM 切片、文件版本与 SHA-256，供 CAS 修改路径直接复用。
    pub async fn inspect_snapshot(
        &self,
        topic: &TopicKey,
    ) -> Result<HistorySnapshot, ServiceError> {
        Self::check(topic)?;
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        let topic_id = topic.topic_id.clone();
        let path = self.path(topic);
        let began = Instant::now();
        let mut pause = Duration::from_millis(20);
        loop {
            let (owner, topic_id, path) = (owner.clone(), topic_id.clone(), path.clone());
            let attempt =
                tokio::task::spawn_blocking(move || -> Result<HistorySnapshot, ServiceError> {
                    refuse_archived(&owner, &topic_id)?;
                    let file_version = source_file_version(&path).unwrap_or((0, 0));
                    let bytes = match std::fs::read(&path) {
                        Ok(bytes) => bytes,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            return Err(ServiceError::NotFound("话题已删除".into()));
                        }
                        Err(error) => {
                            return Err(ServiceError::Internal(
                                anyhow::Error::new(error).context("读取历史失败"),
                            ));
                        }
                    };
                    let verified_version = if file_version.1 == bytes.len() as i64 {
                        file_version
                    } else {
                        (0, 0)
                    };
                    let revision = sha256_hex(&bytes);
                    let messages: Messages = serde_json::from_slice(
                        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
                    )
                    .context("历史记录已损坏")
                    .map_err(ServiceError::Internal)?;
                    Ok(HistorySnapshot {
                        revision,
                        file_version: verified_version,
                        messages,
                    })
                })
                .await
                .map_err(ServiceError::internal)?;
            match attempt {
                Err(ServiceError::Internal(error))
                    if blocked(&error) && began.elapsed() < BLOCKED_FOR =>
                {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_millis(500));
                }
                other => return other,
            }
        }
    }

    /// 在最新历史上执行一次修改。话题必须存在：不为已删除的话题重建目录。
    /// `change` 可能因并发写入而重跑，不应有副作用。
    pub async fn mutate<T, F>(&self, topic: &TopicKey, change: F) -> Result<T, ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        self.mutate_if(topic, None, change)
            .await
            .map(|(value, _)| value)
    }

    /// 历史文件此刻的版本（无需反序列化整份 JSON）。
    pub async fn revision(&self, topic: &TopicKey) -> Result<String, ServiceError> {
        self.verify_revision(topic, None).await
    }

    /// 校验历史文件存在、未归档且（若提供了 `expect`）当前 SHA-256 与 `expect` 一致，返回当前 SHA-256。
    pub async fn verify_revision(
        &self,
        topic: &TopicKey,
        expect: Option<&str>,
    ) -> Result<String, ServiceError> {
        Self::check(topic)?;
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        let topic_id = topic.topic_id.clone();
        let path = self.path(topic);
        let expect = expect.map(str::to_owned);
        let began = Instant::now();
        let mut pause = Duration::from_millis(20);
        loop {
            let (owner, topic_id, path, expect) = (
                owner.clone(),
                topic_id.clone(),
                path.clone(),
                expect.clone(),
            );
            let attempt = tokio::task::spawn_blocking(move || -> Result<String, ServiceError> {
                refuse_archived(&owner, &topic_id)?;
                let bytes = match std::fs::read(&path) {
                    Ok(bytes) => bytes,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Err(ServiceError::NotFound("话题已删除".into()));
                    }
                    Err(error) => {
                        return Err(ServiceError::Internal(
                            anyhow::Error::new(error).context("读取历史失败"),
                        ));
                    }
                };
                let source = sha256_hex(&bytes);
                if expect
                    .as_deref()
                    .is_some_and(|exp| !exp.eq_ignore_ascii_case(&source))
                {
                    return Err(ServiceError::typed_conflict(
                        ConflictKind::StaleRevision,
                        "历史已被其他操作修改，请刷新后重试",
                    ));
                }
                Ok(source)
            })
            .await
            .map_err(ServiceError::internal)?;
            match attempt {
                Err(ServiceError::Internal(error))
                    if blocked(&error) && began.elapsed() < BLOCKED_FOR =>
                {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_millis(500));
                }
                other => return other,
            }
        }
    }

    /// 同 [`mutate`]，另外返回写入后的版本（文件内容的 SHA-256）。
    /// 给了 `expect` 时，只有文件仍是那个版本才修改。
    pub async fn mutate_if<T, F>(
        &self,
        topic: &TopicKey,
        expect: Option<String>,
        change: F,
    ) -> Result<(T, String), ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        self.mutate_if_with_mirror(topic, expect, change)
            .await
            .map(|(value, _)| value)
    }

    /// 同 [`mutate_if`]，若本次实际落盘并触发了单话题 SQLite 镜像，额外返回可等待的完成句柄。
    /// 单话题镜像只竞争单话题锁，不等待全局全量 `reconcile_lock`，且 Tantivy 更新异步后置。
    pub async fn mutate_if_with_mirror<T, F>(
        &self,
        topic: &TopicKey,
        expect: Option<String>,
        change: F,
    ) -> Result<((T, String), Option<MirrorHandle>), ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        self.mutate_if_with_mirror_prefetched(topic, expect, None, change)
            .await
    }

    /// 同 [`mutate_if_with_mirror`]，允许复用调用方已预读的 [`HistorySnapshot`]，避免首轮重复读盘与哈希。
    pub async fn mutate_if_with_mirror_prefetched<T, F>(
        &self,
        topic: &TopicKey,
        expect: Option<String>,
        mut prefetched: Option<HistorySnapshot>,
        change: F,
    ) -> Result<((T, String), Option<MirrorHandle>), ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        Self::check(topic)?;
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        let topic_id = topic.topic_id.clone();
        let path = self.path(topic);
        let change = Arc::new(change);
        let began = Instant::now();
        let (mut stale, mut pause) = (0, Duration::from_millis(20));
        let result = loop {
            let (owner, topic_id, path, change) = (
                owner.clone(),
                topic_id.clone(),
                path.clone(),
                change.clone(),
            );
            let expect = expect.clone();
            let snapshot = prefetched.take();
            let attempt = tokio::task::spawn_blocking(move || {
                refuse_archived(&owner, &topic_id)?;
                commit(&path, expect.as_deref(), snapshot, &*change)
            })
            .await
            .map_err(ServiceError::internal)?;
            match attempt {
                Err(ServiceError::Internal(error))
                    if error.is::<SnapshotStale>() && stale < STALE_RETRIES =>
                {
                    stale += 1
                }
                Err(ServiceError::Internal(error))
                    if blocked(&error) && began.elapsed() < BLOCKED_FOR =>
                {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_millis(500));
                }
                other => break other,
            }
        };
        let (value, committed) = result?;
        let mirror = committed.map(|payload| self.mirror(topic.clone(), payload));
        Ok((value, mirror))
    }

    /// 单话题快速 SQLite 镜像：直接传入刚刚原子落盘的内存字节与前后哈希（免二次读盘、免重算整文件 SHA-256、
    /// 消除同毫秒等长 `PatchMessage` 的 `mtime_ns + file_size` 盲区），Tantivy 索引异步后置更新。
    fn mirror(&self, topic: TopicKey, committed: CommittedPayload) -> MirrorHandle {
        let (reconciler, search) = (self.reconciler.clone(), self.search.clone());
        tokio::spawn(async move {
            match reconciler
                .mirror_topic_bytes(
                    &topic,
                    &committed.prev_source_hash,
                    &committed.source_hash,
                    committed.bytes,
                )
                .await
            {
                Ok(Some(commit)) => {
                    if let Some(search) = search {
                        let commit_for_search = commit.clone();
                        tokio::task::spawn_blocking(move || {
                            if let Err(error) =
                                search.apply_ingest_commit_if_initialized(&commit_for_search)
                            {
                                tracing::warn!(%error, "deferred search index update failed");
                            }
                        });
                    }
                    Some(commit)
                }
                Ok(None) => None,
                Err(error) => {
                    tracing::warn!(%error, "history mirror deferred");
                    None
                }
            }
        })
    }
}

fn refuse_archived(owner: &Path, topic_id: &str) -> Result<(), ServiceError> {
    let marker = format!("{topic_id}.json");
    let present = |path: PathBuf| path.symlink_metadata().is_ok();
    if present(owner.join("topic-archive-intents").join(&marker)) {
        return Err(ServiceError::typed_conflict(
            ConflictKind::TopicArchived,
            "话题正在归档或恢复，请稍后重试",
        ));
    }
    if present(owner.join("topic-archive-tombstones").join(&marker)) {
        return Err(ServiceError::NotFound("话题已删除".into()));
    }
    if present(owner.join("archived-topics").join(topic_id)) {
        return Err(ServiceError::typed_conflict(
            ConflictKind::TopicArchived,
            "话题已归档，请先恢复",
        ));
    }
    Ok(())
}

struct CommittedPayload {
    prev_source_hash: String,
    source_hash: String,
    bytes: Arc<[u8]>,
}

type Committed<T> = ((T, String), Option<CommittedPayload>);

fn commit<T>(
    path: &Path,
    expect: Option<&str>,
    prefetched: Option<HistorySnapshot>,
    change: &dyn Fn(&mut Messages) -> Result<T, ServiceError>,
) -> Result<Committed<T>, ServiceError> {
    let (source, file_version, mut messages) = match prefetched {
        Some(snapshot) => {
            if expect.is_some_and(|exp| !exp.eq_ignore_ascii_case(&snapshot.revision)) {
                return Err(ServiceError::typed_conflict(
                    ConflictKind::StaleRevision,
                    "历史已被其他操作修改，请刷新后重试",
                ));
            }
            (snapshot.revision, snapshot.file_version, snapshot.messages)
        }
        None => {
            let version_before = source_file_version(path).unwrap_or((0, 0));
            let bytes = match std::fs::read(path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Err(ServiceError::NotFound("话题已删除".into()));
                }
                Err(error) => {
                    return Err(ServiceError::Internal(
                        anyhow::Error::new(error).context("读取历史失败"),
                    ));
                }
            };
            let verified_version = if version_before.1 == bytes.len() as i64 {
                version_before
            } else {
                (0, 0)
            };
            let source = sha256_hex(&bytes);
            if expect.is_some_and(|exp| !exp.eq_ignore_ascii_case(&source)) {
                return Err(ServiceError::typed_conflict(
                    ConflictKind::StaleRevision,
                    "历史已被其他操作修改，请刷新后重试",
                ));
            }
            let messages: Messages =
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                    .context("历史记录已损坏，未做改动")
                    .map_err(ServiceError::Internal)?;
            (source, verified_version, messages)
        }
    };
    let prints = |messages: &Messages| {
        messages
            .iter()
            .map(|message| fingerprint(message.get()))
            .collect::<Vec<_>>()
    };
    let before = prints(&messages);
    let value = change(&mut messages)?;
    // 没有改动就不重写：格式与字节都保持原样。
    if prints(&messages) == before {
        return Ok(((value, source), None));
    }
    let body = if messages.is_empty() {
        "[]\n".to_string()
    } else {
        let items: Vec<_> = messages.iter().map(|message| message.get()).collect();
        format!("[\n  {}\n]\n", items.join(",\n  "))
    };
    let expected_ver = (file_version.0 != 0 && file_version.1 > 0).then_some(file_version);
    let committed =
        write_history_atomic_with_version(path, body.as_bytes(), Some(&source), expected_ver)
            .map_err(ServiceError::Internal)?;
    match committed {
        Some(ver) => {
            let new_hash = ver.source_hash;
            let payload = CommittedPayload {
                prev_source_hash: source,
                source_hash: new_hash.clone(),
                bytes: Arc::from(body.into_bytes()),
            };
            Ok(((value, new_hash), Some(payload)))
        }
        None => Ok(((value, source), None)),
    }
}

fn fingerprint(text: &str) -> (usize, u64) {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    (text.len(), hasher.finish())
}

/// 杀毒、索引等程序短暂占用文件：拒绝访问、共享冲突、锁定冲突。
fn blocked(error: &anyhow::Error) -> bool {
    cfg!(windows)
        && error
            .chain()
            .filter_map(|cause| cause.downcast_ref::<std::io::Error>())
            .any(|cause| matches!(cause.raw_os_error(), Some(5 | 32 | 33)))
}

/// 与 `historyMutationQueue.js` 的 `validateSegment` 相同（由 `vcp_hub_contract` 统一提供）。
pub fn valid_segment(value: &str) -> bool {
    vcp_hub_contract::is_valid_path_segment(value)
}
