//! 每个话题一份持久记录：排队、停止后待退回的消息、进行中的回复。
//! 由该话题唯一的所有者串行写入。不含地址、密钥与请求内容。

use std::{
    collections::BTreeMap,
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::group::{Mode, Speaker};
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
    /// 群聊：指定发言者（邀请、重做）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speakers: Option<Vec<String>>,
    /// 群聊重做：这位发言者的请求发出时，只换掉这一条。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remove: Option<String>,
    /// JEV 群：开场或继续。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opening: Option<Opening>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Opening {
    /// 随机一位开场。
    Random,
    /// 强制再裁决一次。
    Continue,
}

/// 邀请或重做带来的、只属于这一位发言者的东西。
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    /// 重做：要换掉的那条消息。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

/// 一轮群聊：谁还要发言。只在群话题里出现。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub id: String,
    pub mode: Mode,
    /// 触发本轮的消息；邀请、开场、继续没有。
    pub answers: Option<String>,
    /// 尚未发言的成员，队首是下一位。
    pub plan: Vec<Speaker>,
    /// 本轮各成员已发言次数（JEV 裁决用）。
    #[serde(default)]
    pub spoken: BTreeMap<String, u32>,
    /// JEV 已连续自主裁决的次数，与开轮时读到的上限。
    #[serde(default)]
    pub autonomous: u32,
    #[serde(default)]
    pub max_autonomous: u32,
    /// JEV“继续”：下一次裁决不得收场。
    #[serde(default)]
    pub force_continue: bool,
    /// 只停后续：当前回复结束后收场。
    #[serde(default)]
    pub closing: bool,
    /// 正在等的裁决标识。
    #[serde(default)]
    pub deciding: Option<String>,
    /// 由非用户消息触发。
    #[serde(default)]
    pub automatic: bool,
    /// 触发本轮的意图带的组装参数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Box<RawValue>>,
    /// 计划里受邀成员各自的附带项，按成员标识。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub invites: BTreeMap<String, Invite>,
    /// 上一次裁决之后受邀发过言的成员，告诉裁决方这一次由邀请引起。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invited: Vec<String>,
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
    /// 群聊：这条回复是哪位成员的。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    /// 群聊：这位是受邀发言的；请求没发出时连同附带项放回计划。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite: Option<Invite>,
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
    /// 群聊进行中的一轮。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round: Option<Round>,
}

impl Record {
    pub fn new(topic: TopicKey) -> Self {
        Self { topic, queue: vec![], returned: vec![], reply: None, receipts: vec![], round: None }
    }

    /// 没有进行中的事务。回执不算：只剩回执的话题不需要所有者。
    pub fn is_empty(&self) -> bool {
        self.queue.is_empty() && self.returned.is_empty() && self.reply.is_none() && self.round.is_none()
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
