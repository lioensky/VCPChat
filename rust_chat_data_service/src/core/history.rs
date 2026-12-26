//! 历史提交：读取、修改、比对来源后原子替换。未改动的消息保持原始字节，不经过重新序列化。
//! 同一话题的调用由它唯一的所有者串行发出。

use std::{fmt, path::{Path, PathBuf}, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use serde::{
    de::{MapAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::value::RawValue;
use tokio::{sync::Mutex, time::Instant};

use crate::{
    domain::TopicKey,
    error::ServiceError,
    ingest::{sha256_hex, write_history_atomic, Reconciler, SnapshotStale},
    search::SearchRuntime,
    storage::now_ms,
};

/// 其他程序短暂占用文件时的总等待时间。
const BLOCKED_FOR: Duration = Duration::from_secs(5);
const STALE_RETRIES: usize = 20;

pub type Messages = Vec<Box<RawValue>>;

#[derive(Clone)]
pub struct History {
    reconciler: Reconciler,
    search: Option<SearchRuntime>,
    reconcile_lock: Arc<Mutex<()>>,
}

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
fn lenient<'de, D: Deserializer<'de>, T: serde::de::DeserializeOwned>(deserializer: D) -> Result<Option<T>, D::Error> {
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
    messages.iter().rposition(|message| message_id(message).as_deref() == Some(id))
}

/// 入场时间：不早于历史里最晚的一条，保证按时间排序时次序不变。
pub fn next_timestamp(messages: &Messages) -> i64 {
    let latest = messages.iter().filter_map(|message| head(message).timestamp).fold(0.0, f64::max);
    now_ms().max(latest as i64 + 1)
}

/// 只改时间戳，其余字段的顺序与写法不变。
pub fn with_timestamp(message: &RawValue, timestamp: i64) -> Result<Box<RawValue>, serde_json::Error> {
    set_timestamp(message, RawValue::from_string(timestamp.to_string())?)
}

/// 改写历史里已有的消息时沿用原来的时间：消息进历史的时间由核心定（入场时不早于此前最晚的一条），
/// 改写方手里的往往是入场之前的那份。
pub fn keep_timestamp(old: &RawValue, new: &RawValue) -> Box<RawValue> {
    #[derive(Deserialize)]
    struct Stamp {
        timestamp: Option<Box<RawValue>>,
    }
    let stamp = |message: &RawValue| serde_json::from_str::<Stamp>(message.get()).ok().and_then(|stamp| stamp.timestamp);
    match (stamp(old), stamp(new)) {
        (Some(kept), given) if given.as_ref().map(|given| given.get()) != Some(kept.get()) => {
            set_timestamp(new, kept).unwrap_or_else(|_| new.to_owned())
        }
        _ => new.to_owned(),
    }
}

fn set_timestamp(message: &RawValue, value: Box<RawValue>) -> Result<Box<RawValue>, serde_json::Error> {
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
    let Fields(mut fields) = serde_json::from_str(message.get())?;
    match fields.iter_mut().find(|(key, _)| key == "timestamp") {
        Some((_, current)) => *current = value,
        None => fields.push(("timestamp".into(), value)),
    }
    let mut out = String::from("{");
    for (index, (key, value)) in fields.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&serde_json::to_string(key)?);
        out.push(':');
        out.push_str(value.get());
    }
    out.push('}');
    RawValue::from_string(out)
}

impl History {
    pub fn new(reconciler: Reconciler, search: Option<SearchRuntime>, reconcile_lock: Arc<Mutex<()>>) -> Self {
        Self { reconciler, search, reconcile_lock }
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
        owner.join("topics").join(&topic.topic_id).join("history.json")
    }

    pub async fn exists(&self, topic: &TopicKey) -> Result<bool, ServiceError> {
        Self::check(topic)?;
        tokio::fs::try_exists(self.path(topic)).await.map_err(ServiceError::internal)
    }

    /// 在最新历史上执行一次修改。话题必须存在：不为已删除的话题重建目录。
    /// `change` 可能因并发写入而重跑，不应有副作用。
    pub async fn mutate<T, F>(&self, topic: &TopicKey, change: F) -> Result<T, ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        self.mutate_if(topic, None, change).await.map(|(value, _)| value)
    }

    /// 历史文件此刻的版本。
    pub async fn revision(&self, topic: &TopicKey) -> Result<String, ServiceError> {
        self.mutate_if(topic, None, |_| Ok(())).await.map(|((), revision)| revision)
    }

    /// 同 [`mutate`]，另外返回写入后的版本（文件内容的 SHA-256）。
    /// 给了 `expect` 时，只有文件仍是那个版本才修改。
    pub async fn mutate_if<T, F>(&self, topic: &TopicKey, expect: Option<String>, change: F) -> Result<(T, String), ServiceError>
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
            let (owner, topic_id, path, change) = (owner.clone(), topic_id.clone(), path.clone(), change.clone());
            let expect = expect.clone();
            let attempt = tokio::task::spawn_blocking(move || {
                refuse_archived(&owner, &topic_id)?;
                commit(&path, expect.as_deref(), &*change)
            })
            .await
            .map_err(ServiceError::internal)?;
            match attempt {
                Err(ServiceError::Internal(error)) if error.is::<SnapshotStale>() && stale < STALE_RETRIES => stale += 1,
                Err(ServiceError::Internal(error)) if blocked(&error) && began.elapsed() < BLOCKED_FOR => {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_millis(500));
                }
                other => break other,
            }
        };
        if result.as_ref().is_ok_and(|(_, written)| *written) {
            self.mirror(path);
        }
        result.map(|(value, _)| value)
    }

    /// 查询镜像随后更新；即使失败，监视器与启动核对也会补上。
    fn mirror(&self, path: PathBuf) {
        let (reconciler, search, lock) = (self.reconciler.clone(), self.search.clone(), self.reconcile_lock.clone());
        tokio::spawn(async move {
            let _guard = lock.lock().await;
            let result = async {
                let commit = reconciler.ingest_path(&path, "chat-core").await?;
                if let (Some(search), Some(commit)) = (&search, &commit) {
                    search.apply_ingest_commit_if_initialized(commit)?;
                }
                anyhow::Ok(())
            };
            if let Err(error) = result.await {
                tracing::warn!(%error, "history mirror deferred");
            }
        });
    }
}

