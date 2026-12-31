//! 话题的唯一所有者：排队、请求、收流、保存、接续都由同一个任务串行推进。
//!
//! 每个话题至多一个任务，空闲即退出。所有持久状态在 [`Record`] 里，视图由它派生。

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    panic::AssertUnwindSafe,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use futures::FutureExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, oneshot},
    time::{sleep_until, Instant},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

mod assembly;
mod attachment_text;

pub use assembly::MaterialsAnswer;

use super::{
    context::wire::{Pending, Step, Wire},
    group::{self, Line, Mode, Roster, Speaker},
    history::{
        hub_ordinal_at, keep_timestamp, message_id, message_role, next_timestamp, position,
        with_timestamp, History, HistorySnapshot, Messages, MirrorHandle,
    },
    reply::{js, Outcome, Reply},
    store::{
        topic_key, Before, Entry, Intent, Invite, Opening, Receipt, Record, ReplyRecord, Round,
        Store, Trigger,
    },
    upstream::{Incoming, Transport, Upstream},
    view::{self, Phase, TurnWatermark, Views},
};
use crate::{
    domain::{OwnerType, TopicKey},
    error::{ConflictKind, ServiceError, ServiceResult},
    storage::{now_ms, IngestCommit},
};

/// 没有用户参与时，由其他消息连续触发回复的上限。
const MAX_AUTO_ROUNDS: u32 = 8;
const CHECKPOINT: Duration = Duration::from_secs(1);
/// 在工具返回处中止后，等上游自行结束的时间。
const RELAY_SETTLE: Duration = Duration::from_secs(3);
/// 上游静默的上限；等待工具执行期间不计。
const IDLE: Duration = Duration::from_secs(500);
/// 等待工具执行的上限，与可休眠工具的最长时间一致。
const TOOL_IDLE: Duration = Duration::from_secs(12 * 3600);
/// 等主进程答复（材料、JEV 裁决）的时限；需要先压缩时放宽。
const PREPARE_WAIT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 60 });
const COMPRESS_WAIT: Duration = Duration::from_secs(25 * 60);
/// 排队列表里每条消息显示的字数。消息可能内嵌整份文件，不能原样放进每一帧。
const PREVIEW_CHARS: usize = 512;
const ROUNDS_SPENT: &str = "连续自动回复已达上限";
const RETRY_FIRST: Duration = Duration::from_millis(500);
const RETRY_MAX: Duration = Duration::from_secs(30);
/// `options` 随每次 `prepare` 带回，不能用来夹带正文或附件。
const MAX_OPTIONS_BYTES: usize = 64 * 1024;
/// 占住空闲话题的最长时间：归档、搬移、删除都是本地文件操作；持有方没放开（崩溃）也不会一直卡住提交。
const HOLD_FOR: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });
/// 每个话题保留的回执条数与时间。
const MAX_RECEIPTS: usize = 32;
const RECEIPT_DAYS: i64 = 30;
const MAX_RECEIPT_CHARS: usize = 256;
const TARGET_GONE: &str = "要替换的消息已不在历史里，未作改动";
const TOPIC_GONE: &str = "话题不存在或已删除";
const GROUP_ONLY: &str = "remove、opening 只用于群聊话题";
const GUEST_DENIED: &str = "指定的访客未获准进入当前话题";
const REDO_GONE: &str = "要重做的消息已不在历史里，或不是这位成员的回复";
/// 自然随机模式回看的条数，另加触发消息本身。
const SCENE_LINES: usize = 8;
const CLOSED: &str = "程序已退出";
const RESTARTED: &str = "程序曾退出，排队已保留";
/// 启动时一时读不了的记录，隔这么久再读一遍。
const RECOVER_AGAIN: [Duration; 3] = if cfg!(test) {
    [
        Duration::from_millis(50),
        Duration::from_millis(200),
        Duration::from_millis(500),
    ]
} else {
    [
        Duration::from_secs(1),
        Duration::from_secs(5),
        Duration::from_secs(30),
    ]
};
const UNREAD: &str = "话题记录读不了，未作改动";

/// 向话题提交一项意图：写入消息、请求回复，或两者。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submit {
    pub topic: TopicKey,
    /// 可选的投递前置条件：邀请到达时仍须是原话题主回复。
    pub expected_host_reply: Option<String>,
    pub message: Option<Box<RawValue>>,
    pub remove_from: Option<String>,
    #[serde(default)]
    pub trigger: Trigger,
    pub prompt: Option<String>,
    /// 话题忙时拒绝，不排队。
    #[serde(default)]
    pub immediate: bool,
    /// 给组装方的参数（JSON 对象）：核心不解读，随排队项保存，在 `prepare` 里原样带回。
    /// 不放地址与密钥：它会写进记录文件。
    pub options: Option<Box<RawValue>>,
    /// 调用方的幂等凭据：同一个 `key` 再来时给出第一次的答复。
    pub receipt: Option<ReceiptKey>,
    /// 群聊：指定发言者（邀请）。一轮进行中则插到计划最前，否则开一轮只有他们。
    pub speakers: Option<Vec<String>>,
    /// 群聊重做：换掉这一条（须是 `speakers` 那一位的回复），新回复落在末尾。
    pub remove: Option<String>,
    /// JEV 群：随机一位开场，或强制再裁决一次。
    pub opening: Option<Opening>,
    /// 与 `trigger: reply` 同用：排队期间这个话题有请求发出时，入场不再请求回复（见 `Entry::unless_sent`）。
    #[serde(default)]
    pub unless_sent: bool,
}

/// 停止的范围。单聊只有 `all`。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StopScope {
    /// 中止当前回复，清空计划，排队里的用户消息退回。
    #[default]
    All,
    /// 当前回复说完，清空计划并退回排队。
    Round,
    /// 只中止当前这一位，计划继续。
    Reply,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReceiptKey {
    pub key: String,
    /// 内容的摘要：同一个键、内容不同是调用方的错。
    pub fingerprint: String,
}

/// 旧版本留在主进程日志里的排队，交给核心接着处理。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Import {
    pub topic: TopicKey,
    #[serde(default)]
    pub queue: Vec<Imported>,
    #[serde(default)]
    pub returned: Vec<Imported>,
    /// 给出原因时，接收的排队先暂停，等用户继续。
    pub paused: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Imported {
    pub message: Box<RawValue>,
    #[serde(default)]
    pub trigger: Trigger,
    pub prompt: Option<String>,
}

/// `submit` 立即入场提问在 SQLite 单话题镜像落库后的权威水位与密排 `hub_ordinal`。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitWatermark {
    pub hub_epoch: String,
    pub history_reset_seq: u64,
    pub remote_msg_count: i64,
    pub topic_seq: u64,
    pub question_ordinal: i64,
}

/// `submit` 的答复。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Submitted {
    /// 排队项的标识，可用来撤回；消息早已在历史里的重复提交没有排队项。
    pub id: Option<String>,
    pub message_id: Option<String>,
    /// 这次提交早先已经接受过。
    pub replayed: bool,
    /// 提交时话题正忙。
    pub queued: bool,
}

/// 主进程对 `prepare` 的答复。请求体的组装移入核心后取消。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Prepared {
    pub topic: TopicKey,
    pub id: String,
    pub error: Option<String>,
    /// 单聊话题对 `kind: "compact"` 的答复：上下文已压缩。
    pub compacted: Option<bool>,
    /// 对 `kind: "plan"` 的答复：JEV 裁决出的下一批发言者，或收场。
    pub plan: Option<Plan>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    #[serde(default)]
    pub speakers: Vec<String>,
    /// 收场的原因；给了就结束这一轮。
    pub stop: Option<String>,
}

/// 群聊回复的作者，随终稿写进历史。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Author {
    pub agent_id: String,
    pub avatar_url: Option<String>,
    pub avatar_color: Option<String>,
    pub model: Option<String>,
    pub model_source: Option<String>,
}

pub(super) struct PreparedRequest {
    pub transport: Transport,
    pub body: Box<RawValue>,
    pub name: Option<String>,
    /// 回复之前的历史估算 token 数，随用量一起保存。
    pub prefix_estimate: Option<u64>,
    pub budget: Option<Budget>,
    /// 群聊：这条回复是谁说的。
    pub author: Option<Author>,
}

pub(super) struct Budget {
    base: f64,
    limit: f64,
}

/// 其他写入口对历史的改动：整体替换，或按标识增改、删除。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    pub topic: TopicKey,
    /// 只有历史文件仍是这个版本（内容的 SHA-256）才修改。
    pub expect: Option<String>,
    /// 整体替换为这些消息。
    pub replace: Option<Messages>,
    /// 按标识替换；没有的插在 `after` 之后：不给时放在末尾，`null` 是最前面，标识不在历史里时放在末尾。
    /// 还在排队或待退回的消息就地更新，不进历史。
    #[serde(default)]
    pub upsert: Messages,
    #[serde(default, deserialize_with = "given")]
    pub after: Option<Option<String>>,
    /// 另外几段，各有各的位置；规则同 `upsert` 与 `after`。
    #[serde(default)]
    pub insert: Vec<Run>,
    #[serde(default)]
    pub remove: Vec<String>,
    /// 为 true 时要求话题处于空闲态（无进行中回复、无排队、无群轮次、无未完成意图），否则返回冲突。
    #[serde(default)]
    pub require_idle: bool,
    /// 内部 CAS 路径复用已预读的零 DOM 快照，避免二次读盘与哈希。
    #[serde(skip)]
    pub prefetched: Option<HistorySnapshot>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    #[serde(default, deserialize_with = "given")]
    pub after: Option<Option<String>>,
    pub messages: Messages,
}

/// 区分“没给”与“给了 null”。
fn given<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

type Answer<T> = oneshot::Sender<ServiceResult<T>>;

/// Atomic outcome of [`Topics::edit_and_mirror`], returning the file CAS revision
/// alongside the post-mirror SQLite `IngestCommit` (eliminating secondary read races).
pub struct EditMirrorOutcome {
    pub revision: String,
    pub commit: Option<IngestCommit>,
    pub history_written: bool,
    pub waiting_updated: bool,
}

enum Command {
    Submit(Submit, Answer<(Submitted, Option<SubmitWatermark>)>),
    Stop(
        StopScope,
        Option<Duration>,
        Option<String>,
        Option<String>,
        Answer<bool>,
    ),
    Discard(Answer<()>),
    Hold(Answer<String>),
    Release(String, Answer<()>),
    Import(Import, Answer<()>),
    Edit(Edit, Answer<(String, bool, Option<MirrorHandle>)>),
    Waiting(Answer<Vec<Box<RawValue>>>),
    #[cfg(test)]
    Crash,
    Withdraw(String, Answer<()>),
    Resume(Answer<()>),
    ConfirmReturned(Vec<String>, Answer<()>),
    Prepared(Prepared, Answer<()>),
    Materials(MaterialsAnswer, Answer<()>),
}

/// 话题被占住时不能做的事：它们会写历史，或让话题开始回复。
fn writes(command: &Command) -> bool {
    matches!(
        command,
        Command::Submit(..) | Command::Import(..) | Command::Edit(..)
    )
}

struct Shared {
    views: Views,
    history: History,
    store: Store,
    upstream: Upstream,
    wire: Wire,
    owners: Mutex<HashMap<String, mpsc::UnboundedSender<Command>>>,
    /// 所有者退出的次数，在 `owners` 的锁里加：锁外读到的记录是否还作数，看它变没变。
    retired: AtomicU64,
    /// 各话题已连续自动回复的轮数；所有者空闲退出后仍要记得。
    rounds: Mutex<HashMap<String, u32>>,
    /// 所有者接连两次意外终止的话题：下次有命令时再从记录接管。
    crashed: Mutex<HashSet<String>>,
    tasks: TaskTracker,
    closing: CancellationToken,
    groups: Groups,
    /// 测试里让所有者在这一步“断电”：停在那里不再动，记录也不再写。
    #[cfg(test)]
    kill: Mutex<Option<&'static str>>,
    #[cfg(test)]
    killed: std::sync::atomic::AtomicBool,
}

/// 群配置的位置与选人用的随机数来源。
pub struct Groups {
    pub app_data: PathBuf,
    pub agents_dir: PathBuf,
    /// 取值 [0,1)；测试里换成按次序回放的。
    pub chance: Mutex<Box<dyn FnMut() -> f64 + Send>>,
}

impl Groups {
    pub fn new(app_data: PathBuf, agents_dir: PathBuf) -> Self {
        Self {
            app_data,
            agents_dir,
            chance: Mutex::new(Box::new(rand::random::<f64>)),
        }
    }
}

#[derive(Clone)]
pub struct Topics(Arc<Shared>);

