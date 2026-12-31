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

pub use super::group::Invite;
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
    /// 排队期间这个话题有请求发出时，入场不再请求回复：那次请求已看到它报告的事
    /// （后台结果的来信：服务器在请求开头把历史里的占位符换成结果）。群聊只算 `speakers` 里成员的请求。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unless_sent: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Opening {
    /// 随机一位开场。
    Random,
    /// 强制再裁决一次。
    Continue,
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

impl ReplyRecord {
    /// 请求没有发出，或发出了而后端还没开始答复（要换掉的消息还在历史里）。
    pub fn unanswered(&self) -> bool {
        !self.sent || !self.replaced.is_empty()
    }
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

/// 被就地改过的一条排队消息原来的样子。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Before {
    pub entry: String,
    pub message: Option<Box<RawValue>>,
    pub preview: Option<String>,
}

/// 横跨记录与历史两处的一步：先记在记录里，再改历史，做完清除。重启时见到它，就把这一步做完或撤掉。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Intent {
    /// 撤回：提问已经记在待退回里，还要从历史里删掉。
    Retract { message: String },
    /// 一次改动同时动了排队里的消息与历史。历史还是 `revision` 那一版就是没改成，排队照 `before` 改回去。
    Edit {
        revision: String,
        before: Vec<Before>,
    },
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
    /// 做到一半的一步。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<Intent>,
}

impl Record {
    pub fn new(topic: TopicKey) -> Self {
        Self {
            topic,
            queue: vec![],
            returned: vec![],
            reply: None,
            receipts: vec![],
            round: None,
            intent: None,
        }
    }

    /// 没有进行中的事务。回执不算：只剩回执的话题不需要所有者。
    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
            && self.returned.is_empty()
            && self.reply.is_none()
            && self.round.is_none()
            && self.intent.is_none()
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

/// 测试里让写入失败，或让这份存储就此“断电”。
#[cfg(test)]
#[derive(Default)]
pub struct Faults {
    /// 先放过这么多次写入。
    pub pass: std::sync::atomic::AtomicUsize,
    /// 随后这么多次写入失败。
    pub fail: std::sync::atomic::AtomicUsize,
    /// 进程已经没了：什么都不再写。
    pub dead: std::sync::atomic::AtomicBool,
    /// 接下来这么多次读取失败，像文件被别的程序占着。
    pub unreadable: std::sync::atomic::AtomicUsize,
}

#[cfg(test)]
impl Faults {
    fn check(&self) -> std::io::Result<()> {
        use std::sync::atomic::Ordering::SeqCst;
        let refused = || Err(std::io::Error::other("测试：记录写不进去"));
        if self.dead.load(SeqCst) {
            return refused();
        }
        if take(&self.pass) {
            return Ok(());
        }
        if take(&self.fail) {
            return refused();
        }
        Ok(())
    }
}

/// 计数还有剩就用掉一次。
#[cfg(test)]
fn take(counter: &std::sync::atomic::AtomicUsize) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let mut left = counter.load(SeqCst);
    while left > 0 {
        match counter.compare_exchange(left, left - 1, SeqCst, SeqCst) {
            Ok(_) => return true,
            Err(now) => left = now,
        }
    }
    false
}

#[derive(Clone)]
pub struct Store {
    dir: PathBuf,
    #[cfg(test)]
    pub faults: std::sync::Arc<Faults>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            #[cfg(test)]
            faults: Default::default(),
        }
    }

    pub fn path(&self, topic: &TopicKey) -> PathBuf {
        self.dir
            .join(format!("{}.json", sha256_hex(topic_key(topic).as_bytes())))
    }

    /// 空记录即删除文件。
    pub fn save(&self, record: &Record) -> std::io::Result<()> {
        #[cfg(test)]
        self.faults.check()?;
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

    /// 文件确实不存在才是“没有记录”。读不了（被别的程序占着、没有权限）是错，文件原样留着：
    /// 当成没有的话，下一次写入会另起一份把它盖掉。
    pub fn load(&self, topic: &TopicKey) -> std::io::Result<Option<Record>> {
        self.read(&self.path(topic))
    }

    fn read(&self, path: &Path) -> std::io::Result<Option<Record>> {
        #[cfg(test)]
        if take(&self.faults.unreadable) {
            return Err(std::io::Error::other("测试：记录读不了"));
        }
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        match serde_json::from_slice(&bytes) {
            Ok(record) => Ok(Some(record)),
            Err(error) => {
                // 读到了但不是一份记录：换名留底，否则这个话题从此什么命令都做不了。换不了名就报错，不去盖它。
                let aside = path.with_extension("unreadable");
                tracing::error!(path = %path.display(), %error, "topic record is not valid, kept aside");
                fs::rename(path, aside)?;
                Ok(None)
            }
        }
    }

    /// 启动时读全部记录；另给出一时读不了的文件数，它们留在原处，由调用方稍后再读。
    pub fn load_all(&self) -> (Vec<Record>, usize) {
        let Ok(files) = fs::read_dir(&self.dir) else {
            return (vec![], 0);
        };
        let (mut records, mut blocked) = (vec![], 0);
        for path in files.flatten().map(|file| file.path()) {
            if path.extension().is_none_or(|extension| extension != "json") {
                continue;
            }
            match self.read(&path) {
                Ok(record) => records.extend(record),
                Err(error) => {
                    tracing::error!(path = %path.display(), %error, "topic record unreadable for now, left in place");
                    blocked += 1;
                }
            }
        }
        (records, blocked)
    }
}