fn refuse_archived(owner: &Path, topic_id: &str) -> Result<(), ServiceError> {
    let marker = format!("{topic_id}.json");
    let present = |path: PathBuf| path.symlink_metadata().is_ok();
    if present(owner.join("topic-archive-intents").join(&marker)) {
        return Err(ServiceError::Conflict("话题正在归档或恢复，请稍后重试".into()));
    }
    if present(owner.join("topic-archive-tombstones").join(&marker)) {
        return Err(ServiceError::NotFound("话题已删除".into()));
    }
    if present(owner.join("archived-topics").join(topic_id)) {
        return Err(ServiceError::Conflict("话题已归档，请先恢复".into()));
    }
    Ok(())
}

type Committed<T> = ((T, String), bool);

fn commit<T>(path: &Path, expect: Option<&str>, change: &dyn Fn(&mut Messages) -> Result<T, ServiceError>) -> Result<Committed<T>, ServiceError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ServiceError::NotFound("话题已删除".into()));
        }
        Err(error) => return Err(ServiceError::Internal(anyhow::Error::new(error).context("读取历史失败"))),
    };
    let source = sha256_hex(&bytes);
    if expect.is_some_and(|expect| !expect.eq_ignore_ascii_case(&source)) {
        return Err(ServiceError::Conflict("历史已被其他操作修改，请刷新后重试".into()));
    }
    let mut messages: Messages = serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .context("历史记录已损坏，未做改动")
        .map_err(ServiceError::Internal)?;
    let prints = |messages: &Messages| messages.iter().map(|message| fingerprint(message.get())).collect::<Vec<_>>();
    let before = prints(&messages);
    let value = change(&mut messages)?;
    // 没有改动就不重写：格式与字节都保持原样。
    if prints(&messages) == before {
        return Ok(((value, source), false));
    }
    let body = if messages.is_empty() {
        "[]\n".to_string()
    } else {
        let items: Vec<_> = messages.iter().map(|message| message.get()).collect();
        format!("[\n  {}\n]\n", items.join(",\n  "))
    };
    write_history_atomic(path, body.as_bytes(), Some(&source)).map_err(ServiceError::Internal)?;
    Ok(((value, sha256_hex(body.as_bytes())), true))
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

/// 与 `historyMutationQueue.js` 的 `validateSegment` 相同。
pub fn valid_segment(value: &str) -> bool {
    let stem = value.split('.').next().unwrap_or_default().to_ascii_lowercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|rest| rest.len() == 1 && matches!(rest.as_bytes()[0], b'1'..=b'9'))
    };
    !(value.is_empty()
        || value == "."
        || value == ".."
        || value.ends_with(['.', ' '])
        || value.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c))
        || ["con", "prn", "aux", "nul"].contains(&stem.as_str())
        || numbered("com")
        || numbered("lpt"))
}