impl Topics {
    pub fn new(
        history: History,
        store: Store,
        groups: Groups,
        wire: Wire,
        closing: CancellationToken,
    ) -> anyhow::Result<Self> {
        let shared = Arc::new(Shared {
            views: Views::default(),
            history,
            store,
            upstream: Upstream::new()?,
            wire,
            owners: Mutex::default(),
            retired: AtomicU64::new(0),
            rounds: Mutex::default(),
            crashed: Mutex::default(),
            tasks: TaskTracker::new(),
            closing,
            groups,
            #[cfg(test)]
            kill: Mutex::default(),
            #[cfg(test)]
            killed: Default::default(),
        });
        // 没有人订阅时视图也要按时清理：清理原先只在有人来取帧时做。
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (weak, closing) = (Arc::downgrade(&shared), shared.closing.clone());
            runtime.spawn(async move {
                loop {
                    tokio::select! {
                        () = closing.cancelled() => return,
                        () = tokio::time::sleep(view::SWEEP_EVERY) => {}
                    }
                    let Some(shared) = weak.upgrade() else { return };
                    shared.views.sweep();
                }
            });
        }
        Ok(Self(shared))
    }

    pub fn views(&self) -> &Views {
        &self.0.views
    }

    /// 接管上次留下的话题：补存中断的回复，保留排队并等用户继续。
    pub fn recover(&self) {
        let (records, blocked) = self.0.store.load_all();
        if blocked > 0 {
            self.recover_later();
        }
        for record in records {
            if record.is_empty() {
                // 只剩回执：有命令来时再读。
                continue;
            }
            let key = topic_key(&record.topic);
            let (send, receive) = mpsc::unbounded_channel();
            self.0.owners.lock().insert(key.clone(), send);
            launch(
                &self.0,
                Owner::recovered(self.0.clone(), key, record, receive),
                false,
            );
        }
    }

    /// 启动时一时读不了的记录（被别的程序占着）留在原处，过一会儿再读；读到的照常接管。
    fn recover_later(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let topics = self.clone();
        runtime.spawn(async move {
            for wait in RECOVER_AGAIN {
                tokio::select! {
                    () = topics.0.closing.cancelled() => return,
                    () = tokio::time::sleep(wait) => {}
                }
                let store = topics.0.store.clone();
                let Ok((records, blocked)) =
                    tokio::task::spawn_blocking(move || store.load_all()).await
                else {
                    return;
                };
                for record in records.iter().filter(|record| !record.is_empty()) {
                    // 走 `ask`：已有所有者的话题不受影响，没有的由它读回记录并接管。
                    let _ = topics.ask(&record.topic, Command::Waiting).await;
                }
                if blocked == 0 {
                    return;
                }
            }
        });
    }

    async fn ask<T>(
        &self,
        topic: &TopicKey,
        command: impl FnOnce(Answer<T>) -> Command,
    ) -> ServiceResult<T> {
        History::check(topic)?;
        let (send, receive) = oneshot::channel();
        let (key, mut command) = (topic_key(topic), Some(command(send)));
        // 空闲的话题没有所有者，记录文件里至多留着回执。文件在锁外读：这把锁所有话题共用。
        let mut loaded: Option<(u64, Record)> = None;
        while let Some(pending) = command.take() {
            let retired = {
                let mut owners = self.0.owners.lock();
                if self.0.closing.is_cancelled() {
                    return Err(ServiceError::Busy);
                }
                if let Some(owner) = owners.get(&key) {
                    owner.send(pending).map_err(|_| ServiceError::Busy)?;
                    break;
                }
                let retired = self.0.retired.load(Ordering::Relaxed);
                // 读的时候没有所有者，此后也没有哪个所有者退出过：记录没人动过。
                if let Some((_, record)) = loaded.take().filter(|(seen, _)| *seen == retired) {
                    let (send, receive) = mpsc::unbounded_channel();
                    let crashed = self.0.crashed.lock().remove(&key);
                    if crashed || !record.is_empty() {
                        launch(
                            &self.0,
                            Owner::recovered(self.0.clone(), key.clone(), record, receive),
                            crashed,
                        );
                    } else {
                        launch(
                            &self.0,
                            Owner::new(self.0.clone(), key.clone(), record, receive),
                            false,
                        );
                    }
                    send.send(pending).map_err(|_| ServiceError::Busy)?;
                    owners.insert(key, send);
                    break;
                }
                command = Some(pending);
                retired
            };
            let (store, topic) = (self.0.store.clone(), topic.clone());
            let read = tokio::task::spawn_blocking(move || {
                store
                    .load(&topic)
                    .map(|record| record.unwrap_or_else(|| Record::new(topic)))
            });
            // 读不了不等于没有：拿一份空记录顶替的话，下一次写入会把原来的排队与回执盖掉。
            let record = read
                .await
                .map_err(ServiceError::internal)?
                .map_err(|error| {
                    ServiceError::Internal(anyhow::Error::new(error).context(UNREAD))
                })?;
            loaded = Some((retired, record));
        }
        receive.await.map_err(|_| ServiceError::Busy)?
    }

    /// 意图落盘后返回；之后与任何窗口无关。
    #[cfg(test)]
    pub async fn submit(&self, submit: Submit) -> ServiceResult<Submitted> {
        self.submit_with_watermark(submit)
            .await
            .map(|(done, _)| done)
    }

    /// 同 [`submit`]，当提交未被排队立即入场（或重放命中已入库提问）时，额外返回同步镜像后的 SQLite 水位与 `questionOrdinal`。
    pub async fn submit_with_watermark(
        &self,
        submit: Submit,
    ) -> ServiceResult<(Submitted, Option<SubmitWatermark>)> {
        if let Some(message) = &submit.message {
            if message_id(message).is_none_or(|id| id.is_empty()) || message_role(message).is_none()
            {
                return Err(ServiceError::InvalidRequest("消息缺少标识或角色".into()));
            }
        } else if submit.trigger == Trigger::None {
            return Err(ServiceError::InvalidRequest(
                "没有要写入的消息，也没有请求回复".into(),
            ));
        }
        if let Some(options) = &submit.options {
            if !options.get().trim_start().starts_with('{')
                || options.get().len() > MAX_OPTIONS_BYTES
            {
                return Err(ServiceError::InvalidRequest(
                    "options 须为 JSON 对象，且不超过 64 KiB".into(),
                ));
            }
        }
        if let Some(receipt) = &submit.receipt {
            let fits = |text: &str| !text.is_empty() && text.chars().count() <= MAX_RECEIPT_CHARS;
            if !fits(&receipt.key) || !fits(&receipt.fingerprint) {
                return Err(ServiceError::InvalidRequest(
                    "回执的 key 与 fingerprint 须为 1 到 256 个字符".into(),
                ));
            }
        }
        let topic = submit.topic.clone();
        if !self.0.history.exists(&topic).await? {
            return Err(ServiceError::NotFound(TOPIC_GONE.into()));
        }
        self.ask(&topic, |answer| Command::Submit(submit, answer))
            .await
    }

    /// 占住一个空闲的话题，返回凭据。期间到达的提交等着，放开或到时限后照常处理。
    pub async fn hold(&self, topic: &TopicKey) -> ServiceResult<String> {
        self.ask(topic, Command::Hold).await
    }

    /// 凭据不符或已过期的不算错：那次占用早已结束。
    pub async fn release(&self, topic: &TopicKey, lease: String) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Release(lease, answer))
            .await
    }

    /// 接收旧版本留下的排队与待退回的消息。按消息标识，已经有的不再接收。
    pub async fn import(&self, import: Import) -> ServiceResult<()> {
        let valid = |item: &Imported| {
            message_id(&item.message).is_some_and(|id| !id.is_empty())
                && message_role(&item.message).is_some()
        };
        if !import.queue.iter().chain(&import.returned).all(valid) {
            return Err(ServiceError::InvalidRequest("消息缺少标识或角色".into()));
        }
        let topic = import.topic.clone();
        if !self.0.history.exists(&topic).await? {
            return Err(ServiceError::NotFound(TOPIC_GONE.into()));
        }
        self.ask(&topic, |answer| Command::Import(import, answer))
            .await
    }

    /// `retract_within`：回复由用户消息触发、且该消息入场不超过这么久时，连同那条消息一起撤回到输入框。
    #[cfg(test)]
    pub async fn stop(
        &self,
        topic: &TopicKey,
        retract_within: Option<Duration>,
    ) -> ServiceResult<()> {
        self.stop_within(topic, StopScope::All, retract_within)
            .await
    }

    #[cfg(test)]
    pub async fn stop_within(
        &self,
        topic: &TopicKey,
        scope: StopScope,
        retract_within: Option<Duration>,
    ) -> ServiceResult<()> {
        self.stop_reply(topic, scope, retract_within, None, None)
            .await
            .map(|_| ())
    }

    /// 群聊另有两种范围：只停后续（`Round`）、只停当前这一位（`Reply`）。
    ///
    /// `reply`：这次停止要停的是哪一条回复。给了而它已不是当前这一条（停止来晚了，那条早已结束），
    /// 就什么都不做，返回 `true`；不给则停当前的，同旧行为。
    /// `round`：群聊里这次停止要停的是哪一轮，规则相同：那一轮已经结束（或换了一轮）时什么都不做。
    pub async fn stop_reply(
        &self,
        topic: &TopicKey,
        scope: StopScope,
        retract_within: Option<Duration>,
        reply: Option<String>,
        round: Option<String>,
    ) -> ServiceResult<bool> {
        self.ask(topic, |answer| {
            Command::Stop(scope, retract_within, reply, round, answer)
        })
        .await
    }

    /// 测试里让选人的抽签可重复。
    #[cfg(test)]
    pub fn set_chance(&self, chance: impl FnMut() -> f64 + Send + 'static) {
        *self.0.groups.chance.lock() = Box::new(chance);
    }

    /// 话题即将被删除：停下回复且不保存，排队、待退回的消息与记录一并丢弃。可以重复调用。
    pub async fn discard(&self, topic: &TopicKey) -> ServiceResult<()> {
        self.ask(topic, Command::Discard).await
    }

    /// 改动历史，返回改动后的版本。
    pub async fn edit(&self, edit: Edit) -> ServiceResult<String> {
        self.edit_with_mirror(edit)
            .await
            .map(|(revision, _, _)| revision)
    }

    /// 改动历史，并在返回前等待单话题 SQLite 镜像提交完成（供 Hub 线性读回与原子水位返回）。
    pub async fn edit_and_mirror(&self, edit: Edit) -> ServiceResult<EditMirrorOutcome> {
        let (revision, waiting_updated, mirror) = self.edit_with_mirror(edit).await?;
        let history_written = mirror.is_some();
        let commit = match mirror {
            Some(handle) => handle.await.ok().flatten(),
            None => None,
        };
        Ok(EditMirrorOutcome {
            revision,
            commit,
            history_written,
            waiting_updated,
        })
    }

    async fn edit_with_mirror(
        &self,
        edit: Edit,
    ) -> ServiceResult<(String, bool, Option<MirrorHandle>)> {
        let object = |message: &Box<RawValue>| message.get().trim_start().starts_with('{');
        let identified =
            |message: &Box<RawValue>| message_id(message).is_some_and(|id| !id.is_empty());
        let mut placed = edit
            .upsert
            .iter()
            .chain(edit.insert.iter().flat_map(|run| &run.messages));
        if !edit.replace.iter().flatten().all(object) || !placed.all(identified) {
            return Err(ServiceError::InvalidRequest(
                "消息不是对象或缺少标识".into(),
            ));
        }
        let topic = edit.topic.clone();
        self.ask(&topic, |answer| Command::Edit(edit, answer)).await
    }

    /// 还没进历史的消息（排队中、待退回）的全文；不给话题时是全部话题的。
    pub async fn waiting(&self, topic: Option<&TopicKey>) -> ServiceResult<Vec<Box<RawValue>>> {
        let only = topic
            .map(|topic| History::check(topic).map(|()| topic_key(topic)))
            .transpose()?;
        // 有这类消息的话题必有所有者在。
        let owners: Vec<_> = {
            let owners = self.0.owners.lock();
            owners
                .iter()
                .filter(|(key, _)| only.as_ref().is_none_or(|only| only == *key))
                .map(|(_, owner)| owner.clone())
                .collect()
        };
        let mut all = vec![];
        for owner in owners {
            let (send, receive) = oneshot::channel();
            if owner.send(Command::Waiting(send)).is_ok() {
                // 所有者恰好空闲退出：它没有这类消息。
                all.extend(receive.await.ok().transpose()?.unwrap_or_default());
            }
        }
        Ok(all)
    }

    /// 所有者走到这一步时“断电”。
    #[cfg(test)]
    pub fn kill_at(&self, point: &'static str) {
        *self.0.kill.lock() = Some(point);
    }

    /// 立刻“断电”：所有者在下一步停住，记录不再写。
    #[cfg(test)]
    pub fn kill(&self) {
        self.0.store.faults.dead.store(true, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub fn killed(&self) -> bool {
        self.0.killed.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn store(&self) -> &Store {
        &self.0.store
    }

    #[cfg(test)]
    pub fn crash(&self, topic: &TopicKey) {
        let _ = self.0.owners.lock()[&topic_key(topic)].send(Command::Crash);
    }

    pub async fn withdraw(&self, topic: &TopicKey, id: String) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Withdraw(id, answer))
            .await
    }

    pub async fn resume(&self, topic: &TopicKey) -> ServiceResult<()> {
        self.ask(topic, Command::Resume).await
    }

    pub async fn confirm_returned(&self, topic: &TopicKey, ids: Vec<String>) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::ConfirmReturned(ids, answer))
            .await
    }

    pub async fn prepared(&self, prepared: Prepared) -> ServiceResult<()> {
        let topic = prepared.topic.clone();
        self.ask(&topic, |answer| Command::Prepared(prepared, answer))
            .await
    }

    /// 这条消息是否已在历史里（重发、重新回复带来的旧消息）。
    pub async fn in_history(&self, topic: &TopicKey, id: String) -> ServiceResult<bool> {
        self.0
            .history
            .inspect(topic, move |messages| Ok(position(messages, &id).is_some()))
            .await
    }

    pub(crate) async fn inspect_history_snapshot(
        &self,
        topic: &TopicKey,
    ) -> ServiceResult<HistorySnapshot> {
        self.0.history.inspect_snapshot(topic).await
    }

    pub fn wire(&self) -> &Wire {
        &self.0.wire
    }

    /// 主进程对 `materials` 帧的答复。
    pub async fn materials(&self, answer: MaterialsAnswer) -> ServiceResult<()> {
        let topic = answer.topic.clone();
        self.ask(&topic, |reply| Command::Materials(answer, reply))
            .await
    }

    /// 等待所有话题收尾。调用前应已触发 `closing`。
    pub async fn finish(&self) {
        self.0.tasks.close();
        self.0.tasks.wait().await;
    }
}

/// 运行一个所有者。它意外终止时从落盘的记录接管，话题不会从此一直拒绝命令。
fn launch(shared: &Arc<Shared>, owner: Owner, respawned: bool) {
    let (shared, key, topic) = (
        shared.clone(),
        owner.key.clone(),
        owner.record.topic.clone(),
    );
    shared.clone().tasks.spawn(async move {
        if AssertUnwindSafe(owner.run()).catch_unwind().await.is_ok() {
            return;
        }
        tracing::error!(topic = %key, "topic owner panicked");
        let mut owners = shared.owners.lock();
        owners.remove(&key);
        shared.retired.fetch_add(1, Ordering::Relaxed);
        // 接管后又终止的不再立刻重来，免得原地打转；等下一条命令。
        if respawned || shared.closing.is_cancelled() {
            shared.crashed.lock().insert(key);
            return;
        }
        let record = match shared.store.load(&topic) {
            Ok(record) => record.unwrap_or_else(|| Record::new(topic)),
            Err(error) => {
                // 记录一时读不了：不拿空记录顶替，等下一条命令再读。
                tracing::error!(topic = %key, %error, "topic record unreadable, owner not restarted");
                shared.crashed.lock().insert(key);
                return;
            }
        };
        let (send, receive) = mpsc::unbounded_channel();
        owners.insert(key.clone(), send);
        let owner = Owner::recovered(shared.clone(), key, record, receive);
        drop(owners);
        launch(&shared, owner, true);
    });
}

/// 收流中的请求。
struct Live {
    timing: super::upstream::NetworkTiming,
    transport: Transport,
    name: Option<String>,
    author: Option<Author>,
    prefix_estimate: Option<u64>,
    reply: Reply,
    incoming: mpsc::Receiver<Incoming>,
    /// 丢弃即断开连接。
    _connection: tokio_util::sync::DropGuard,
    /// 后端支持在工具返回处让出。
    handoff: bool,
    handoff_requested: Option<Uuid>,
    handoff_revision: u64,
    /// 预约与撤销按发出的顺序逐个送达。
    handoff_notices: Option<mpsc::UnboundedSender<serde_json::Value>>,
    relay: Option<Relay>,
    /// 上一次收到任何字节（含保活）与上一次收到内容的时刻。
    heard: Instant,
    progress: Instant,
    checkpoint: Option<Instant>,
}

impl Live {
    fn quiet_until(&self) -> Instant {
        quiet_until(self.heard, self.progress, self.reply.awaiting_tool())
    }
}

/// 最晚等到什么时候。保活只说明后端还在：等工具期间凭它接着等，
/// 但从上一次收到内容算起总共不超过 `TOOL_IDLE`，保活不能把它无限延长。
pub(super) fn quiet_until(heard: Instant, progress: Instant, awaiting_tool: bool) -> Instant {
    let soft = heard + if awaiting_tool { TOOL_IDLE } else { IDLE };
    soft.min(progress + TOOL_IDLE)
}

struct Relay {
    compress: bool,
    until: Instant,
}

/// 已结束、尚未写入历史的回复。
struct Unsaved {
    phase: Phase,
    error: Option<String>,
    /// 来自上次运行的记录，可能比历史里已保存的旧。
    recovered: bool,
    /// 交给主进程的事实，接在保存后的消息之后。
    facts: String,
}

struct Owner {
    shared: Arc<Shared>,
    key: String,
    commands: mpsc::UnboundedReceiver<Command>,
    record: Record,
    started_at: i64,
    live: Option<Live>,
    unsaved: Option<Unsaved>,
    /// 排队暂停的原因；用户继续后清除。
    paused: Option<String>,
    rounds: u32,
    /// 当前回复所回应的用户消息是何时入场的；只在本次运行内有效，重启后不再撤回。
    asked_at: Option<Instant>,
    prepare_until: Option<Instant>,
    /// 单聊话题正在组装的请求：已取到的材料、在等什么。
    assembly: Option<Pending>,
    /// 组装的一步正在别的线程上做；这里照常收命令。
    building: Option<assembly::Build>,
    /// 话题刚被丢弃（删除）：空闲退出时连视图里的痕迹一并清掉。
    discarded: bool,
    /// 上次运行留下的排队：消息可能已经入场，仍要回复。
    redo: HashSet<String>,
    /// 记录与磁盘不一致，等待重试。
    dirty: bool,
    retry: Option<(Instant, Duration)>,
    /// 话题被占住（归档、搬移）：凭据与到期时间。
    held: Option<(String, Instant)>,
    /// 占住期间到达的提交、接收与历史改动，放开后依次处理。
    parked: Vec<Command>,
    /// 当前正在等待立即入场提问水位的排队项标识。
    pending_submit_watermark_for: Option<String>,
    /// 刚刚入场并完成单话题 SQLite 镜像的提问水位。
    last_admitted_watermark: Option<SubmitWatermark>,
}

enum Wake {
    Command(Option<Command>),
    Built(Option<(Pending, Step)>),
    Incoming(Option<Incoming>),
    Timer,
    Closing,
}

impl Owner {
    fn new(
        shared: Arc<Shared>,
        key: String,
        record: Record,
        commands: mpsc::UnboundedReceiver<Command>,
    ) -> Self {
        let rounds = shared.rounds.lock().get(&key).copied().unwrap_or(0);
        Self {
            shared,
            key,
            commands,
            record,
            started_at: 0,
            live: None,
            unsaved: None,
            paused: None,
            rounds,
            asked_at: None,
            prepare_until: None,
            assembly: None,
            building: None,
            discarded: false,
            redo: HashSet::new(),
            dirty: false,
            retry: None,
            held: None,
            parked: vec![],
            pending_submit_watermark_for: None,
            last_admitted_watermark: None,
        }
    }

