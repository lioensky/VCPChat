//! 每个话题一份持久记录：排队、停止后待退回的消息、进行中的回复。
//! 由该话题唯一的所有者串行写入。不含地址、密钥与请求内容。

use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::{domain::TopicKey, ingest::sha256_hex};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trigger {
    /// 只写入历史。
    #[default]
    None,
    /// 写入后请求回复。
    Reply,
}

/// 排队的一项意图。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    /// 要写入历史的消息；没有则只请求回复。
    pub message: Option<Box<RawValue>>,
    /// 写入前从这条消息起（含）移除，用于重新回复。
    pub remove_from: Option<String>,
    pub trigger: Trigger,
    pub prompt: Option<String>,
    /// 接续被工具返回处中止的任务，不计入自动轮数。
    #[serde(default)]
    pub continuation: bool,
    /// 接续前先压缩上下文。
    #[serde(default)]
    pub compress: bool,
    /// 回应的消息。
    #[serde(default)]
    pub answers: Option<String>,
    /// 在工具返回处接手了一项未完成的任务。
    #[serde(default)]
    pub takeover: bool,
    /// 排队列表里显示的正文开头。
    #[serde(default)]
    pub preview: Option<String>,
    /// 提交方给组装方的参数，核心不解读，在 `prepare` 里原样带回。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Box<RawValue>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyRecord {
    pub id: String,
    /// 触发它的意图；请求没有发出时据此重来。
    pub entry: Entry,
    /// 事务开始时历史的最后一条，回复放在它之后。
    pub after: Option<String>,
    pub sent: bool,
    /// 已收到的内容，形状与最终写入历史的消息相同。
    pub message: Option<Box<RawValue>>,
    /// 这条回复要换掉的消息（重新回复）：请求真正发出时才从历史里移除。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub replaced: Vec<String>,
}

/// 一次带回执的提交当时得到的答复：同一个键再来时原样给出，哪怕那项意图早已处理完。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub key: String,
    pub fingerprint: String,
    pub id: Option<String>,
    pub message_id: Option<String>,
    pub queued: bool,
    /// 记下的时间（毫秒）。
    pub at: i64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub topic: TopicKey,
    #[serde(default)]
    pub queue: Vec<Entry>,
    #[serde(default)]
    pub returned: Vec<Entry>,
    #[serde(default)]
    pub reply: Option<ReplyRecord>,
    /// 最近的回执，按时间先后；条数与保留时间都有上限。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub receipts: Vec<Receipt>,
}

impl Record {
    pub fn new(topic: TopicKey) -> Self {
        Self { topic, queue: vec![], returned: vec![], reply: None, receipts: vec![] }
    }

    /// 没有进行中的事务。回执不算：只剩回执的话题不需要所有者。
    pub fn is_empty(&self) -> bool {
        self.queue.is_empty() && self.returned.is_empty() && self.reply.is_none()
    }
}

/// 话题的身份就是它的文件位置：历史路径不含所有者类型，Windows 上也不分大小写。
pub fn topic_key(topic: &TopicKey) -> String {
    let key = format!("{}/{}", topic.owner_id, topic.topic_id);
    if cfg!(windows) {
        key.to_lowercase()
    } else {
        key
    }
}

#[derive(Clone)]
pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn path(&self, topic: &TopicKey) -> PathBuf {
        self.dir.join(format!("{}.json", sha256_hex(topic_key(topic).as_bytes())))
    }

    /// 空记录即删除文件。
    pub fn save(&self, record: &Record) -> std::io::Result<()> {
        let path = self.path(&record.topic);
        if record.is_empty() && record.receipts.is_empty() {
            return match fs::remove_file(path) {
                Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        }
        fs::create_dir_all(&self.dir)?;
        let temporary = path.with_extension("tmp");
        let mut file = fs::File::create(&temporary)?;
        file.write_all(&serde_json::to_vec(record)?)?;
        file.sync_data()?;
        drop(file);
        fs::rename(temporary, path)
    }

    pub fn load(&self, topic: &TopicKey) -> Option<Record> {
        load(&self.path(topic)).ok()
    }

    pub fn load_all(&self) -> Vec<Record> {
        let Ok(files) = fs::read_dir(&self.dir) else { return vec![] };
        files
            .flatten()
            .map(|file| file.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "json"))
            .filter_map(|path| {
                let keep = |error| {
                    // 换名保留，否则这个话题下次写入时会把它覆盖。
                    let kept = fs::rename(&path, path.with_extension("unreadable")).is_ok();
                    tracing::error!(path = %path.display(), %error, kept, "unreadable topic record");
                };
                load(&path).map_err(keep).ok()
            })
            .collect()
    }
}

fn load(path: &Path) -> anyhow::Result<Record> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
