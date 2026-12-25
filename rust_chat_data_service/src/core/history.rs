//! 历史提交：读取、修改、比对来源后原子替换。未改动的消息保持原始字节，不经过重新序列化。

use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::time::Instant;

use crate::{
    domain::TopicKey,
    error::ServiceError,
    ingest::{sha256_hex, write_history_atomic, Reconciler, SnapshotStale},
    search::SearchRuntime,
};

/// 其他程序短暂占用文件时的总等待时间。
const BLOCKED_FOR: Duration = Duration::from_secs(10);
const STALE_RETRIES: usize = 20;

pub type Messages = Vec<Box<RawValue>>;

#[derive(Clone)]
pub struct History {
    reconciler: Reconciler,
    search: Option<SearchRuntime>,
    reconcile_lock: Arc<tokio::sync::Mutex<()>>,
    locks: Arc<Mutex<HashMap<TopicKey, Arc<tokio::sync::Mutex<()>>>>>,
}

pub fn message_id(message: &RawValue) -> Option<String> {
    #[derive(Deserialize)]
    struct Id {
        id: Option<String>,
    }
    serde_json::from_str::<Id>(message.get()).ok()?.id
}

pub fn position(messages: &Messages, id: &str) -> Option<usize> {
    messages.iter().rposition(|message| message_id(message).as_deref() == Some(id))
}

impl History {
    pub fn new(reconciler: Reconciler, search: Option<SearchRuntime>, reconcile_lock: Arc<tokio::sync::Mutex<()>>) -> Self {
        Self { reconciler, search, reconcile_lock, locks: Arc::default() }
    }

    fn path(&self, topic: &TopicKey) -> Result<PathBuf, ServiceError> {
        for segment in [&topic.owner_id, &topic.topic_id] {
            if !valid_segment(segment) {
                return Err(ServiceError::InvalidRequest("无效的话题标识".into()));
            }
        }
        let owner = self.reconciler.config().user_data_dir.join(&topic.owner_id);
        let marker = format!("{}.json", topic.topic_id);
        for (path, message) in [
            (owner.join("topic-archive-intents").join(&marker), "话题正在归档或恢复，请稍后重试"),
            (owner.join("topic-archive-tombstones").join(&marker), "话题已永久删除"),
            (owner.join("archived-topics").join(&topic.topic_id), "话题已归档，请先恢复"),
        ] {
            if path.symlink_metadata().is_ok() {
                return Err(ServiceError::Conflict(message.into()));
            }
        }
        Ok(owner.join("topics").join(&topic.topic_id).join("history.json"))
    }

    /// 在最新历史上执行一次修改。`change` 可能因并发写入而重跑，不应有副作用。
    pub async fn mutate<T, F>(&self, topic: &TopicKey, change: F) -> Result<T, ServiceError>
    where
        T: Send + 'static,
        F: Fn(&mut Messages) -> Result<T, ServiceError> + Send + Sync + 'static,
    {
        let lock = self.locks.lock().entry(topic.clone()).or_default().clone();
        let guard = lock.clone().lock_owned().await;
        let path = self.path(topic)?;
        let change = Arc::new(change);
        let began = Instant::now();
        let (mut stale, mut pause) = (0, Duration::from_millis(20));
        let result = loop {
            let (path, change) = (path.clone(), change.clone());
            let attempt = tokio::task::spawn_blocking(move || commit(&path, &*change))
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
        drop(guard);
        let mut locks = self.locks.lock();
        if Arc::strong_count(&lock) <= 2 {
            locks.remove(topic);
        }
        drop(locks);
        if result.is_ok() {
            self.mirror(path);
        }
        result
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

fn commit<T>(path: &std::path::Path, change: &dyn Fn(&mut Messages) -> Result<T, ServiceError>) -> Result<T, ServiceError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(ServiceError::Internal(anyhow::Error::new(error).context("读取历史失败"))),
    };
    let source = bytes.as_deref().map(sha256_hex);
    let mut messages: Messages = match &bytes {
        Some(bytes) => serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
            .context("历史记录已损坏，未做改动")
            .map_err(ServiceError::Internal)?,
        None => vec![],
    };
    let value = change(&mut messages)?;
    let body = if messages.is_empty() {
        "[]\n".to_string()
    } else {
        let items: Vec<_> = messages.iter().map(|message| message.get()).collect();
        format!("[\n  {}\n]\n", items.join(",\n  "))
    };
    write_history_atomic(path, body.as_bytes(), source.as_deref()).map_err(ServiceError::Internal)?;
    Ok(value)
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
fn valid_segment(value: &str) -> bool {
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