    fn recovered(
        shared: Arc<Shared>,
        key: String,
        record: Record,
        commands: mpsc::UnboundedReceiver<Command>,
    ) -> Self {
        let mut owner = Self::new(shared, key, record, commands);
        match owner.record.reply.take() {
            // 发出了而后端没有答复过的（要换掉的消息还在历史里）当没发出：旧内容留着，等用户继续，核心不自己重发。
            Some(reply) if reply.sent && reply.replaced.is_empty() => {
                owner.started_at = now_ms();
                owner.shared.views.open(
                    &reply.id,
                    &owner.record.topic,
                    reply.speaker.as_deref(),
                    Default::default(),
                );
                owner.record.reply = Some(reply);
                if owner
                    .record
                    .reply
                    .as_ref()
                    .is_some_and(|reply| reply.message.is_none())
                {
                    let message = owner.compose(
                        &Reply::default(),
                        Outcome::Failed(CLOSED),
                        Phase::Failed,
                        None,
                        None,
                        None,
                    );
                    owner
                        .record
                        .reply
                        .as_mut()
                        .expect("reply was just set")
                        .message = Some(message);
                }
                owner.unsaved = Some(Unsaved {
                    phase: Phase::Failed,
                    error: Some(CLOSED.into()),
                    recovered: true,
                    facts: String::new(),
                });
                owner
                    .shared
                    .views
                    .set_phase(&owner.reply_id(), Phase::Unsaved, None);
                owner.retry = Some((Instant::now(), RETRY_FIRST));
            }
            Some(reply) => {
                // 所有者意外终止后接管时，视图里还留着这条没发出的回复。
                owner.shared.views.close_prepare(&reply.id);
                owner
                    .shared
                    .views
                    .set_phase(&reply.id, Phase::Failed, Some(RESTARTED.into()));
                owner.put_back(reply);
            }
            None => {}
        }
        // 等着的裁决随上次运行一起没了；没人要说、也不用裁决的一轮其实已经结束。
        let over = |round: &mut Round| {
            round.deciding = None;
            round.closing || (round.plan.is_empty() && round.mode != Mode::Jev)
        };
        if owner.record.round.as_mut().is_some_and(over) {
            owner.record.round = None;
        }
        owner.redo = owner
            .record
            .queue
            .iter()
            .map(|entry| entry.id.clone())
            .collect();
        if !owner.record.queue.is_empty() || owner.record.round.is_some() {
            owner.paused = Some(RESTARTED.into());
        }
        owner
    }

    fn group(&self) -> bool {
        self.record.topic.owner_type == OwnerType::Group
    }

    /// 请求没有发出的回复：单聊（含受邀访客）的意图回到队首，群聊的成员回到计划最前。
    fn put_back(&mut self, reply: ReplyRecord) {
        let is_group = self.group();
        match (reply.speaker, &mut self.record.round) {
            (Some(speaker), Some(round)) => {
                round.invited.retain(|invited| *invited != speaker);
                match reply.invite {
                    Some(invite) => group::schedule::invite(&mut round.plan, &speaker, invite),
                    None => {
                        round
                            .plan
                            .retain(|waiting| waiting.agent_id != speaker || waiting.invited);
                        round.plan.insert(
                            0,
                            Speaker {
                                agent_id: speaker,
                                invited: false,
                                invite: None,
                            },
                        );
                    }
                }
            }
            (Some(_), None) if !is_group => self.record.queue.insert(0, again(reply.entry)),
            // 这一轮已经被停掉。
            (Some(_), None) => {}
            (None, _) => self.record.queue.insert(0, again(reply.entry)),
        }
    }

    /// 等着的裁决作废；迟到的答复会被拒绝。
    fn abandon_plan(&mut self) {
        if let Some(id) = self
            .record
            .round
            .as_mut()
            .and_then(|round| round.deciding.take())
        {
            self.shared.views.close_prepare(&id);
            self.prepare_until = None;
        }
    }

    fn end_round(&mut self) {
        self.abandon_plan();
        self.record.round = None;
    }

    async fn roster(&self) -> ServiceResult<Roster> {
        let groups = &self.shared.groups;
        let (app_data, agents_dir, id) = (
            groups.app_data.clone(),
            groups.agents_dir.clone(),
            self.record.topic.owner_id.clone(),
        );
        let read =
            tokio::task::spawn_blocking(move || group::config::roster(&app_data, &agents_dir, &id))
                .await;
        match read.map_err(ServiceError::internal)? {
            Ok(roster) => {
                self.shared
                    .history
                    .database()
                    .set_cached_group_allowed(&self.record.topic.owner_id, true);
                Ok(roster)
            }
            Err(error) => Err(match error.kind() {
                std::io::ErrorKind::NotFound => ServiceError::NotFound("群不存在或已删除".into()),
                // 游戏群：发言只由对局运行时发起。
                std::io::ErrorKind::Unsupported => {
                    self.shared
                        .history
                        .database()
                        .set_cached_group_allowed(&self.record.topic.owner_id, false);
                    ServiceError::Conflict(error.to_string())
                }
                _ => ServiceError::internal(error),
            }),
        }
    }

    fn reply_id(&self) -> String {
        self.record
            .reply
            .as_ref()
            .map(|reply| reply.id.clone())
            .unwrap_or_default()
    }

    /// 测试用的断电点；正式构建里什么都不做。
    #[cfg(test)]
    async fn at(&self, point: &str) {
        let dead = &self.shared.store.faults.dead;
        if dead.load(Ordering::SeqCst) || self.shared.kill.lock().as_deref() == Some(point) {
            dead.store(true, Ordering::SeqCst);
            self.shared.killed.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await;
        }
    }

    #[cfg(not(test))]
    #[inline(always)]
    async fn at(&self, _point: &str) {}

    async fn run(mut self) {
        self.replay().await;
        let mut changed = true;
        loop {
            self.at("loop").await;
            self.advance().await;
            if changed || self.live.is_none() {
                self.project();
            }
            if self.idle() {
                // 与 `ask` 在同一把锁里交接：要么它已送来命令，要么它会新开一个任务。
                let shared = self.shared.clone();
                let mut owners = shared.owners.lock();
                if self.commands.is_empty() {
                    let mut rounds = shared.rounds.lock();
                    match self.rounds {
                        0 => rounds.remove(&self.key),
                        spent => rounds.insert(self.key.clone(), spent),
                    };
                    owners.remove(&self.key);
                    shared.retired.fetch_add(1, Ordering::Relaxed);
                    shared.views.retire(&self.record.topic, self.discarded);
                    return;
                }
            }
            let wake = self.next().await;
            // 收流不改变排队，不必每片都重算。
            changed = !matches!(wake, Wake::Incoming(_));
            match wake {
                Wake::Command(Some(command)) => self.command(command).await,
                Wake::Command(None) => return,
                Wake::Built(built) => self.built(built).await,
                Wake::Incoming(incoming) => self.incoming(incoming).await,
                Wake::Timer => self.timer().await,
                Wake::Closing => return self.close().await,
            }
        }
    }

    /// 暂停的排队和待退回的消息已经落盘，但仍要留在这里等命令，否则状态要重新读回。
    fn idle(&self) -> bool {
        self.record.is_empty() && self.unsaved.is_none() && !self.dirty && self.held.is_none()
    }

    async fn next(&mut self) -> Wake {
        let deadline = self.deadline();
        let (receiving, building) = (self.live.is_some(), self.building.is_some());
        let (live, build) = (self.live.as_mut(), self.building.as_mut());
        tokio::select! {
            biased;
            () = self.shared.closing.cancelled() => Wake::Closing,
            command = self.commands.recv() => Wake::Command(command),
            built = async { (&mut build.expect("guarded").result).await }, if building => Wake::Built(built.ok()),
            incoming = async { live.expect("guarded").incoming.recv().await }, if receiving => Wake::Incoming(incoming),
            () = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => Wake::Timer,
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let retry = self.retry.map(|(at, _)| at);
        let live = self.live.as_ref().and_then(|live| {
            let relay = live.relay.as_ref().map(|relay| relay.until);
            [relay, Some(live.quiet_until()), live.checkpoint]
                .into_iter()
                .flatten()
                .min()
        });
        let held = self.held.as_ref().map(|(_, until)| *until);
        [retry, live, self.prepare_until, held]
            .into_iter()
            .flatten()
            .min()
    }

    // ---- 持久与视图 ----

    async fn persist(&mut self) -> ServiceResult<()> {
        let (store, record) = (self.shared.store.clone(), self.record.clone());
        let saved = tokio::task::spawn_blocking(move || store.save(&record)).await;
        let result = saved
            .map_err(ServiceError::internal)
            .and_then(|saved| saved.map_err(ServiceError::internal));
        self.dirty = result.is_err();
        if let Err(error) = &result {
            tracing::warn!(%error, "topic record not written, will retry");
            self.schedule_retry();
        }
        result
    }

    fn schedule_retry(&mut self) {
        let wait = self
            .retry
            .map_or(RETRY_FIRST, |(_, wait)| (wait * 2).min(RETRY_MAX));
        self.retry = Some((Instant::now() + wait, wait));
    }

    fn project(&self) {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Item<'a> {
            id: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            message: Option<&'a RawValue>,
            #[serde(skip_serializing_if = "Option::is_none")]
            message_id: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            role: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            preview: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            name: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            merged_submit_ids: Option<Vec<String>>,
            continuation: bool,
            /// 群聊里点名的成员；没有正文的一项靠它说明是什么。
            #[serde(skip_serializing_if = "Option::is_none")]
            speakers: Option<&'a [String]>,
            /// 这一项是重做（换掉一条旧回复）。
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            redo: bool,
        }
        // 排队只给开头；退回的要放回输入框，给全文。
        fn items(entries: &[Entry], whole: bool) -> Vec<Item<'_>> {
            entries
                .iter()
                .map(|entry| Item {
                    id: &entry.id,
                    message: entry.message.as_deref().filter(|_| whole),
                    message_id: entry.message.as_deref().and_then(message_id),
                    role: entry.message.as_deref().and_then(message_role),
                    preview: entry.preview.as_deref(),
                    name: entry.message.as_deref().and_then(|m| {
                        #[derive(Deserialize)]
                        struct Sender {
                            name: String,
                        }
                        serde_json::from_str::<Sender>(m.get()).ok().map(|s| s.name)
                    }),
                    merged_submit_ids: entry.message.as_deref().and_then(merged_ids),
                    continuation: entry.continuation,
                    speakers: entry.speakers.as_deref(),
                    redo: entry.remove.is_some(),
                })
                .collect()
        }
        #[derive(Serialize)]
        struct Turns<'a> {
            id: &'a str,
            mode: Mode,
            speaking: Option<&'a str>,
            plan: Vec<&'a str>,
            deciding: bool,
            closing: bool,
        }
        #[derive(Serialize)]
        struct State<'a> {
            queue: Vec<Item<'a>>,
            returned: Vec<Item<'a>>,
            paused: Option<&'a str>,
            /// 只有群话题给出；`null` 表示没有进行中的一轮。
            #[serde(skip_serializing_if = "Option::is_none")]
            round: Option<Option<Turns<'a>>>,
        }
        let round = self.record.round.as_ref().map(|round| Turns {
            id: &round.id,
            mode: round.mode,
            speaking: self
                .record
                .reply
                .as_ref()
                .and_then(|reply| reply.speaker.as_deref()),
            plan: round
                .plan
                .iter()
                .map(|speaker| speaker.agent_id.as_str())
                .collect(),
            deciding: round.deciding.is_some(),
            closing: round.closing,
        });
        // 马上就会入场的不算排队，免得界面闪一下“等待中”。
        let waiting = self.record.reply.is_some() || self.paused.is_some() || self.dirty;
        let state = State {
            queue: if waiting {
                items(&self.record.queue, false)
            } else {
                vec![]
            },
            returned: items(&self.record.returned, true),
            paused: self.paused.as_deref(),
            round: self.group().then_some(round),
        };
        self.shared.views.set_queue(
            &self.record.topic,
            serde_json::to_string(&state).unwrap_or_default(),
        );
    }

    // ---- 命令 ----

    /// 先更新视图再答复：调用方收到答复时，已能看到自己那一步的结果。
    async fn command(&mut self, command: Command) {
        match command {
            // 话题被占住（归档、搬移、删除）：会写历史或引出回复的命令先等着，不拒绝也不丢。
            command if writes(&command) && self.held.is_some() => self.parked.push(command),
            command if writes(&command) => self.write(command).await,
            // 上面两条已经接走。
            Command::Submit(..) | Command::Import(..) | Command::Edit(..) => {}
            Command::Hold(answer) => {
                let free = self.idle();
                let _ = answer.send(if free {
                    let lease = Uuid::new_v4().to_string();
                    self.held = Some((lease.clone(), Instant::now() + HOLD_FOR));
                    Ok(lease)
                } else {
                    Err(ServiceError::Conflict(
                        "话题正在回复、有待处理的消息，或已被占住".into(),
                    ))
                });
            }
            Command::Release(lease, answer) => {
                if self.held.as_ref().is_some_and(|(held, _)| *held == lease) {
                    self.release().await;
                }
                let _ = answer.send(Ok(()));
            }
            Command::Stop(scope, retract_within, only, round, answer) => {
                let result = self.stop(scope, retract_within, only, round).await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Discard(answer) => {
                let result = self.discard().await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Waiting(answer) => {
                let _ = answer.send(Ok(self.waiting()));
            }
            #[cfg(test)]
            Command::Crash => panic!("测试：所有者意外终止"),
            Command::Withdraw(id, answer) => {
                let result = match self.record.queue.iter().position(|entry| entry.id == id) {
                    Some(at) => {
                        // 排队和退回一次落盘。重启前已进历史的消息只取消推进。
                        let admitted = self.admitted_before().await;
                        let entry = self.record.queue.remove(at);
                        let give_back = entry.message.as_deref().is_some_and(|m| {
                            message_role(m).as_deref() == Some("user")
                                && !message_id(m).is_some_and(|id| admitted.contains(&id))
                        });
                        if give_back {
                            self.record.returned.push(entry.clone());
                        }
                        let result = self.persist().await;
                        match result {
                            Ok(()) => self.settle_pause(),
                            Err(_) => {
                                if give_back {
                                    self.record.returned.pop();
                                }
                                self.record.queue.insert(at, entry);
                            }
                        }
                        result
                    }
                    None => Err(ServiceError::NotFound("这条消息已不在排队中".into())),
                };
                self.negotiate();
                self.project();
                let _ = answer.send(result);
            }
            Command::Resume(answer) => {
                self.paused = None;
                self.rounds = 0;
                self.project();
                let _ = answer.send(Ok(()));
            }
            Command::ConfirmReturned(ids, answer) => {
                let kept = self.record.returned.clone();
                self.record
                    .returned
                    .retain(|entry| !ids.contains(&entry.id));
                let result = self.persist().await;
                if result.is_err() {
                    // 签收记不下就不算签收：退回的消息留在记录里。
                    self.record.returned = kept;
                }
                self.project();
                let _ = answer.send(result);
            }
            // 答复引出组装的下一步，那一步有了结果才回（见 `assembly`）。
            Command::Prepared(prepared, answer) => self.compacted(prepared, answer).await,
            Command::Materials(materials, answer) => self.materials(materials, answer).await,
        }
    }

    /// 提交、接收与历史改动。`gone`：话题在被占住期间没了，不做，原文留在调用方。
    async fn write(&mut self, command: Command) {
        self.write_unless(command, false).await;
    }

    async fn write_unless(&mut self, command: Command, gone: bool) {
        self.discarded &= gone;
        let lost = || ServiceError::NotFound(TOPIC_GONE.into());
        match command {
            Command::Submit(submit, answer) => {
                let result = if gone {
                    Err(lost())
                } else {
                    match self.submit(submit).await {
                        Ok(done) => {
                            let mut watermark = None;
                            if !done.queued {
                                if !done.replayed {
                                    self.pending_submit_watermark_for = done.id.clone();
                                    self.advance().await;
                                    self.pending_submit_watermark_for = None;
                                    watermark = self.last_admitted_watermark.take();
                                }
                                if watermark.is_none() {
                                    if let Some(ref msg_id) = done.message_id {
                                        watermark = self.lookup_question_watermark(msg_id);
                                    }
                                }
                            }
                            Ok((done, watermark))
                        }
                        Err(error) => Err(error),
                    }
                };
                self.project();
                let _ = answer.send(result);
            }
            Command::Import(import, answer) => {
                let result = if gone {
                    Err(lost())
                } else {
                    self.import(import).await
                };
                self.project();
                let _ = answer.send(result);
            }
            Command::Edit(edit, answer) => {
                let result = if gone {
                    Err(lost())
                } else {
                    self.edit(edit).await
                };
                self.project();
                let _ = answer.send(result);
            }
            _ => {}
        }
    }

    fn lookup_question_watermark(&self, msg_id: &str) -> Option<SubmitWatermark> {
        let db = self.shared.history.database();
        let (history_reset_seq, topic_seq, remote_msg_count, question_ordinal) = db
            .question_watermark(&self.record.topic, msg_id)
            .ok()
            .flatten()?;
        Some(SubmitWatermark {
            hub_epoch: db.hub_epoch().to_string(),
            history_reset_seq,
            remote_msg_count,
            topic_seq,
            question_ordinal,
        })
    }

    /// 放开占用：期间等着的命令依次处理。话题若在这期间被删除或归档，它们不被接受，原文留在调用方。
    async fn release(&mut self) {
        self.held = None;
        let parked = std::mem::take(&mut self.parked);
        if parked.is_empty() {
            return;
        }
        let gone = !matches!(
            self.shared.history.exists(&self.record.topic).await,
            Ok(true)
        );
        for command in parked {
            self.write_unless(command, gone).await;
        }
    }

    /// 带回执的提交：同一个键只接受一次，再来时给出当时的答复。
    async fn submit(&mut self, mut submit: Submit) -> ServiceResult<Submitted> {
        let Some(ReceiptKey { key, fingerprint }) = submit.receipt.take() else {
            return self.accept(submit, None).await;
        };
        if let Some(known) = self
            .record
            .receipts
            .iter()
            .find(|receipt| receipt.key == key)
        {
            if known.fingerprint != fingerprint {
                return Err(ServiceError::Conflict(
                    "同一个回执键对应的内容与上次不同".into(),
                ));
            }
            return Ok(Submitted {
                id: known.id.clone(),
                message_id: known.message_id.clone(),
                replayed: true,
                queued: known.queued,
            });
        }
        self.accept(submit, Some((key, fingerprint))).await
    }

    fn note_receipt(&mut self, receipt: Option<(String, String)>, done: &Submitted) {
        let Some((key, fingerprint)) = receipt else {
            return;
        };
        let now = now_ms();
        let receipts = &mut self.record.receipts;
        receipts.push(Receipt {
            key,
            fingerprint,
            id: done.id.clone(),
            message_id: done.message_id.clone(),
            queued: done.queued,
            at: now,
        });
        receipts.retain(|receipt| now - receipt.at < RECEIPT_DAYS * 24 * 3600 * 1000);
        let extra = receipts.len().saturating_sub(MAX_RECEIPTS);
        receipts.drain(..extra);
    }

    /// 重复提交（那项意图早已接受）：只补记回执。记不下就报错，调用方重发时再记。
    async fn acknowledge(
        &mut self,
        done: Submitted,
        receipt: Option<(String, String)>,
    ) -> ServiceResult<Submitted> {
        if receipt.is_none() {
            return Ok(done);
        }
        let receipts = self.record.receipts.clone();
        self.note_receipt(receipt, &done);
        if let Err(error) = self.persist().await {
            self.record.receipts = receipts;
            return Err(error);
        }
        Ok(done)
    }

    async fn import(&mut self, import: Import) -> ServiceResult<()> {
        let ids: Vec<String> = import
            .queue
            .iter()
            .chain(&import.returned)
            .filter_map(|item| message_id(&item.message))
            .collect();
        let present = move |messages: &Messages| {
            Ok(ids
                .iter()
                .filter(|id| position(messages, id).is_some())
                .cloned()
                .collect::<HashSet<_>>())
        };
        let mut known = self
            .shared
            .history
            .inspect(&self.record.topic, present)
            .await?;
        let waiting = self
            .record
            .queue
            .iter()
            .chain(&self.record.returned)
            .filter_map(|entry| message_id(entry.message.as_deref()?));
        known.extend(
            waiting.chain(
                self.record
                    .reply
                    .as_ref()
                    .and_then(|reply| reply.entry.answers.clone()),
            ),
        );
        let (queued, returned) = (self.record.queue.len(), self.record.returned.len());
        for (items, back) in [(import.queue, false), (import.returned, true)] {
            for item in items {
                if !message_id(&item.message).is_some_and(|id| known.insert(id)) {
                    continue;
                }
                let user = message_role(&item.message).as_deref() == Some("user");
                let entry = Entry {
                    id: Uuid::new_v4().to_string(),
                    preview: preview(&item.message),
                    message: Some(item.message),
                    remove_from: None,
                    trigger: if user && !back {
                        Trigger::Reply
                    } else {
                        item.trigger
                    },
                    prompt: item.prompt,
                    continuation: false,
                    compress: false,
                    answers: None,
                    takeover: false,
                    options: None,
                    speakers: None,
                    remove: None,
                    opening: None,
                    unless_sent: false,
                };
                let list = if back {
                    &mut self.record.returned
                } else {
                    &mut self.record.queue
                };
                list.push(entry);
            }
        }
        if let Err(error) = self.persist().await {
            self.record.queue.truncate(queued);
            self.record.returned.truncate(returned);
            return Err(error);
        }
        if self.record.queue.len() > queued {
            self.paused = self.paused.take().or(import.paused);
        }
        self.negotiate();
        Ok(())
    }

    /// 单聊访客准入校验：每位 `id` 须为安全路径段、配置可读，且等于话题主或位于本话题 `allowedGuests` 内。
    async fn check_guests(&self, speakers: &[String]) -> ServiceResult<()> {
        let agents_dir = self.shared.groups.agents_dir.clone();
        let owner_id = self.record.topic.owner_id.clone();
        let topic_id = self.record.topic.topic_id.clone();
        let unique = dedup_speakers(speakers);
        let allowed = tokio::task::spawn_blocking(move || {
            let Some(host) = read_agent_obj(&agents_dir, &owner_id) else {
                return false;
            };
            let guests: HashSet<String> = host
                .get("topics")
                .and_then(serde_json::Value::as_array)
                .and_then(|topics| {
                    topics.iter().find(|topic| {
                        topic.get("id").and_then(serde_json::Value::as_str)
                            == Some(topic_id.as_str())
                    })
                })
                .and_then(|topic| topic.get("allowedGuests"))
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_owned)
                .collect();
            unique.iter().all(|id| {
                super::history::valid_segment(id)
                    && (id == &owner_id || guests.contains(id))
                    && read_agent_obj(&agents_dir, id).is_some()
            })
        })
        .await
        .map_err(ServiceError::internal)?;
        if allowed {
            Ok(())
        } else {
            Err(ServiceError::InvalidRequest(GUEST_DENIED.into()))
        }
    }

    /// 群聊字段与单聊访客准入在接受之前核对：被拒的意图当场告诉调用方，不留到轮到它时。
    async fn check_group(&self, submit: &Submit) -> ServiceResult<()> {
        let invalid = |reason: &str| Err(ServiceError::InvalidRequest(reason.into()));
        if !self.group() {
            if submit.remove.is_some() || submit.opening.is_some() {
                return invalid(GROUP_ONLY);
            }
            if let Some(speakers) = submit.speakers.as_deref() {
                if submit.trigger != Trigger::Reply || speakers.is_empty() {
                    return invalid("单聊访客邀请须指定 trigger: reply 且 speakers 非空");
                }
                if submit.remove_from.is_some() && speakers.len() != 1 {
                    return invalid("重新回复访客时只能指定一位发言者");
                }
                self.check_guests(speakers).await?;
            }
            return Ok(());
        }
        if submit.remove_from.is_some() {
            return invalid("群聊话题的重做用 remove 与 speakers");
        }
        // 群已不在、或是游戏群（发言只由对局发起）：当场拒绝。
        let roster = self.roster().await?;
        let member = |id: &String| roster.members.iter().any(|member| member.id == *id);
        let speakers = submit.speakers.as_deref();
        if speakers.is_some_and(|speakers| speakers.is_empty() || !speakers.iter().all(member)) {
            return invalid("指定的发言者不是这个群的活跃成员");
        }
        if submit.remove.is_some()
            && (speakers.map_or(0, <[String]>::len) != 1 || submit.message.is_some())
        {
            return invalid("重做须指定一位发言者，且不带消息");
        }
        if submit.opening.is_some()
            && (roster.mode != Mode::Jev || submit.message.is_some() || speakers.is_some())
        {
            return invalid("opening 只用于 JEV 群，且不带消息与发言者");
        }
        Ok(())
    }

    async fn accept(
        &mut self,
        submit: Submit,
        receipt: Option<(String, String)>,
    ) -> ServiceResult<Submitted> {
        if let Some(expected) = &submit.expected_host_reply {
            if self.group()
                || !self.record.reply.as_ref().is_some_and(|r| {
                    &r.id == expected && r.speaker.is_none() && self.unsaved.is_none()
                })
            {
                return Err(ServiceError::Conflict(
                    "发起邀请的主回复已结束或发生变化".into(),
                ));
            }
        }
        self.check_group(&submit).await?;
        let busy = self.record.reply.is_some()
            || !self.record.queue.is_empty()
            || self.record.round.is_some();
        if submit.immediate && busy {
            return Err(ServiceError::Conflict(
                "话题正在回复或有待处理的消息".into(),
            ));
        }
        let message = submit.message.as_deref();
        let id = message.and_then(message_id);
        let user = message.and_then(message_role).as_deref() == Some("user");
        if user && message.is_some_and(|m| merged_ids(m).is_some()) {
            return Err(ServiceError::InvalidRequest(
                "_mergedSubmitIds 仅供队列维护".into(),
            ));
        }
        // 照做就是删掉这条消息和它后面的全部内容，却什么都不发：重新回复不带消息，改写走 `history`。
        if id.is_some() && id == submit.remove_from {
            return Err(ServiceError::InvalidRequest(
                "removeFrom 不能指向这次提交的消息自己".into(),
            ));
        }
        let again = |entry: Option<&str>| Submitted {
            id: entry.map(str::to_owned),
            message_id: id.clone(),
            replayed: true,
            queued: busy,
        };
        // 同一条消息重复提交不会入队两次。
        if let Some(entry) = self.record.queue.iter().find(|entry| {
            id.as_ref().is_some_and(|id| {
                entry
                    .message
                    .as_deref()
                    .is_some_and(|m| submitted_as(m, id))
            })
        }) {
            let mut done = again(Some(&entry.id));
            done.message_id = entry.message.as_deref().and_then(message_id);
            return self.acknowledge(done, receipt).await;
        }
        // 正在回复的就是这条消息：重发的提交不再排一次。
        if let Some(reply) = self
            .record
            .reply
            .as_ref()
            .filter(|reply| id.is_some() && reply.entry.answers == id)
        {
            let done = again(Some(&reply.entry.id));
            return self.acknowledge(done, receipt).await;
        }
        let mut can_merge = false;
        // 已经在历史里：上一次提交其实成功了（调用方等超时后重发），不再排队，也不再回复。
        if let (Some(id), None) = (id.clone(), &submit.remove_from) {
            let present = move |messages: &Messages| {
                Ok(messages
                    .iter()
                    .rev()
                    .find(|m| submitted_as(m, &id))
                    .and_then(|m| message_id(m)))
            };
            // 历史一时读不了就照常排队，入场时再分辨；不能把未核实的重试拼进另一条。
            let checked = self
                .shared
                .history
                .inspect(&self.record.topic, present)
                .await;
            can_merge = checked.is_ok();
            if let Ok(Some(canonical)) = checked {
                let mut done = again(None);
                done.message_id = Some(canonical);
                return self.acknowledge(done, receipt).await;
            }
        }
        // 空闲时当场核对要替换的消息；忙时它可能正是还没存好的回复，留到入场时核对。
        if let (false, Some(target)) = (busy, submit.remove_from.clone()) {
            let own = id.clone();
            let lost =
                move |messages: &Messages| Ok(target_gone(messages, Some(&target), own.as_deref()));
            if self
                .shared
                .history
                .inspect(&self.record.topic, lost)
                .await?
            {
                return Err(ServiceError::Conflict(TARGET_GONE.into()));
            }
        }
        // 重做：空闲时当场核对那条消息还在、且是这位成员说的。
        if let (false, Some(target), Some(agent)) = (
            busy,
            submit.remove.clone(),
            submit
                .speakers
                .as_ref()
                .and_then(|all| all.first().cloned()),
        ) {
            let lost = move |messages: &Messages| Ok(!spoken_by(messages, &target, &agent));
            if self
                .shared
                .history
                .inspect(&self.record.topic, lost)
                .await?
            {
                return Err(ServiceError::Conflict(REDO_GONE.into()));
            }
        }
        let preview = message.and_then(preview);
        let entry = Entry {
            id: Uuid::new_v4().to_string(),
            message: submit.message,
            remove_from: submit.remove_from,
            trigger: if user { Trigger::Reply } else { submit.trigger },
            prompt: submit.prompt,
            continuation: false,
            compress: false,
            answers: None,
            takeover: false,
            preview,
            options: submit.options,
            speakers: if self.group() {
                submit.speakers
            } else {
                submit.speakers.map(|list| dedup_speakers(&list))
            },
            remove: submit.remove,
            opening: submit.opening,
            unless_sent: submit.unless_sent && !user,
        };
        if user && can_merge && !self.group() {
            if let Some(tail) = self
                .record
                .queue
                .last()
                .filter(|tail| !self.redo.contains(&tail.id))
            {
                if let Some(merged) = merge_user(tail, &entry) {
                    let done = Submitted {
                        id: Some(tail.id.clone()),
                        message_id: message_id(&merged),
                        replayed: false,
                        queued: true,
                    };
                    let tail = self.record.queue.last_mut().unwrap();
                    let before = Before {
                        entry: tail.id.clone(),
                        message: tail.message.replace(merged),
                        preview: tail.preview.take(),
                    };
                    tail.preview = tail.message.as_deref().and_then(self::preview);
                    let receipts = self.record.receipts.clone();
                    self.note_receipt(receipt, &done);
                    if let Err(error) = self.persist().await {
                        self.restore(vec![before]);
                        self.record.receipts = receipts;
                        return Err(error);
                    }
                    self.negotiate();
                    return Ok(done);
                }
            }
        }
        let entry_id = entry.id.clone();
        let done = Submitted {
            id: Some(entry_id.clone()),
            message_id: id,
            replayed: false,
            queued: busy,
        };
        let receipts = self.record.receipts.clone();
        self.record.queue.push(entry);
        // 排队项与回执一次写下：分两次写，其间退出的话，重发的同一个键会再排一次。
        self.note_receipt(receipt, &done);
        if let Err(error) = self.persist().await {
            // 没能落盘就不算接受，由调用方保留原文。
            self.record.queue.retain(|entry| entry.id != entry_id);
            self.record.receipts = receipts;
            return Err(error);
        }
        self.negotiate();
        Ok(done)
    }

    /// 停止当前回复；没入场的用户消息退回输入框，别处来的消息照常入场但不再触发回复。
    ///
    /// 群聊另有两种范围：`Round` 让当前这位说完、后面的不再说；`Reply` 只中止当前这一位，计划照常继续。
    async fn stop(
        &mut self,
        scope: StopScope,
        retract_within: Option<Duration>,
        only: Option<String>,
        round: Option<String>,
    ) -> ServiceResult<bool> {
        let group = self.group();
        if !group && scope != StopScope::All {
            return Err(ServiceError::InvalidRequest("单聊话题只能整体停止".into()));
        }
        if !group && round.is_some() {
            return Err(ServiceError::InvalidRequest("round 只用于群话题".into()));
        }
        // 指明了要停哪一条、而它已不是当前这一条：这次停止来晚了，不去动后来的回复与排队。
        if only.is_some_and(|only| only != self.reply_id()) {
            return Ok(true);
        }
        // 群聊指明了要停哪一轮：那一轮已经结束或换了一轮，同样作罢。
        if round.is_some_and(|round| {
            self.record
                .round
                .as_ref()
                .is_none_or(|current| current.id != round)
        }) {
            return Ok(true);
        }
        let in_flight = self.unsaved.is_none() && self.record.reply.is_some();
        if scope == StopScope::Reply {
            if in_flight {
                self.interrupt();
                if self
                    .record
                    .reply
                    .as_ref()
                    .is_some_and(|reply| !reply.unanswered())
                {
                    self.settle(Phase::Cancelled, None).await;
                } else {
                    // 请求还没发出，或后端还没开始答复：不留消息，要重做的那一条也留着。
                    self.drop_reply(Phase::Cancelled);
                    let _ = self.persist().await;
                }
            }
            return Ok(false);
        }
        // 上一次撤回或改动还没核对完（见 `replay`）：先做完它。
        self.replay().await;
        // 按核心自己的时钟算：窗口的计时会随重新订阅而重来。群聊不撤回提问：它可能已经有人回应过。
        let retract = !group
            && self.record.intent.is_none()
            && retract_within
                .is_some_and(|within| self.asked_at.is_some_and(|at| at.elapsed() <= within));
        let admitted = self.admitted_before().await;
        // 只撤回由用户消息直接触发的回复：重新回复、续写与来信没有可以放回输入框的提问。
        let question = self
            .record
            .reply
            .as_ref()
            .filter(|_| retract && in_flight)
            .and_then(|reply| {
                let user = reply
                    .entry
                    .message
                    .as_deref()
                    .and_then(message_role)
                    .as_deref()
                    == Some("user");
                user.then(|| reply.entry.clone())
            });
        // 从这里到落盘只改记录：写不下就照 `before` 原样放回，停止报错，回复照常进行。
        let before = (self.record.clone(), self.paused.clone());
        // 被撤回的提问比排队的消息发得早，放回时也在前面。
        self.record.returned.extend(question.clone());
        let mut kept = vec![];
        for mut entry in std::mem::take(&mut self.record.queue) {
            match entry.message.as_deref().and_then(message_role) {
                // 上次运行已经写进历史的：留在历史里，不再退回一份。
                Some(_)
                    if entry
                        .message
                        .as_deref()
                        .and_then(message_id)
                        .is_some_and(|id| admitted.contains(&id)) => {}
                Some(role) if role == "user" => self.record.returned.push(entry),
                Some(_) => {
                    entry.trigger = Trigger::None;
                    kept.push(entry);
                }
                None => {}
            }
        }
        self.record.queue = kept;
        self.paused = None;
        let id = self.reply_id();
        let closing = scope == StopScope::Round && in_flight && self.record.round.is_some();
        let mut deciding = None;
        if let (true, Some(round)) = (closing, &mut self.record.round) {
            // 当前这位说完就收场。
            round.plan.clear();
            round.closing = true;
        } else {
            deciding = self.record.round.take().and_then(|round| round.deciding);
        }
        let halting = in_flight && !closing;
        // 还没发出（或后端还没开始答复）的接续、重新回复与群聊发言什么都没收到：历史保持原样，不添一条空的“已中止”。
        let bare = |reply: &ReplyRecord| {
            reply.entry.continuation || reply.entry.remove_from.is_some() || reply.speaker.is_some()
        };
        let dropped = halting
            && self.record.reply.as_ref().is_some_and(|reply| {
                reply.unanswered() && reply.entry.message.is_none() && bare(reply)
            });
        let question = question.filter(|_| halting && !dropped);
        if let Some(asked) = question
            .as_ref()
            .and_then(|question| message_id(question.message.as_deref()?))
        {
            // 提问退回与“还要从历史里删掉它”一次写下：其间退出，重启照着删完，不会留下两份。
            self.record.intent = Some(Intent::Retract { message: asked });
        }
        if dropped || question.is_some() {
            self.record.reply = None;
        }
        if let Err(error) = self.persist().await {
            (self.record, self.paused) = before;
            return Err(error);
        }
        // 等着的裁决作废；迟到的答复会被拒绝。
        if let Some(plan) = deciding {
            self.shared.views.close_prepare(&plan);
            self.prepare_until = None;
        }
        if !halting {
            return Ok(false);
        }
        self.abort_request(&id);
        if dropped {
            self.forget_reply(&id, Phase::Cancelled);
            return Ok(false);
        }
        match question {
            Some(question) => self.retract(id, question).await.map(|()| false),
            None => {
                self.settle(Phase::Cancelled, None).await;
                Ok(false)
            }
        }
    }

    /// 通知后端中断正在收流的请求。
    fn interrupt(&self) {
        self.abort_request(&self.reply_id());
    }

    fn abort_request(&self, id: &str) {
        if let Some(live) = &self.live {
            self.shared.upstream.notify(
                &self.shared.tasks,
                &live.transport,
                serde_json::json!({ "requestId": id }),
            );
        }
    }

    /// 上次运行留下的排队里，消息已经在历史里的那些（入场写了历史，记录没来得及更新）。
    async fn admitted_before(&self) -> HashSet<String> {
        let left = |entry: &&Entry| self.redo.contains(&entry.id);
        let ids: Vec<String> = self
            .record
            .queue
            .iter()
            .filter(left)
            .filter_map(|entry| message_id(entry.message.as_deref()?))
            .collect();
        if ids.is_empty() {
            return HashSet::new();
        }
        let present = move |messages: &Messages| {
            Ok(ids
                .iter()
                .filter(|id| position(messages, id).is_some())
                .cloned()
                .collect())
        };
        self.shared
            .history
            .inspect(&self.record.topic, present)
            .await
            .unwrap_or_default()
    }

    /// 回复就此作废，不写入历史。
    fn drop_reply(&mut self, phase: Phase) {
        let id = self.reply_id();
        self.record.reply = None;
        self.forget_reply(&id, phase);
    }

    /// 记录里已经没有这条回复：收掉它在内存与视图里的痕迹。
    fn forget_reply(&mut self, id: &str, phase: Phase) {
        self.prepare_until = None;
        self.end_assembly();
        self.shared.views.close_prepare(id);
        self.live = None;
        self.unsaved = None;
        self.shared.views.set_phase(id, phase, None);
    }

    /// 话题即将被删除：什么都不保存、不退回，所有者随后空闲退出。
    async fn discard(&mut self) -> ServiceResult<()> {
        if let Some(live) = &self.live {
            let request = serde_json::json!({ "requestId": self.reply_id() });
            self.shared
                .upstream
                .notify(&self.shared.tasks, &live.transport, request);
        }
        if self.record.reply.is_some() {
            self.drop_reply(Phase::Cancelled);
        }
        self.end_round();
        self.record.queue.clear();
        self.record.returned.clear();
        self.record.receipts.clear();
        self.record.intent = None;
        self.redo.clear();
        (self.paused, self.rounds, self.retry, self.discarded) = (None, 0, None, true);
        // 记录没删掉时留下来重试，否则重启后它会回来。
        self.persist().await
    }

    /// 撤回的后一半。记录里已经写下：这条回复作废、提问在待退回里、还要从历史里删掉它（见 `stop`）。
    async fn retract(&mut self, id: String, question: Entry) -> ServiceResult<()> {
        self.prepare_until = None;
        self.end_assembly();
        self.shared.views.close_prepare(&id);
        self.live = None;
        self.at("retract:recorded").await;
        let asked = question
            .message
            .as_deref()
            .and_then(message_id)
            .unwrap_or_default();
        let result = self.unask(&asked, Some(&id)).await;
        if result.is_err() {
            // 删不掉：提问留在历史里，就不再退回，免得出现两份。
            self.record.returned.retain(|entry| entry.id != question.id);
        }
        self.record.intent = None;
        let _ = self.persist().await;
        result
    }

    /// 把被撤回的提问从历史里删掉。`turn`：随它一起撤回的那条回复，结局与历史的改动一步告诉订阅者。
    async fn unask(&mut self, asked: &str, turn: Option<&str>) -> ServiceResult<()> {
        let target = asked.to_owned();
        let removed = self
            .shared
            .history
            .mutate_if_with_mirror(&self.record.topic, None, move |messages| {
                let at = position(messages, &target);
                Ok(at.map(|at| messages.remove(at)).is_some())
            })
            .await;
        let (changes, watermark, result) = match removed {
            Ok(((true, _revision), mirror)) => {
                let commit = match mirror {
                    Some(handle) => handle.await.ok().flatten(),
                    None => None,
                };
                let watermark = commit.map(|commit| TurnWatermark {
                    hub_epoch: self.shared.history.database().hub_epoch().to_string(),
                    history_reset_seq: commit.history_reset_seq,
                    topic_seq: commit.msg_change_seq,
                    remote_msg_count: commit.hub_message_count as i64,
                });
                (vec![view::removal(&[asked.to_owned()])], watermark, Ok(()))
            }
            Ok(((false, _), _)) | Err(ServiceError::NotFound(_)) => (vec![], None, Ok(())),
            Err(error) => (vec![], None, Err(error)),
        };
        match turn {
            Some(id) => self.shared.views.finish_with_watermark(
                id,
                &self.record.topic,
                changes,
                None,
                Phase::Retracted,
                None,
                watermark,
            ),
            None => self.shared.views.changed(&self.record.topic, changes),
        }
        result
    }

    /// 上次运行（或上一条命令）做到一半的一步：做完，或撤掉。要在补存回复之前：`Edit` 拿历史此刻的版本对照。
    async fn replay(&mut self) {
        match self.record.intent.take() {
            None => return,
            Some(Intent::Retract { message }) => {
                if self.unask(&message, None).await.is_err() {
                    let same = |entry: &Entry| {
                        entry.message.as_deref().and_then(message_id).as_deref()
                            == Some(message.as_str())
                    };
                    self.record.returned.retain(|entry| !same(entry));
                }
            }
            Some(Intent::Edit { revision, before }) => {
                match self.shared.history.revision(&self.record.topic).await {
                    // 历史没改成：排队那一半也改回去。
                    Ok(now) if now.eq_ignore_ascii_case(&revision) => self.restore(before),
                    // 历史已经改了，这一步其实做完了；话题没了的话也无从改回。
                    Ok(_) | Err(ServiceError::NotFound(_)) => {}
                    Err(error) => {
                        tracing::warn!(%error, "half-done edit not checked yet");
                        self.record.intent = Some(Intent::Edit { revision, before });
                        return;
                    }
                }
            }
        }
        let _ = self.persist().await;
    }

    // ---- 其他写入口 ----

    /// 与排队、回复在同一处串行。整体替换不能与已发出的回复并行；按标识的改动随时可做，
    /// 但不能动进行中的回复和它回应的那条消息。
    async fn edit(&mut self, edit: Edit) -> ServiceResult<(String, bool, Option<MirrorHandle>)> {
        let Edit {
            topic: _,
            expect,
            replace,
            upsert,
            after,
            insert,
            remove,
            require_idle,
            prefetched,
        } = edit;
        let mut runs = vec![(after, upsert)];
        runs.extend(insert.into_iter().map(|run| (run.after, run.messages)));
        if require_idle {
            self.replay().await;
            if self.record.reply.is_some()
                || self.unsaved.is_some()
                || !self.record.queue.is_empty()
                || self.record.round.is_some()
                || self.record.intent.is_some()
            {
                return Err(if self.record.reply.is_some() || self.unsaved.is_some() {
                    ServiceError::typed_conflict(
                        ConflictKind::MessageStreaming,
                        "话题正在回复，请稍后重试",
                    )
                } else {
                    ServiceError::typed_conflict(
                        ConflictKind::TopicBusy,
                        "话题正忙或有待处理的消息，请稍后重试",
                    )
                });
            }
        }
        if let Some(reply) = &self.record.reply {
            if replace.is_some() && reply.sent {
                return Err(ServiceError::typed_conflict(
                    ConflictKind::MessageStreaming,
                    "话题正在回复，请先停止",
                ));
            }
            let own = |id: &String| *id == reply.id;
            let held = |id: &String| {
                own(id)
                    || reply.entry.answers.as_ref() == Some(id)
                    || reply.after.as_ref() == Some(id)
            };
            if remove.iter().any(held)
                || runs
                    .iter()
                    .flat_map(|(_, list)| list)
                    .filter_map(|message| message_id(message))
                    .any(|id| own(&id))
            {
                return Err(ServiceError::typed_conflict(
                    ConflictKind::MessageStreaming,
                    "这条消息正在回复中，请先停止",
                ));
            }
        }
        // 上一次改动还没核对完（见 `replay`）：先做完它，仍做不了就不叠新的。
        self.replay().await;
        if self.record.intent.is_some() {
            return Err(ServiceError::typed_conflict(
                ConflictKind::PendingIntent,
                "上一次改动还没有核对完，请稍后重试",
            ));
        }
        let topic = self.record.topic.clone();
        let mut expect = expect;
        // 还没进历史的消息就地更新；后面没做成时照 `before` 改回去。
        let mut before = vec![];
        let waiting = self
            .record
            .queue
            .iter_mut()
            .chain(&mut self.record.returned);
        for entry in waiting {
            let id = entry.message.as_deref().and_then(message_id);
            for (_, upsert) in &mut runs {
                if let Some(at) = upsert
                    .iter()
                    .position(|message| id.is_some() && message_id(message) == id)
                {
                    let message = upsert.remove(at);
                    before.push(Before {
                        entry: entry.id.clone(),
                        message: entry.message.replace(message),
                        preview: entry.preview.take(),
                    });
                    entry.preview = entry.message.as_deref().and_then(preview);
                }
            }
        }
        let topic = &topic;
        let only_waiting =
            replace.is_none() && runs.iter().all(|(_, list)| list.is_empty()) && remove.is_empty();
        if only_waiting && !before.is_empty() {
            let revision = match self
                .shared
                .history
                .verify_revision(topic, expect.as_deref())
                .await
            {
                Ok(revision) => revision,
                Err(error) => {
                    self.restore(before);
                    return Err(error);
                }
            };
            if let Err(error) = self.persist().await {
                self.restore(before);
                return Err(error);
            }
            self.at("edit:queued").await;
            return Ok((revision, true, None));
        }
        let mixed = !before.is_empty() && !only_waiting;
        if mixed {
            // 排队与历史各写一次，其间可能退出：把排队那一半原来的样子与历史此刻的版本一起记下，重启时对照（见 `replay`）。
            let revision = match self
                .shared
                .history
                .verify_revision(topic, expect.as_deref())
                .await
            {
                Ok(revision) => revision,
                Err(error) => {
                    self.restore(before);
                    return Err(error);
                }
            };
            self.record.intent = Some(Intent::Edit {
                revision: revision.clone(),
                before: before.clone(),
            });
            // 历史须仍是记下的那一版才改，否则重启时分不清改没改成。
            expect = Some(revision);
            if let Err(error) = self.persist().await {
                self.record.intent = None;
                self.restore(before);
                return Err(error);
            }
        }
        let waiting_updated = !before.is_empty();
        self.at("edit:queued").await;
        if only_waiting {
            return Ok((
                self.shared
                    .history
                    .verify_revision(topic, expect.as_deref())
                    .await?,
                waiting_updated,
                None,
            ));
        }
        // 正在别的线程上组装的那一步读的是改动之前的历史：它的结果不用，重来一步。
        if let Some(build) = &mut self.building {
            build.stale = true;
        }
        let change = move |messages: &mut Messages| {
            let mut changed = false;
            if let Some(all) = &replace {
                changed = replace_all(messages, all);
            }
            let gone: Vec<String> = remove
                .iter()
                .filter(|id| {
                    position(messages, id)
                        .map(|at| messages.remove(at))
                        .is_some()
                })
                .cloned()
                .collect();
            let (mut put_raw, mut head) = (vec![], false);
            for (after, upsert) in &runs {
                let mut anchor = after.clone();
                for message in upsert {
                    let id = message_id(message).unwrap_or_default();
                    match position(messages, &id) {
                        Some(at) => {
                            // 消息进历史的时间由核心定，改写不改它。
                            let message = keep_timestamp(&messages[at], message);
                            if !same(&messages[at], &message) {
                                messages[at] = message.clone();
                                put_raw.push((id, message, None));
                            }
                        }
                        None => {
                            let at = match &anchor {
                                None => messages.len(),
                                Some(None) => 0,
                                Some(Some(anchor)) => {
                                    position(messages, anchor).map_or(messages.len(), |at| at + 1)
                                }
                            };
                            let previous =
                                at.checked_sub(1).and_then(|at| message_id(&messages[at]));
                            // 视图里的 `after: null` 是“放在末尾”，放到最前面的只能请窗口重读。
                            head |= at == 0 && !messages.is_empty();
                            messages.insert(at, message.clone());
                            put_raw.push((id.clone(), message.clone(), previous));
                            anchor = Some(Some(id));
                        }
                    }
                }
            }
            let put = if head {
                vec![]
            } else {
                put_raw
                    .into_iter()
                    .map(|(id, message, previous)| {
                        let ordinal =
                            position(messages, &id).and_then(|at| hub_ordinal_at(messages, at));
                        (message, previous, ordinal)
                    })
                    .collect()
            };
            Ok((changed | head, gone, put))
        };
        let (((changed, gone, put), revision), mirror) = match self
            .shared
            .history
            .mutate_if_with_mirror_prefetched(topic, expect, prefetched, change)
            .await
        {
            Ok(done) => done,
            Err(error) => {
                // 历史没改成（核对之后又被别的程序改了，或写不进去）：排队里的那一半也不留。
                if !before.is_empty() {
                    self.restore(before);
                    self.record.intent = None;
                    let _ = self.persist().await;
                }
                return Err(error);
            }
        };
        self.at("edit:history").await;
        if mixed {
            self.record.intent = None;
            let _ = self.persist().await;
        }
        if changed {
            self.shared.views.replaced(topic);
        }
        if !gone.is_empty() {
            self.shared.views.removed(topic, &gone);
        }
        for (message, after, ordinal) in put {
            self.shared
                .views
                .upserted(topic, &message, after.as_deref(), ordinal);
        }
        Ok((revision, waiting_updated, mirror))
    }

    /// 把就地更新过的排队消息改回原样（最早的那一份在前，倒着还原）。
    fn restore(&mut self, before: Vec<Before>) {
        for Before {
            entry: id,
            message,
            preview,
        } in before.into_iter().rev()
        {
            let waiting = self
                .record
                .queue
                .iter_mut()
                .chain(&mut self.record.returned);
            if let Some(entry) = { waiting }.find(|entry| entry.id == id) {
                (entry.message, entry.preview) = (message, preview);
            }
        }
    }

    fn waiting(&self) -> Vec<Box<RawValue>> {
        let item = |entry: &Entry, state: &str| {
            // 消息原样给出，不重新序列化。
            let (message, quote) = (entry.message.as_deref()?, |text: &str| {
                serde_json::to_string(text).unwrap_or_default()
            });
            let topic = serde_json::to_string(&self.record.topic).ok()?;
            let json = format!(
                "{{\"topic\":{topic},\"id\":{},\"state\":\"{state}\",\"message\":{}}}",
                quote(&entry.id),
                message.get()
            );
            RawValue::from_string(json).ok()
        };
        let queued = self
            .record
            .queue
            .iter()
            .filter_map(|entry| item(entry, "queued"));
        queued
            .chain(
                self.record
                    .returned
                    .iter()
                    .filter_map(|entry| item(entry, "returned")),
            )
            .collect()
    }

    /// 暂停只对排队和进行中的一轮有意义。
    fn settle_pause(&mut self) {
        if self.record.queue.is_empty() && self.record.round.is_none() {
            self.paused = None;
        }
    }

    // ---- 一轮回复 ----

    /// 空闲时推进排队：依次入场，直到一条需要回复的意图。
    /// 群话题的次序：排队先入场（可能换掉计划），再请计划里的下一位，JEV 群计划空了请主进程裁决，否则这一轮结束。
    async fn advance(&mut self) {
        let group = self.group();
        while self.record.reply.is_none() && self.paused.is_none() && !self.dirty {
            let Some(entry) = self.record.queue.first().cloned() else {
                break;
            };
            let (after, fresh, replaced, stamp, scene, admitted_watermark) = match self
                .admit(&entry, self.redo.contains(&entry.id), group)
                .await
            {
                Ok(admitted) => admitted,
                Err(ServiceError::NotFound(_)) => {
                    // 话题已删除，留着也无处可写。
                    self.record.queue.clear();
                    let _ = self.persist().await;
                    return;
                }
                Err(error) => {
                    self.paused = Some(error.to_string());
                    return;
                }
            };
            if self.pending_submit_watermark_for.as_deref() == Some(entry.id.as_str()) {
                self.last_admitted_watermark = admitted_watermark;
            }
            if scene.as_ref().is_some_and(|scene| scene.void) {
                // 要重做的消息已经不在：这项意图作废。
                self.record.queue.remove(0);
                let _ = self.persist().await;
                continue;
            }
            // 历史变了，等着的裁决作废，之后重新请求。
            self.abandon_plan();
            let user = entry.message.as_deref().and_then(message_role).as_deref() == Some("user");
            if user {
                self.rounds = 0;
            }
            self.record.queue.remove(0);
            // 单聊按 FIFO 写完兼容的连续消息再唤醒一次。群聊仍按原轮次计划处理。
            let more = self.record.queue.first().is_some_and(|next| {
                if group {
                    !user
                        && !entry.continuation
                        && entry.speakers.is_none()
                        && entry.opening.is_none()
                        && next.message.is_some()
                        && next.remove_from.is_none()
                } else {
                    compatible(&entry, next)
                }
            });
            let automatic =
                !user && entry.answers.is_none() && !entry.continuation && entry.message.is_some();
            // 消息早已在历史里、又不是上次运行留下的：是重复提交，已经回复过。
            let wanted = entry.trigger == Trigger::Reply && (fresh || self.redo.remove(&entry.id));
            let spent = automatic && self.rounds >= MAX_AUTO_ROUNDS;
            let reply = wanted && !more && !spent;
            if wanted && !more && spent && entry.takeover {
                // 被接手的任务不能就此丢下：留一项接续，等用户继续。
                self.record.queue.insert(
                    0,
                    Entry {
                        message: None,
                        continuation: true,
                        takeover: false,
                        preview: None,
                        ..entry.clone()
                    },
                );
                self.paused = Some(ROUNDS_SPENT.into());
            }
            if wanted && more {
                let next = &mut self.record.queue[0];
                next.trigger = Trigger::Reply;
                if !group {
                    // 来信收尾也要按用户请求组装（当前消息、画布、自动轮数）。
                    next.answers = if next.message.as_deref().and_then(message_role).as_deref()
                        == Some("user")
                    {
                        None
                    } else if user {
                        entry.message.as_deref().and_then(message_id)
                    } else {
                        entry.answers.clone()
                    };
                    next.unless_sent &= entry.unless_sent;
                }
                next.takeover |= entry.takeover;
                next.compress |= entry.compress;
                next.prompt = next.prompt.take().or_else(|| entry.prompt.clone());
                next.options = next.options.take().or_else(|| entry.options.clone());
            }
            if !reply && !replaced.is_empty() {
                // 不为它发请求：替换当场生效。
                if let Err(error) = self.replace(replaced.clone()).await {
                    self.paused = Some(error.to_string());
                }
            }
            if let (true, Some(scene)) = (reply, scene) {
                self.rounds += u32::from(automatic);
                self.open_round(&entry, scene, automatic).await;
            } else if reply {
                self.rounds += u32::from(automatic);
                // 回复的时间不早于它的提问。
                self.started_at = stamp;
                self.asked_at = (user && fresh).then(Instant::now);
                let answers = entry
                    .answers
                    .clone()
                    .or_else(|| entry.message.as_deref().and_then(message_id));
                let (speaker, entry_speakers, rest) = if let Some(speakers) = &entry.speakers {
                    let mut iter = dedup_speakers(speakers).into_iter();
                    match iter.next() {
                        Some(first) => {
                            let rest: Vec<String> = iter.collect();
                            let speaker =
                                (first != self.record.topic.owner_id).then_some(first.clone());
                            (
                                speaker,
                                Some(vec![first]),
                                (!rest.is_empty()).then_some(rest),
                            )
                        }
                        None => (None, None, None),
                    }
                } else {
                    (None, None, None)
                };
                if let Some(rest) = rest {
                    self.record.queue.insert(
                        0,
                        Entry {
                            id: Uuid::new_v4().to_string(),
                            message: None,
                            remove_from: None,
                            trigger: Trigger::Reply,
                            prompt: entry.prompt.clone(),
                            continuation: false,
                            compress: false,
                            answers: answers.clone(),
                            takeover: false,
                            preview: None,
                            options: entry.options.clone(),
                            speakers: Some(rest),
                            remove: None,
                            opening: None,
                            unless_sent: false,
                        },
                    );
                }
                self.record.reply = Some(ReplyRecord {
                    id: format!("reply_{}", Uuid::new_v4().simple()),
                    entry: Entry {
                        prompt: if speaker.is_none()
                            && entry_speakers.is_some()
                            && entry.message.is_none()
                            && entry.answers.is_none()
                        {
                            Some("[系统提示:] 受邀发言已结束，请以话题主身份结合各方意见总结并回应用户。".into())
                        } else {
                            entry.prompt
                        },
                        answers,
                        speakers: entry_speakers,
                        ..entry
                    },
                    after,
                    sent: false,
                    message: None,
                    replaced,
                    speaker,
                    invite: None,
                });
            }
            // 没记下也照常进行：重启后重复入场会被消息标识挡住，尚未发出的请求只会暂停等待。
            let _ = self.persist().await;
            if self.record.reply.is_some() {
                self.begin_assembly(automatic);
                return;
            }
        }
        if group && self.record.reply.is_none() && self.paused.is_none() && !self.dirty {
            self.next_speaker().await;
        }
    }

    /// 群话题里一项要回复的意图入场：定出谁来说。新一轮取代旧计划里还没发言的人，受邀的留在最前。
    async fn open_round(&mut self, entry: &Entry, scene: Scene, automatic: bool) {
        let mut roster = match self.roster().await {
            Ok(roster) => roster,
            Err(error) => {
                tracing::warn!(%error, "group roster unreadable, nobody speaks");
                return;
            }
        };
        // 发信的成员不回应自己。
        roster
            .members
            .retain(|member| scene.author.as_ref() != Some(&member.id));
        // 只停后续的那一轮到此为止。
        if self
            .record
            .round
            .as_ref()
            .is_some_and(|round| round.closing)
        {
            self.record.round = None;
        }
        let fresh = |plan: Vec<Speaker>, answers: Option<String>| Round {
            id: format!("round_{}", Uuid::new_v4().simple()),
            mode: roster.mode,
            answers,
            plan,
            spoken: BTreeMap::new(),
            autonomous: 0,
            max_autonomous: roster.max_autonomous,
            force_continue: false,
            closing: false,
            deciding: None,
            automatic,
            options: entry.options.clone(),
            invited: vec![],
        };
        if let Some(opening) = entry.opening {
            if roster.mode != Mode::Jev {
                return;
            }
            match (opening, &mut self.record.round) {
                // 用户要求继续：自主裁决的次数重新算。
                (Opening::Continue, Some(round)) => {
                    (round.force_continue, round.autonomous) = (true, 0)
                }
                (Opening::Continue, None) => {
                    self.record.round = Some(Round {
                        force_continue: true,
                        ..fresh(vec![], None)
                    })
                }
                (Opening::Random, _) => {
                    let first =
                        group::schedule::opening(&roster, &mut *self.shared.groups.chance.lock());
                    self.record.round = first.map(|agent_id| {
                        fresh(
                            vec![Speaker {
                                agent_id,
                                invited: false,
                                invite: None,
                            }],
                            None,
                        )
                    });
                }
            }
            return;
        }
        if let Some(speakers) = &entry.speakers {
            let round = self.record.round.get_or_insert_with(|| fresh(vec![], None));
            let member = |id: &&String| roster.members.iter().any(|member| member.id == **id);
            for id in speakers.iter().rev().filter(member) {
                group::schedule::invite(
                    &mut round.plan,
                    id,
                    Invite {
                        replaces: entry.remove.clone(),
                        prompt: entry.prompt.clone(),
                        instruction: None,
                    },
                );
            }
            return;
        }
        let tail: Vec<Line> = scene
            .tail
            .iter()
            .map(|(role, agent, text)| Line {
                role,
                agent_id: agent.as_deref(),
                text,
            })
            .collect();
        let chosen = group::schedule::plan(
            &roster,
            &tail,
            scene.last_assistant.as_deref(),
            &scene.trigger,
            &mut *self.shared.groups.chance.lock(),
        );
        let answers = entry
            .answers
            .clone()
            .or_else(|| entry.message.as_deref().and_then(message_id));
        let mut round = fresh(vec![], answers);
        if let Some(old) = self.record.round.take() {
            // 邀请是用户明说的，不随旧计划一起丢。
            round.plan = old
                .plan
                .into_iter()
                .filter(|speaker| speaker.invited)
                .collect();
        }
        let invited = |id: &String| round.plan.iter().any(|speaker| speaker.agent_id == *id);
        let rest: Vec<Speaker> = chosen
            .into_iter()
            .filter(|id| !invited(id))
            .map(|agent_id| Speaker {
                agent_id,
                invited: false,
                invite: None,
            })
            .collect();
        round.plan.extend(rest);
        if roster.mode == Mode::Jev {
            if let Some(options) = entry.options.as_deref() {
                group::schedule::pin(&mut round.plan, &roster.members, options);
            }
        }
        // 没有人要说：不开这一轮。JEV 群交给裁决。
        if !round.plan.is_empty() || round.mode == Mode::Jev {
            self.record.round = Some(round);
        }
    }

    /// 没有回复在进行、排队也都入场了：请计划里的下一位。
    async fn next_speaker(&mut self) {
        let Some(round) = &self.record.round else {
            return;
        };
        if round.deciding.is_some() {
            return;
        }
        if !round.closing && !round.plan.is_empty() {
            // 计划定下之后成员可能已被移出群：请下一位之前，先核对计划里的人此刻还是成员。
            match self.roster().await {
                Ok(roster) => {
                    let member = |speaker: &Speaker| {
                        roster
                            .members
                            .iter()
                            .any(|member| member.id == speaker.agent_id)
                    };
                    self.record
                        .round
                        .as_mut()
                        .expect("checked above")
                        .plan
                        .retain(member);
                }
                Err(ServiceError::NotFound(_)) => {
                    // 群已删除。
                    self.end_round();
                    let _ = self.persist().await;
                    return;
                }
                Err(error) => {
                    self.paused = Some(error.to_string());
                    return;
                }
            }
        }
        let Some(round) = &self.record.round else {
            return;
        };
        if round.closing || round.plan.is_empty() {
            let decide = !round.closing
                && round.mode == Mode::Jev
                && (round.force_continue || round.autonomous < round.max_autonomous);
            if decide {
                self.ask_plan();
            } else {
                self.record.round = None;
            }
            let _ = self.persist().await;
            return;
        }
        // 回复排在此刻历史的最后一条之后，时间也不早于它。
        let (after, stamp) = match self.replace(vec![]).await {
            Ok(place) => place,
            Err(ServiceError::NotFound(_)) => {
                // 话题已删除。
                self.record.queue.clear();
                self.end_round();
                let _ = self.persist().await;
                return;
            }
            Err(error) => {
                self.paused = Some(error.to_string());
                return;
            }
        };
        let round = self.record.round.as_mut().expect("checked above");
        let mut speaker = round.plan.remove(0);
        let invite = speaker
            .invited
            .then(|| speaker.invite.take().unwrap_or_default());
        if invite.is_some() {
            round.invited.push(speaker.agent_id.clone());
        }
        let automatic = round.automatic;
        self.started_at = stamp;
        self.asked_at = None;
        self.record.reply = Some(ReplyRecord {
            id: format!("reply_{}", Uuid::new_v4().simple()),
            entry: Entry {
                id: Uuid::new_v4().to_string(),
                message: None,
                remove_from: None,
                trigger: Trigger::Reply,
                prompt: invite.as_ref().and_then(|invite| invite.prompt.clone()),
                continuation: false,
                compress: false,
                answers: round.answers.clone(),
                takeover: false,
                preview: None,
                options: round.options.clone(),
                speakers: None,
                remove: None,
                opening: None,
                unless_sent: false,
            },
            after,
            sent: false,
            message: None,
            // 重做：请求发出时才换掉那一条。
            replaced: invite
                .as_ref()
                .and_then(|invite| invite.replaces.clone())
                .into_iter()
                .collect(),
            speaker: Some(speaker.agent_id),
            invite,
        });
        let _ = self.persist().await;
        self.project();
        self.begin_assembly(automatic);
    }

    /// JEV 群的计划空了：请主进程裁决下一批发言者，或收场。
    fn ask_plan(&mut self) {
        let Some(round) = &mut self.record.round else {
            return;
        };
        let id = format!("plan_{}", Uuid::new_v4().simple());
        let json = serde_json::json!({
            "kind": "plan",
            "topic": self.record.topic,
            "id": id,
            "round": round.id,
            "answers": round.answers,
            "autonomous": round.autonomous,
            "forceContinue": round.force_continue,
            "spoken": round.spoken,
            // 上一次裁决之后受邀发过言的成员：他们总是先说完才裁决，主进程据此知道这次裁决由邀请引起。
            "invited": round.invited,
        });
        round.deciding = Some(id.clone());
        // 先让视图知道在等裁决，再发请求：主进程看到请求时，`round` 已是这次裁决的样子。
        self.project();
        self.shared.views.ask_prepare(&id, json.to_string());
        self.prepare_until = Some(Instant::now() + PREPARE_WAIT);
    }

    /// 把意图写进历史，返回此时历史的最后一条；若写入了新消息，先同步等待单话题 SQLite 镜像落库
    /// 获取权威 `(hubEpoch, historyResetSeq, remoteMsgCount, topicSeq, questionOrdinal)`，再交由调用方开启 `views.open`。
    ///
    /// 要替换的消息此时不动，只返回它们的标识：请求真正发出时才移除，发不出去就什么都没丢。
    /// 最后一项是回复可用的时间，不早于历史里最晚的一条。
    ///
    /// 群话题另给出选人要用的历史尾部，免得再读一次；要重做的消息不符时这项意图作废（`void`）。
    async fn admit(
        &self,
        entry: &Entry,
        redone: bool,
        group: bool,
    ) -> ServiceResult<(
        Option<String>,
        bool,
        Vec<String>,
        i64,
        Option<Scene>,
        Option<SubmitWatermark>,
    )> {
        let topic = &self.record.topic;
        let (message, remove_from) = (entry.message.clone(), entry.remove_from.clone());
        let redo = entry
            .remove
            .clone()
            .zip(entry.speakers.as_ref().and_then(|all| all.first().cloned()));
        let (((after, replaced, stored, stamp, scene), _revision), mirror) = self
            .shared
            .history
            .mutate_if_with_mirror(topic, None, move |messages| {
                let id = message.as_deref().and_then(message_id);
                if redo
                    .as_ref()
                    .is_some_and(|(target, agent)| !spoken_by(messages, target, agent))
                {
                    return Ok((
                        None,
                        vec![],
                        None,
                        0,
                        Some(Scene {
                            void: true,
                            ..Scene::default()
                        }),
                    ));
                }
                if !redone && target_gone(messages, remove_from.as_deref(), id.as_deref()) {
                    // 照做就会把消息或回复接在不相干的位置上。
                    return Err(ServiceError::Conflict(TARGET_GONE.into()));
                }
                let from = remove_from.as_deref().and_then(|id| position(messages, id));
                let replaced: Vec<String> = from
                    .map(|at| {
                        messages[at..]
                            .iter()
                            .filter_map(|message| message_id(message))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut stored = None;
                if let Some(message) = &message {
                    if message_id(message)
                        .is_none_or(|id| !messages.iter().any(|m| submitted_as(m, &id)))
                    {
                        let message = with_timestamp(message, next_timestamp(messages))
                            .map_err(ServiceError::internal)?;
                        messages.push(message.clone());
                        let ordinal = hub_ordinal_at(messages, messages.len() - 1);
                        stored = Some((message, ordinal));
                    }
                }
                let scene = group.then(|| Scene::of(messages, id.as_deref()));
                Ok((
                    messages.last().and_then(|message| message_id(message)),
                    replaced,
                    stored,
                    next_timestamp(messages),
                    scene,
                ))
            })
            .await?;
        let commit = match mirror {
            Some(handle) => handle.await.ok().flatten(),
            None => None,
        };
        let fresh = stored.is_some() || entry.message.is_none();
        let mut admitted_watermark = None;
        if let Some((message, ordinal)) = stored {
            if let (Some(ord), Some(commit)) = (ordinal, commit) {
                admitted_watermark = Some(SubmitWatermark {
                    hub_epoch: self.shared.history.database().hub_epoch().to_string(),
                    history_reset_seq: commit.history_reset_seq,
                    remote_msg_count: commit.hub_message_count as i64,
                    topic_seq: commit.msg_change_seq,
                    question_ordinal: ord as i64,
                });
            }
            self.shared.views.upserted(topic, &message, None, ordinal);
        }
        Ok((after, fresh, replaced, stamp, scene, admitted_watermark))
    }

    /// 把要替换的消息从历史里移除，返回此后历史的最后一条与回复可用的时间。可以重做。
    async fn replace(&self, replaced: Vec<String>) -> ServiceResult<(Option<String>, i64)> {
        let topic = &self.record.topic;
        if replaced.is_empty() {
            return self
                .shared
                .history
                .inspect(topic, |messages| {
                    Ok((
                        messages.last().and_then(|message| message_id(message)),
                        next_timestamp(messages),
                    ))
                })
                .await;
        }
        let change = move |messages: &mut Messages| {
            let gone = remove_block(messages, &replaced);
            Ok((
                gone,
                messages.last().and_then(|message| message_id(message)),
                next_timestamp(messages),
            ))
        };
        let (gone, last, stamp) = self.shared.history.mutate(topic, change).await?;
        if !gone.is_empty() {
            self.shared.views.removed(topic, &gone);
        }
        Ok((last, stamp))
    }

    /// 请求没有发出：意图回到队首，用户继续时重来。
    /// 群聊：成员回到计划最前；等着的裁决作废，计划原样保留。都暂停，用户继续时重来。
    fn requeue(&mut self, reason: String) {
        self.prepare_until = None;
        self.end_assembly();
        let deciding = self
            .record
            .round
            .as_ref()
            .is_some_and(|round| round.deciding.is_some());
        let Some(reply) = self.record.reply.take() else {
            if deciding {
                self.abandon_plan();
                self.paused = Some(reason);
            }
            return;
        };
        self.shared.views.close_prepare(&reply.id);
        self.shared
            .views
            .set_phase(&reply.id, Phase::Failed, Some(reason.clone()));
        self.put_back(reply);
        self.paused = Some(reason);
        self.settle_pause();
    }

    /// 主进程对裁决的答复：下一批发言者，或收场。
    pub(super) async fn planned(&mut self, mut prepared: Prepared) -> ServiceResult<()> {
        self.abandon_plan();
        // 裁决点的人须是这个群此刻的活跃成员：别处的 Agent、不成路径的标识都不请。
        if let Some(plan) = prepared
            .plan
            .as_mut()
            .filter(|plan| plan.stop.is_none() && !plan.speakers.is_empty())
        {
            match self.roster().await {
                Ok(roster) => plan
                    .speakers
                    .retain(|id| roster.members.iter().any(|member| member.id == *id)),
                Err(error) => {
                    self.paused = Some(error.to_string());
                    return self.persist().await;
                }
            }
        }
        let round = self.record.round.as_mut().expect("checked by the caller");
        match (prepared.plan, prepared.error) {
            (Some(plan), None) if plan.stop.is_none() && !plan.speakers.is_empty() => {
                round.plan = plan
                    .speakers
                    .into_iter()
                    .map(|agent_id| Speaker {
                        agent_id,
                        invited: false,
                        invite: None,
                    })
                    .collect();
                round.autonomous += 1;
                round.force_continue = false;
                round.invited.clear();
            }
            // 收场，或没有人可说。
            (Some(_), None) => self.record.round = None,
            (_, error) => self.paused = Some(error.unwrap_or_else(|| "裁决失败".into())),
        }
        self.persist().await
    }

    /// 请求确定要发：记下“已发出”、连上后端。
    ///
    /// “已发出”（记录里的 `sent`）的意思是：请求已经交给网络，从此核心不会自己再发一次（否则工具可能重复执行）。
    /// 它不证明后端收到了。要换掉的旧消息因此不在这里移除，等后端开始答复（见 `arrived`）；
    /// 在那之前退出、连不上、后端报错或被停止，旧消息都原样留着，这项意图回到排队等用户继续。
    async fn send(
        &mut self,
        id: &str,
        request: PreparedRequest,
        stream: bool,
    ) -> ServiceResult<()> {
        self.prepare_until = None;
        self.shared.views.close_prepare(id);
        if let Some(reply) = &mut self.record.reply {
            reply.sent = true;
        }
        // 这次请求开头会看到排队里来信报告的事，它们入场时不再请求回复。
        // 群聊只认来信指定的那位成员（`speakers`）的这一轮：别人的发言不替他回应，他不会被跳过。
        let (group, speaker) = (
            self.group(),
            self.record
                .reply
                .as_ref()
                .and_then(|reply| reply.speaker.clone()),
        );
        for entry in self
            .record
            .queue
            .iter_mut()
            .filter(|entry| entry.unless_sent)
        {
            let seen = if group {
                entry
                    .speakers
                    .as_ref()
                    .zip(speaker.as_ref())
                    .is_some_and(|(all, speaker)| all.contains(speaker))
            } else {
                speaker.as_ref().is_none_or(|speaker| {
                    entry
                        .speakers
                        .as_ref()
                        .is_some_and(|all| all.contains(speaker))
                })
            };
            if seen {
                entry.trigger = Trigger::None;
            }
        }
        if let Err(error) = self.persist().await {
            // 记不下“已发出”就不发，否则重启后可能重复执行工具。
            self.requeue(error.to_string());
            return Err(error);
        }
        self.at("send:recorded").await;
        // 回复排在此时的最后一条之后，组装期间写入的内容（如压缩存档）是它的上文。
        // 有消息要换掉的，位置等换掉时再定。
        if self
            .record
            .reply
            .as_ref()
            .is_some_and(|reply| reply.replaced.is_empty())
        {
            match self.replace(vec![]).await {
                Ok((after, stamp)) => {
                    self.started_at = stamp;
                    if let Some(reply) = &mut self.record.reply {
                        reply.after = after;
                    }
                }
                Err(error) => {
                    self.requeue(error.to_string());
                    return self.persist().await;
                }
            }
        }
        let mut reply = Reply::default();
        if !stream {
            reply.expect_whole();
        }
        // 群聊第一波不做上下文预算。
        if let (Some(Budget { base, limit }), false) = (request.budget, self.group()) {
            reply.set_budget(base, limit);
        }
        let (incoming, connection, timing) =
            self.shared
                .upstream
                .open(&self.shared.tasks, &request.transport, request.body);
        self.live = Some(Live {
            timing,
            transport: request.transport,
            name: request.name,
            author: request.author,
            prefix_estimate: request.prefix_estimate,
            reply,
            incoming,
            _connection: connection,
            handoff: false,
            handoff_requested: None,
            handoff_revision: 0,
            handoff_notices: None,
            relay: None,
            heard: Instant::now(),
            progress: Instant::now(),
            checkpoint: None,
        });
        Ok(())
    }

    /// 后端开始答复：请求确实到了。要换掉的旧消息此刻才从历史里移除，回复排在此后的最后一条之后。
    async fn arrived(&mut self) -> ServiceResult<()> {
        let id = self.reply_id();
        let Some(replaced) = self
            .record
            .reply
            .as_ref()
            .map(|reply| reply.replaced.clone())
            .filter(|replaced| !replaced.is_empty())
        else {
            return Ok(());
        };
        let (after, stamp) = self.replace(replaced).await?;
        self.at("send:arrived").await;
        self.started_at = stamp;
        if let Some(reply) = &mut self.record.reply {
            reply.after = after;
            reply.replaced.clear();
        }
        self.shared.views.set_replaces(&id, &[]);
        // 没记下的话稍后重试；其间退出，重启只会把这项意图放回排队，不会再删什么。
        let _ = self.persist().await;
        Ok(())
    }

    async fn incoming(&mut self, incoming: Option<Incoming>) {
        let id = self.reply_id();
        let Some(live) = &mut self.live else { return };
        live.heard = Instant::now();
        let mut events = vec![];
        // 后端在流里明说的错，区别于连接断开。
        let (mut opened, mut reported) = (false, false);
        let ended = match incoming {
            Some(Incoming::Open { handoff }) => {
                live.handoff = handoff;
                opened = true;
                None
            }
            Some(Incoming::Bytes(bytes)) => match live.reply.read(&bytes, &mut events) {
                Ok(()) => live.reply.done().then_some(Ok(())),
                Err(error) => {
                    reported = true;
                    Some(Err(error))
                }
            },
            Some(Incoming::End) => {
                let result = live.reply.end(&mut events);
                reported = live.reply.reported_error();
                Some(result)
            }
            Some(Incoming::Failed(error)) => Some(Err(error)),
            None => Some(Err("连接意外结束".into())),
        };
        if opened || !events.is_empty() {
            live.progress = live.heard;
        }
        if !events.is_empty() && live.checkpoint.is_none() {
            live.checkpoint = Some(Instant::now() + CHECKPOINT);
        }
        self.shared.views.apply(&id, events);
        if opened {
            if let Err(error) = self.arrived().await {
                // 旧消息换不掉：这次请求作废，旧内容留着，等用户继续。
                self.interrupt();
                self.live = None;
                self.requeue(error.to_string());
                let _ = self.persist().await;
                self.project();
                return;
            }
        }
        match ended {
            // 已要求让出后，连接断开、没有结束标记都是这次让出的结果；后端在流里明说的错仍然是错。
            Some(Err(_))
                if !reported && self.live.as_ref().is_some_and(|live| live.relay.is_some()) =>
            {
                self.settle(Phase::Completed, None).await
            }
            Some(Err(error)) => self.settle(Phase::Failed, Some(error)).await,
            Some(Ok(())) => self.settle(Phase::Completed, None).await,
            None => {
                self.negotiate();
                self.consider_relay();
            }
        }
    }

    /// 群聊第一波与单聊访客轮次不在工具返回处让出：消息等当前发言者说完再入场。
    fn has_waiting(&self) -> bool {
        let guest = self
            .record
            .reply
            .as_ref()
            .is_some_and(|reply| reply.speaker.is_some());
        !self.group()
            && !guest
            && self.paused.is_none()
            && self
                .record
                .queue
                .iter()
                .any(|entry| entry.message.is_some())
    }

    /// 排队或预算变化时，告诉支持的后端在下一个工具返回处让出，或收回。
    fn negotiate(&mut self) {
        let waiting = self.has_waiting();
        let id = self.reply_id();
        let Some(live) = &mut self.live else { return };
        if !live.handoff || live.relay.is_some() {
            return;
        }
        let wanted = waiting || live.reply.over_budget();
        if wanted == live.handoff_requested.is_some() {
            return;
        }
        live.handoff_revision += 1;
        let token = live.handoff_requested.take().unwrap_or_else(Uuid::new_v4);
        live.handoff_requested = wanted.then_some(token);
        let request = serde_json::json!({
            "requestId": id,
            "action": if wanted { "prepare_handoff" } else { "cancel_handoff" },
            "handoffId": token,
            "revision": live.handoff_revision,
        });
        // 撤销若抢在它对应的预约之前到，后端会拒绝撤销、随后接受预约，在下一个工具返回处白等。
        if live.handoff_notices.is_none() {
            live.handoff_notices = Some(
                self.shared
                    .upstream
                    .in_order(&self.shared.tasks, &live.transport),
            );
        }
        if let Some(notices) = &live.handoff_notices {
            let _ = notices.send(request);
        }
    }

    /// 到达工具返回处：上下文已满，或有消息在等且模型还没接着写，就在此中止并接续。
    fn consider_relay(&mut self) {
        let waiting = self.has_waiting();
        let id = self.reply_id();
        let Some(live) = &mut self.live else { return };
        if live.relay.is_some() {
            return;
        }
        let Some(boundary) = live.reply.boundary() else {
            return;
        };
        let compress = live.reply.over_budget();
        if compress || (waiting && !boundary.continued) {
            live.relay = Some(Relay {
                compress,
                until: Instant::now() + RELAY_SETTLE,
            });
            self.shared.upstream.notify(
                &self.shared.tasks,
                &live.transport,
                serde_json::json!({ "requestId": id }),
            );
        }
    }

    async fn timer(&mut self) {
        let now = Instant::now();
        if self.retry.is_some_and(|(at, _)| at <= now) {
            if self.unsaved.is_some() {
                self.save().await;
            } else if self.persist().await.is_ok() {
                self.retry = None;
            }
        }
        if self.prepare_until.is_some_and(|at| at <= now) {
            self.requeue(self.timeout_reason());
            let _ = self.persist().await;
        }
        if self.held.as_ref().is_some_and(|(_, until)| *until <= now) {
            self.release().await;
        }
        let Some(live) = &mut self.live else { return };
        if live.relay.as_ref().is_some_and(|relay| relay.until <= now) {
            return self.settle(Phase::Completed, None).await;
        }
        if live.quiet_until() <= now {
            return self
                .settle(Phase::Failed, Some("等待响应数据超时".into()))
                .await;
        }
        if live.checkpoint.is_some_and(|at| at <= now) {
            live.checkpoint = None;
            let live = self.live.as_ref().expect("checked above");
            let message = self.compose(
                &live.reply,
                Outcome::Failed(CLOSED),
                Phase::Failed,
                live.name.as_deref(),
                live.author.as_ref(),
                None,
            );
            if let Some(reply) = &mut self.record.reply {
                reply.message = Some(message);
            }
            let _ = self.persist().await;
        }
    }

    /// 回复到此结束：定稿、保存，再决定排队何去何从。
    async fn settle(&mut self, phase: Phase, error: Option<String>) {
        let id = self.reply_id();
        // 请求发出了、后端却始终没有答复（连不上、报错、超时、程序退出）：它要换掉的消息还在历史里，
        // 就当没发出，旧内容留着，这项意图回到排队等用户继续。
        if phase == Phase::Failed
            && self
                .record
                .reply
                .as_ref()
                .is_some_and(|reply| reply.sent && !reply.replaced.is_empty())
        {
            self.interrupt();
            self.live = None;
            self.requeue(error.unwrap_or_else(|| "请求没有得到答复".into()));
            let _ = self.persist().await;
            return;
        }
        self.prepare_until = None;
        self.end_assembly();
        self.shared.views.close_prepare(&id);
        let live = self.live.take();
        let mut reply = Reply::default();
        let mut facts = String::new();
        let (mut name, mut author, mut prefix) = (None, None, None);
        if let Some(live) = live {
            live.timing.write_facts(&mut facts);
            reply = live.reply;
            (name, author, prefix) = (live.name, live.author, live.prefix_estimate);
            if let Some(relay) = live.relay.filter(|_| phase == Phase::Completed) {
                self.continue_after(relay.compress);
            }
        }
        let mut events = vec![];
        reply.settle(&mut events);
        self.shared.views.apply(&id, events);
        let outcome = match (&phase, &error) {
            (Phase::Failed, Some(error)) => Outcome::Failed(error),
            (Phase::Cancelled, _) => Outcome::Cancelled,
            _ => Outcome::Completed,
        };
        let message = self.compose(
            &reply,
            outcome,
            phase,
            name.as_deref(),
            author.as_ref(),
            prefix,
        );
        if let Some(record) = &mut self.record.reply {
            // 到这里还没换掉的就不换了：请求没有发出，或后端没有答复过。
            record.replaced.clear();
            record.sent = true;
            record.message = Some(message);
            if let (Phase::Completed, Some(speaker), Some(round)) =
                (phase, &record.speaker, &mut self.record.round)
            {
                *round.spoken.entry(speaker.clone()).or_default() += 1;
            }
        }
        // 群聊里一位成员失败不停下这一轮，后面的人照常说。
        if phase == Phase::Failed && !self.record.queue.is_empty() && !self.group() {
            self.paused = Some(format!(
                "上一轮未完成：{}",
                error.as_deref().unwrap_or("未知错误")
            ));
        }
        // 先落盘再写历史：之后任何时候退出，重启都能补上。
        let _ = self.persist().await;
        reply.write_facts(&mut facts);
        self.unsaved = Some(Unsaved {
            phase,
            error,
            recovered: false,
            facts,
        });
        self.save().await;
    }

    /// 中止处之后：有消息在等就由它们开启下一轮，否则接着做原来的任务。
    fn continue_after(&mut self, compress: bool) {
        // 接续的是同一项任务，沿用它的组装参数。
        let options = self
            .record
            .reply
            .as_ref()
            .and_then(|reply| reply.entry.options.clone());
        match self
            .record
            .queue
            .iter_mut()
            .find(|entry| entry.trigger == Trigger::Reply)
        {
            Some(entry) => {
                entry.compress |= compress;
                entry.takeover = true;
            }
            None => self.record.queue.push(Entry {
                id: Uuid::new_v4().to_string(),
                message: None,
                remove_from: None,
                trigger: Trigger::Reply,
                prompt: None,
                continuation: true,
                compress,
                answers: None,
                takeover: false,
                preview: None,
                options,
                speakers: None,
                remove: None,
                opening: None,
                unless_sent: false,
            }),
        }
    }

    async fn save(&mut self) {
        let (Some(reply), Some(unsaved)) = (&self.record.reply, &self.unsaved) else {
            return;
        };
        let (id, after, phase, recovered) = (
            reply.id.clone(),
            reply.after.clone(),
            unsaved.phase,
            unsaved.recovered,
        );
        let Some(message) = reply.message.clone() else {
            return;
        };
        let (target, value, place_after) = (id.clone(), message.clone(), after.clone());
        let result = self
            .shared
            .history
            .mutate_if_with_mirror(&self.record.topic, None, move |messages| {
                // 上次运行可能已经存好了更完整的一份，旧记录不能盖掉它。
                let kept = recovered && position(messages, &target).is_some();
                let placed = if !kept {
                    let raw_at = place(messages, &target, place_after.as_deref(), value.clone());
                    Some(hub_ordinal_at(messages, raw_at))
                } else {
                    None
                };
                Ok(placed)
            })
            .await;
        let error = unsaved.error.clone();
        match result {
            Ok(((placed_ordinal, _revision), mirror)) => {
                // 单话题快速镜像落库 SQLite（不竞争全局 reconcile_lock）后再发出 views.finish，
                // 保证 LiveHub 收到 turn_end 时 SQLite 已可见最新 topicSeq / remoteMsgCount。
                let commit = match mirror {
                    Some(handle) => handle.await.ok().flatten(),
                    None => None,
                };
                let watermark = commit.map(|commit| TurnWatermark {
                    hub_epoch: self.shared.history.database().hub_epoch().to_string(),
                    history_reset_seq: commit.history_reset_seq,
                    topic_seq: commit.msg_change_seq,
                    remote_msg_count: commit.hub_message_count as i64,
                });
                // 存好的消息与结局一步告诉订阅者：分开给的话，恰在两步之间订阅的窗口只看到结局、看不到消息。
                let changes = match placed_ordinal {
                    Some(hub_ordinal) => {
                        vec![view::upsert(&message, after.as_deref(), hub_ordinal)]
                    }
                    None => vec![],
                };
                let facts = placed_ordinal
                    .is_some()
                    .then(|| format!("{{\"message\":{}{}}}", message.get(), unsaved.facts));
                self.shared.views.finish_with_watermark(
                    &id,
                    &self.record.topic,
                    changes,
                    facts,
                    phase,
                    error,
                    watermark,
                );
            }
            Err(ServiceError::NotFound(gone)) => {
                // 话题已被删除：回复随之作废，不重建目录。
                self.shared.views.set_phase(&id, Phase::Failed, Some(gone));
                self.end_round();
                self.record.queue.clear();
                self.record.returned.clear();
            }
            Err(failure) => {
                tracing::error!(error = %failure, "reply not saved, will retry");
                self.shared
                    .views
                    .set_phase(&id, Phase::Unsaved, Some(failure.to_string()));
                self.schedule_retry();
                return;
            }
        }
        self.unsaved = None;
        self.record.reply = None;
        self.retry = None;
        let _ = self.persist().await;
    }

    async fn close(&mut self) {
        if self.live.is_some() {
            self.settle(Phase::Failed, Some(CLOSED.into())).await;
        } else if self.unsaved.is_some() {
            self.save().await;
        } else if self.dirty {
            let _ = self.persist().await;
        }
    }

    /// 写进历史的消息；内容规则见 `reply` 模块的 `write_content`。
    ///
    /// 群聊的回复写发言的成员，字段次序照旧版群聊（`buildGroupAssistantHistoryEntry`），便于对照旧文件。
    fn compose(
        &self,
        reply: &Reply,
        outcome: Outcome,
        phase: Phase,
        name: Option<&str>,
        author: Option<&Author>,
        prefix: Option<u64>,
    ) -> Box<RawValue> {
        let quote = |text: &str| serde_json::to_string(text).unwrap_or_default();
        let maybe =
            |text: Option<&String>| text.map_or_else(|| "null".to_owned(), |text| quote(text));
        let topic = &self.record.topic;
        let mut out;
        if let Some(speaker) = self
            .record
            .reply
            .as_ref()
            .and_then(|record| record.speaker.as_deref())
        {
            if self.group() {
                out = "{\"role\":\"assistant\"".to_owned();
                if let Some(name) = name {
                    out.push_str(&format!(",\"name\":{}", quote(name)));
                }
                out.push_str(&format!(",\"agentId\":{}", quote(speaker)));
                if let Some(model) = author.and_then(|author| author.model.as_deref()) {
                    let source = author.and_then(|author| author.model_source.as_ref());
                    out.push_str(&format!(
                        ",\"model\":{},\"modelSource\":{}",
                        quote(model),
                        maybe(source)
                    ));
                }
                out.push(',');
                reply.write_content(&mut out, outcome);
                out.push_str(&format!(
                    ",\"timestamp\":{},\"id\":{},\"isGroupMessage\":true,\"groupId\":{},\"topicId\":{}",
                    self.started_at,
                    quote(&self.reply_id()),
                    quote(&topic.owner_id),
                    quote(&topic.topic_id),
                ));
                if let Some(author) = author {
                    out.push_str(&format!(
                        ",\"avatarUrl\":{},\"avatarColor\":{}",
                        maybe(author.avatar_url.as_ref()),
                        maybe(author.avatar_color.as_ref())
                    ));
                }
                out.push_str(",\"isThinking\":false");
            } else {
                out = format!(
                    "{{\"role\":\"assistant\",\"id\":{}",
                    quote(&self.reply_id())
                );
                if let Some(name) = name {
                    out.push_str(&format!(",\"name\":{}", quote(name)));
                }
                out.push_str(&format!(
                    ",\"agentId\":{},\"hostAgentId\":{},\"topicId\":{},\"isGuestMessage\":true,\"isGroupMessage\":false",
                    quote(speaker),
                    quote(&topic.owner_id),
                    quote(&topic.topic_id),
                ));
                if let Some(author) = author {
                    if let Some(model) = author.model.as_deref() {
                        out.push_str(&format!(
                            ",\"model\":{},\"modelSource\":{}",
                            quote(model),
                            maybe(author.model_source.as_ref())
                        ));
                    }
                    out.push_str(&format!(
                        ",\"avatarUrl\":{},\"avatarColor\":{}",
                        maybe(author.avatar_url.as_ref()),
                        maybe(author.avatar_color.as_ref())
                    ));
                }
                out.push_str(&format!(
                    ",\"timestamp\":{},\"isThinking\":false,",
                    self.started_at
                ));
                reply.write_attributed(&mut out, outcome, Some(name.unwrap_or(speaker)));
            }
        } else {
            out = format!(
                "{{\"id\":{},\"role\":\"assistant\",\"agentId\":{},\"topicId\":{}",
                quote(&self.reply_id()),
                quote(&topic.owner_id),
                quote(&topic.topic_id),
            );
            if let Some(name) = name {
                out.push_str(&format!(",\"name\":{}", quote(name)));
            }
            out.push_str(&format!(
                ",\"timestamp\":{},\"isThinking\":false,",
                self.started_at
            ));
            reply.write_content(&mut out, outcome);
        }
        let reason = match phase {
            Phase::Completed => "completed",
            Phase::Cancelled => "cancelled",
            _ => "failed",
        };
        out.push_str(&format!(",\"finishReason\":\"{reason}\""));
        if let (Phase::Completed, Some(usage)) = (phase, reply.usage()) {
            out.push_str(&format!(
                ",\"contextUsage\":{{\"inputTokens\":{}",
                usage.input.unwrap_or_default()
            ));
            if let Some(output) = usage.output {
                out.push_str(&format!(",\"outputTokens\":{output}"));
            }
            if let Some(prefix) = prefix {
                out.push_str(&format!(",\"prefixEstimate\":{prefix}"));
            }
            out.push('}');
        }
        out.push('}');
        RawValue::from_string(out).expect("reply message is valid JSON")
    }
}

// 仅提交去重认别名；编辑、删除和回复定位始终只认正式楼层 ID。
fn merged_ids(message: &RawValue) -> Option<Vec<String>> {
    if !message.get().contains("\"_mergedSubmitIds\"") {
        return None;
    }
    #[derive(Deserialize)]
    struct Aliases {
        #[serde(rename = "_mergedSubmitIds")]
        ids: Vec<String>,
    }
    serde_json::from_str::<Aliases>(message.get())
        .ok()
        .map(|a| a.ids)
}

fn submitted_as(message: &RawValue, id: &str) -> bool {
    message_id(message).as_deref() == Some(id)
        || merged_ids(message).is_some_and(|ids| ids.iter().any(|v| v == id))
}

fn compatible(a: &Entry, b: &Entry) -> bool {
    let ordinary = |e: &Entry| {
        e.message.is_some()
            && !e.continuation
            && e.speakers.is_none()
            && e.opening.is_none()
            && e.remove.is_none()
            && e.remove_from.is_none()
    };
    ordinary(a)
        && ordinary(b)
        && a.options.as_deref().map(RawValue::get) == b.options.as_deref().map(RawValue::get)
}

fn merge_user(a: &Entry, b: &Entry) -> Option<Box<RawValue>> {
    use serde_json::Value;
    if !compatible(a, b) || a.prompt != b.prompt || a.answers.is_some() {
        return None;
    }
    let mut left: Value = serde_json::from_str(a.message.as_ref()?.get()).ok()?;
    let right: Value = serde_json::from_str(b.message.as_ref()?.get()).ok()?;
    if left["role"] != "user"
        || right["role"] != "user"
        || left["name"] != right["name"]
        || left["agentId"] != right["agentId"]
    {
        return None;
    }
    let key = match (&left["content"], &right["content"]) {
        (Value::String(_), Value::String(_)) => "/content",
        (Value::Object(x), Value::Object(y)) if x.len() == 1 && y.len() == 1 => "/content/text",
        _ => return None,
    };
    let extra = right.pointer(key)?.as_str()?;
    let Value::String(body) = left.pointer_mut(key)? else {
        return None;
    };
    if !body.is_empty() && !extra.is_empty() {
        body.push('\n');
    }
    body.push_str(extra);
    if let Some(files) = right.get("attachments").filter(|v| !v.is_null()) {
        if left["attachments"].is_null() {
            left["attachments"] = Value::Array(vec![]);
        }
        left["attachments"]
            .as_array_mut()?
            .extend(files.as_array()?.iter().cloned());
    }
    if left["_mergedSubmitIds"].is_null() {
        left["_mergedSubmitIds"] = Value::Array(vec![]);
    }
    left["_mergedSubmitIds"]
        .as_array_mut()?
        .push(right["id"].clone());
    serde_json::value::to_raw_value(&left).ok()
}

/// 消息正文的开头，供排队列表显示。
fn preview(message: &RawValue) -> Option<String> {
    #[derive(Deserialize)]
    struct Part {
        text: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Content {
        Text(String),
        Parts(Vec<Part>),
        // 窗口发来的用户消息把正文放在 text 字段里。
        Object(Part),
    }
    #[derive(Deserialize)]
    struct Head {
        content: Option<Content>,
    }
    let text = match serde_json::from_str::<Head>(message.get()).ok()?.content? {
        Content::Text(text) => text,
        Content::Parts(parts) => parts.into_iter().find_map(|part| part.text)?,
        Content::Object(part) => part.text?,
    };
    Some(text.chars().take(PREVIEW_CHARS).collect())
}

/// 群话题里选人要看的那一段历史。
#[derive(Default)]
struct Scene {
    /// 要重做的消息不在了，或不是那位成员说的：这项意图作废。
    void: bool,
    /// 触发消息之前最近几条：角色、作者、正文。
    tail: Vec<(String, Option<String>, String)>,
    /// 触发消息的正文；没有触发消息时为空。
    trigger: String,
    /// 触发消息是哪位成员发来的。
    author: Option<String>,
    /// 触发消息之前最后一条回复的作者。
    last_assistant: Option<String>,
}

impl Scene {
    fn of(messages: &Messages, trigger: Option<&str>) -> Self {
        let at = trigger.and_then(|id| position(messages, id));
        let before = &messages[..at.unwrap_or(messages.len())];
        let (role, author, text) = at.map(|at| said(&messages[at])).unwrap_or_default();
        let assistant =
            |message: &&Box<RawValue>| message_role(message).as_deref() == Some("assistant");
        Self {
            void: false,
            tail: before[before.len().saturating_sub(SCENE_LINES)..]
                .iter()
                .map(|message| said(message))
                .collect(),
            trigger: text,
            author: author.filter(|_| role == "assistant"),
            last_assistant: before
                .iter()
                .rev()
                .find(assistant)
                .and_then(|message| said(message).1),
        }
    }
}

/// 一条消息的角色、作者与正文。正文是字符串，或窗口写法里的 `content.text`。
fn said(message: &RawValue) -> (String, Option<String>, String) {
    let value: serde_json::Value = serde_json::from_str(message.get()).unwrap_or_default();
    let text = |value: &serde_json::Value| value.as_str().map(str::to_owned);
    let content = text(&value["content"]).or_else(|| text(&value["content"]["text"]));
    (
        text(&value["role"]).unwrap_or_default(),
        text(&value["agentId"]),
        content.unwrap_or_default(),
    )
}

/// 这条消息在历史里，且是这位成员的回复。
fn spoken_by(messages: &Messages, id: &str, agent: &str) -> bool {
    position(messages, id).is_some_and(|at| {
        let (role, author, _) = said(&messages[at]);
        role == "assistant" && author.as_deref() == Some(agent)
    })
}

/// 要替换的消息不在历史里，而这项意图也还没入场（它的消息不在历史里）。
fn target_gone(messages: &Messages, remove_from: Option<&str>, message: Option<&str>) -> bool {
    let admitted = message.is_some_and(|id| position(messages, id).is_some());
    remove_from.is_some_and(|target| position(messages, target).is_none()) && !admitted
}

/// 已入场但请求没有发出的意图：不再写入历史，只重新请求。
fn again(entry: Entry) -> Entry {
    // 要替换的消息还在历史里（请求发出时才移除），重来时仍要替换。
    Entry {
        message: None,
        trigger: Trigger::Reply,
        ..entry
    }
}

/// 移除这些消息连同夹在它们之间的内容，返回实际移除的标识。已经不在的不算错。
fn remove_block(messages: &mut Messages, ids: &[String]) -> Vec<String> {
    let places: Vec<usize> = ids.iter().filter_map(|id| position(messages, id)).collect();
    let (Some(&first), Some(&last)) = (places.iter().min(), places.iter().max()) else {
        return vec![];
    };
    messages
        .drain(first..=last)
        .filter_map(|message| message_id(&message))
        .collect()
}

/// 同一标识就地替换；否则放在事务开始时的最后一条之后。返回消息在历史里的 0 基下标。
fn place(messages: &mut Messages, id: &str, after: Option<&str>, message: Box<RawValue>) -> usize {
    if let Some(at) = position(messages, id) {
        messages[at] = message;
        return at;
    }
    let at = after
        .and_then(|after| position(messages, after))
        .map_or(messages.len(), |at| at + 1);
    messages.insert(at, message);
    at
}

/// 整体替换，语义没变的消息沿用原来的字节。返回是否有改动。
fn replace_all(messages: &mut Messages, all: &Messages) -> bool {
    let old = std::mem::take(messages);
    let places: HashMap<String, usize> = old
        .iter()
        .enumerate()
        .filter_map(|(at, message)| Some((message_id(message)?, at)))
        .collect();
    let mut changed = all.len() != old.len();
    for (at, message) in all.iter().enumerate() {
        let kept = message_id(message)
            .and_then(|id| places.get(&id).copied())
            .filter(|&was| same(&old[was], message));
        changed |= kept != Some(at);
        messages.push(kept.map_or_else(|| message.clone(), |was| old[was].clone()));
    }
    changed
}

/// 写法不同但内容相同。
fn same(a: &RawValue, b: &RawValue) -> bool {
    // 与 JS 比较 `JSON.stringify` 的结果一致：数字按值，键按顺序。
    let value = |raw: &RawValue| js::parse(&js::u(raw.get())).ok();
    a.get() == b.get() || value(a).is_some_and(|a| Some(a) == value(b))
}

/// 去重保序的发言者标识列表。
fn dedup_speakers(speakers: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    speakers
        .iter()
        .filter(|id| seen.insert((*id).clone()))
        .cloned()
        .collect()
}

/// 读取 `agents_dir/<id>/config.json` 并确认其为无错误标记的 JSON 对象。
fn read_agent_obj(agents_dir: &std::path::Path, id: &str) -> Option<serde_json::Value> {
    if !super::history::valid_segment(id) {
        return None;
    }
    let text = std::fs::read_to_string(agents_dir.join(id).join("config.json")).ok()?;
    let value: serde_json::Value =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let has_error = value.get("error").is_some_and(|error| match error {
        serde_json::Value::Null => false,
        serde_json::Value::Bool(flag) => *flag,
        serde_json::Value::Number(num) => num.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        serde_json::Value::String(text) => !text.is_empty(),
        _ => true,
    });
    (value.is_object() && !has_error).then_some(value)
}

/// 请求体是否流式。`stream: false` 时上游返回一份完整的 JSON。
fn check_body(body: &RawValue, id: &str) -> ServiceResult<bool> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Body {
        #[serde(default)]
        stream: bool,
        request_id: String,
    }
    match serde_json::from_str::<Body>(body.get()) {
        Ok(body) if body.request_id == id => Ok(body.stream),
        _ => Err(ServiceError::InvalidRequest(
            "请求体的 requestId 须与回复标识一致".into(),
        )),
    }
}
