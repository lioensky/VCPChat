//! 话题的唯一所有者：排队、请求、收流、保存、接续都由同一个任务串行推进。
//!
//! 每个话题至多一个任务，空闲即退出。所有持久状态在 [`Record`] 里，视图由它派生。

use std::{
    collections::{HashMap, HashSet},
    panic::AssertUnwindSafe,
    sync::Arc,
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

pub use assembly::MaterialsAnswer;

use super::{
    context::wire::{Pending, Wire},
    history::{keep_timestamp, message_id, message_role, next_timestamp, position, with_timestamp, History, Messages},
    reply::{js, Outcome, Reply},
    store::{topic_key, Entry, Receipt, Record, ReplyRecord, Store, Trigger},
    upstream::{Incoming, Transport, Upstream},
    view::{Phase, Views},
};
use crate::{
    domain::TopicKey,
    error::{ServiceError, ServiceResult},
    storage::now_ms,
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
/// 主进程组装请求的时限；需要先压缩时放宽。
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
const CLOSED: &str = "程序已退出";
const RESTARTED: &str = "程序曾退出，排队已保留";

/// 向话题提交一项意图：写入消息、请求回复，或两者。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submit {
    pub topic: TopicKey,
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
    pub request: Option<PreparedRequest>,
    /// 单聊话题对 `kind: "compact"` 的答复：上下文已压缩。
    pub compacted: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparedRequest {
    pub transport: Transport,
    pub body: Box<RawValue>,
    pub name: Option<String>,
    /// 回复之前的历史估算 token 数，随用量一起保存。
    pub prefix_estimate: Option<u64>,
    pub budget: Option<Budget>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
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
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    #[serde(default, deserialize_with = "given")]
    pub after: Option<Option<String>>,
    pub messages: Messages,
}

/// 区分“没给”与“给了 null”。
fn given<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

type Answer<T> = oneshot::Sender<ServiceResult<T>>;

enum Command {
    Submit(Submit, Answer<Submitted>),
    Stop(Option<Duration>, Answer<()>),
    Discard(Answer<()>),
    Hold(Answer<String>),
    Release(String, Answer<()>),
    Import(Import, Answer<()>),
    Edit(Edit, Answer<String>),
    Waiting(Answer<Vec<Box<RawValue>>>),
    #[cfg(test)]
    Crash,
    Withdraw(String, Answer<()>),
    Resume(Answer<()>),
    Preparing(String, Answer<()>),
    ConfirmReturned(Vec<String>, Answer<()>),
    Prepared(Prepared, Answer<()>),
    Materials(MaterialsAnswer, Answer<()>),
}

struct Shared {
    views: Views,
    history: History,
    store: Store,
    upstream: Upstream,
    wire: Wire,
    owners: Mutex<HashMap<String, mpsc::UnboundedSender<Command>>>,
    /// 各话题已连续自动回复的轮数；所有者空闲退出后仍要记得。
    rounds: Mutex<HashMap<String, u32>>,
    /// 所有者接连两次意外终止的话题：下次有命令时再从记录接管。
    crashed: Mutex<HashSet<String>>,
    tasks: TaskTracker,
    closing: CancellationToken,
}

#[derive(Clone)]
pub struct Topics(Arc<Shared>);

impl Topics {
    pub fn new(history: History, store: Store, wire: Wire, closing: CancellationToken) -> anyhow::Result<Self> {
        Ok(Self(Arc::new(Shared {
            views: Views::default(),
            history,
            store,
            upstream: Upstream::new()?,
            wire,
            owners: Mutex::default(),
            rounds: Mutex::default(),
            crashed: Mutex::default(),
            tasks: TaskTracker::new(),
            closing,
        })))
    }

    pub fn views(&self) -> &Views {
        &self.0.views
    }

    /// 接管上次留下的话题：补存中断的回复，保留排队并等用户继续。
    pub fn recover(&self) {
        for record in self.0.store.load_all() {
            if record.is_empty() {
                // 只剩回执：有命令来时再读。
                continue;
            }
            let key = topic_key(&record.topic);
            let (send, receive) = mpsc::unbounded_channel();
            self.0.owners.lock().insert(key.clone(), send);
            launch(&self.0, Owner::recovered(self.0.clone(), key, record, receive), false);
        }
    }

    async fn ask<T>(&self, topic: &TopicKey, command: impl FnOnce(Answer<T>) -> Command) -> ServiceResult<T> {
        History::check(topic)?;
        let (send, receive) = oneshot::channel();
        {
            let mut owners = self.0.owners.lock();
            if self.0.closing.is_cancelled() {
                return Err(ServiceError::Busy);
            }
            let key = topic_key(topic);
            let owner = owners.entry(key.clone()).or_insert_with(|| {
                let (send, receive) = mpsc::unbounded_channel();
                // 空闲的话题没有所有者，记录文件里至多留着回执。
                let record = self.0.store.load(topic).unwrap_or_else(|| Record::new(topic.clone()));
                let crashed = self.0.crashed.lock().remove(&key);
                if crashed || !record.is_empty() {
                    launch(&self.0, Owner::recovered(self.0.clone(), key, record, receive), crashed);
                } else {
                    launch(&self.0, Owner::new(self.0.clone(), key, record, receive), false);
                }
                send
            });
            owner.send(command(send)).map_err(|_| ServiceError::Busy)?;
        }
        receive.await.map_err(|_| ServiceError::Busy)?
    }

    /// 意图落盘后返回；之后与任何窗口无关。
    pub async fn submit(&self, submit: Submit) -> ServiceResult<Submitted> {
        if let Some(message) = &submit.message {
            if message_id(message).is_none_or(|id| id.is_empty()) || message_role(message).is_none() {
                return Err(ServiceError::InvalidRequest("消息缺少标识或角色".into()));
            }
        } else if submit.trigger == Trigger::None {
            return Err(ServiceError::InvalidRequest("没有要写入的消息，也没有请求回复".into()));
        }
        if let Some(options) = &submit.options {
            if !options.get().trim_start().starts_with('{') || options.get().len() > MAX_OPTIONS_BYTES {
                return Err(ServiceError::InvalidRequest("options 须为 JSON 对象，且不超过 64 KiB".into()));
            }
        }
        if let Some(receipt) = &submit.receipt {
            let fits = |text: &str| !text.is_empty() && text.chars().count() <= MAX_RECEIPT_CHARS;
            if !fits(&receipt.key) || !fits(&receipt.fingerprint) {
                return Err(ServiceError::InvalidRequest("回执的 key 与 fingerprint 须为 1 到 256 个字符".into()));
            }
        }
        let topic = submit.topic.clone();
        if !self.0.history.exists(&topic).await? {
            return Err(ServiceError::NotFound(TOPIC_GONE.into()));
        }
        self.ask(&topic, |answer| Command::Submit(submit, answer)).await
    }

    /// 占住一个空闲的话题，返回凭据。期间到达的提交等着，放开或到时限后照常处理。
    pub async fn hold(&self, topic: &TopicKey) -> ServiceResult<String> {
        self.ask(topic, Command::Hold).await
    }

    /// 凭据不符或已过期的不算错：那次占用早已结束。
    pub async fn release(&self, topic: &TopicKey, lease: String) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Release(lease, answer)).await
    }

    /// 接收旧版本留下的排队与待退回的消息。按消息标识，已经有的不再接收。
    pub async fn import(&self, import: Import) -> ServiceResult<()> {
        let valid = |item: &Imported| message_id(&item.message).is_some_and(|id| !id.is_empty()) && message_role(&item.message).is_some();
        if !import.queue.iter().chain(&import.returned).all(valid) {
            return Err(ServiceError::InvalidRequest("消息缺少标识或角色".into()));
        }
        let topic = import.topic.clone();
        if !self.0.history.exists(&topic).await? {
            return Err(ServiceError::NotFound(TOPIC_GONE.into()));
        }
        self.ask(&topic, |answer| Command::Import(import, answer)).await
    }

    /// `retract_within`：回复由用户消息触发、且该消息入场不超过这么久时，连同那条消息一起撤回到输入框。
    pub async fn stop(&self, topic: &TopicKey, retract_within: Option<Duration>) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Stop(retract_within, answer)).await
    }

    /// 话题即将被删除：停下回复且不保存，排队、待退回的消息与记录一并丢弃。可以重复调用。
    pub async fn discard(&self, topic: &TopicKey) -> ServiceResult<()> {
        self.ask(topic, Command::Discard).await
    }

    /// 改动历史，返回改动后的版本。
    pub async fn edit(&self, edit: Edit) -> ServiceResult<String> {
        let object = |message: &Box<RawValue>| message.get().trim_start().starts_with('{');
        let identified = |message: &Box<RawValue>| message_id(message).is_some_and(|id| !id.is_empty());
        let mut placed = edit.upsert.iter().chain(edit.insert.iter().flat_map(|run| &run.messages));
        if !edit.replace.iter().flatten().all(object) || !placed.all(identified) {
            return Err(ServiceError::InvalidRequest("消息不是对象或缺少标识".into()));
        }
        let topic = edit.topic.clone();
        self.ask(&topic, |answer| Command::Edit(edit, answer)).await
    }

    /// 还没进历史的消息（排队中、待退回）的全文；不给话题时是全部话题的。
    pub async fn waiting(&self, topic: Option<&TopicKey>) -> ServiceResult<Vec<Box<RawValue>>> {
        let only = topic.map(|topic| History::check(topic).map(|()| topic_key(topic))).transpose()?;
        // 有这类消息的话题必有所有者在。
        let owners: Vec<_> = {
            let owners = self.0.owners.lock();
            owners.iter().filter(|(key, _)| only.as_ref().is_none_or(|only| only == *key)).map(|(_, owner)| owner.clone()).collect()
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

    #[cfg(test)]
    pub fn crash(&self, topic: &TopicKey) {
        let _ = self.0.owners.lock()[&topic_key(topic)].send(Command::Crash);
    }

    pub async fn withdraw(&self, topic: &TopicKey, id: String) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Withdraw(id, answer)).await
    }

    pub async fn resume(&self, topic: &TopicKey) -> ServiceResult<()> {
        self.ask(topic, Command::Resume).await
    }

    /// 主进程说明这次组装要先压缩上下文，需要更长的时限。
    pub async fn preparing(&self, topic: &TopicKey, id: String) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::Preparing(id, answer)).await
    }

    pub async fn confirm_returned(&self, topic: &TopicKey, ids: Vec<String>) -> ServiceResult<()> {
        self.ask(topic, |answer| Command::ConfirmReturned(ids, answer)).await
    }

    pub async fn prepared(&self, prepared: Prepared) -> ServiceResult<()> {
        let topic = prepared.topic.clone();
        self.ask(&topic, |answer| Command::Prepared(prepared, answer)).await
    }

    pub fn wire(&self) -> &Wire {
        &self.0.wire
    }

    /// 主进程对 `materials` 帧的答复。
    pub async fn materials(&self, answer: MaterialsAnswer) -> ServiceResult<()> {
        let topic = answer.topic.clone();
        self.ask(&topic, |reply| Command::Materials(answer, reply)).await
    }

    /// 等待所有话题收尾。调用前应已触发 `closing`。
    pub async fn finish(&self) {
        self.0.tasks.close();
        self.0.tasks.wait().await;
    }
}

/// 运行一个所有者。它意外终止时从落盘的记录接管，话题不会从此一直拒绝命令。
fn launch(shared: &Arc<Shared>, owner: Owner, respawned: bool) {
    let (shared, key, topic) = (shared.clone(), owner.key.clone(), owner.record.topic.clone());
    shared.clone().tasks.spawn(async move {
        if AssertUnwindSafe(owner.run()).catch_unwind().await.is_ok() {
            return;
        }
        tracing::error!(topic = %key, "topic owner panicked");
        let mut owners = shared.owners.lock();
        owners.remove(&key);
        // 接管后又终止的不再立刻重来，免得原地打转；等下一条命令。
        if respawned || shared.closing.is_cancelled() {
            shared.crashed.lock().insert(key);
            return;
        }
        let record = shared.store.load(&topic).unwrap_or_else(|| Record::new(topic));
        let (send, receive) = mpsc::unbounded_channel();
        owners.insert(key.clone(), send);
        let owner = Owner::recovered(shared.clone(), key, record, receive);
        drop(owners);
        launch(&shared, owner, true);
    });
}

/// 收流中的请求。
struct Live {
    transport: Transport,
    name: Option<String>,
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
    heard: Instant,
    checkpoint: Option<Instant>,
}

impl Live {
    fn patience(&self) -> Duration {
        if self.reply.awaiting_tool() { TOOL_IDLE } else { IDLE }
    }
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
    /// 上次运行留下的排队：消息可能已经入场，仍要回复。
    redo: HashSet<String>,
    /// 记录与磁盘不一致，等待重试。
    dirty: bool,
    retry: Option<(Instant, Duration)>,
    /// 话题被占住（归档、搬移）：凭据与到期时间。
    held: Option<(String, Instant)>,
    /// 占住期间到达的提交，放开后依次处理。
    parked: Vec<(Submit, Answer<Submitted>)>,
}

enum Wake {
    Command(Option<Command>),
    Incoming(Option<Incoming>),
    Timer,
    Closing,
}

impl Owner {
    fn new(shared: Arc<Shared>, key: String, record: Record, commands: mpsc::UnboundedReceiver<Command>) -> Self {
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
            redo: HashSet::new(),
            dirty: false,
            retry: None,
            held: None,
            parked: vec![],
        }
    }

    fn recovered(shared: Arc<Shared>, key: String, record: Record, commands: mpsc::UnboundedReceiver<Command>) -> Self {
        let mut owner = Self::new(shared, key, record, commands);
        match owner.record.reply.take() {
            Some(reply) if reply.sent => {
                owner.started_at = now_ms();
                owner.shared.views.open(&reply.id, &owner.record.topic);
                owner.record.reply = Some(reply);
                if owner.record.reply.as_ref().is_some_and(|reply| reply.message.is_none()) {
                    let message = owner.compose(&Reply::default(), Outcome::Failed(CLOSED), Phase::Failed, None, None);
                    owner.record.reply.as_mut().expect("reply was just set").message = Some(message);
                }
                owner.unsaved = Some(Unsaved { phase: Phase::Failed, error: Some(CLOSED.into()), recovered: true, facts: String::new() });
                owner.shared.views.set_phase(&owner.reply_id(), Phase::Unsaved, None);
                owner.retry = Some((Instant::now(), RETRY_FIRST));
            }
            Some(reply) => {
                // 所有者意外终止后接管时，视图里还留着这条没发出的回复。
                owner.shared.views.close_prepare(&reply.id);
                owner.shared.views.set_phase(&reply.id, Phase::Failed, Some(RESTARTED.into()));
                owner.record.queue.insert(0, again(reply.entry));
            }
            None => {}
        }
        owner.redo = owner.record.queue.iter().map(|entry| entry.id.clone()).collect();
        if !owner.record.queue.is_empty() {
            owner.paused = Some(RESTARTED.into());
        }
        owner
    }

    fn reply_id(&self) -> String {
        self.record.reply.as_ref().map(|reply| reply.id.clone()).unwrap_or_default()
    }

    async fn run(mut self) {
        let mut changed = true;
        loop {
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
                    return;
                }
            }
            let wake = self.next().await;
            // 收流不改变排队，不必每片都重算。
            changed = !matches!(wake, Wake::Incoming(_));
            match wake {
                Wake::Command(Some(command)) => self.command(command).await,
                Wake::Command(None) => return,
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
        let receiving = self.live.is_some();
        let live = self.live.as_mut();
        tokio::select! {
            biased;
            () = self.shared.closing.cancelled() => Wake::Closing,
            command = self.commands.recv() => Wake::Command(command),
            incoming = async { live.expect("guarded").incoming.recv().await }, if receiving => Wake::Incoming(incoming),
            () = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => Wake::Timer,
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let retry = self.retry.map(|(at, _)| at);
        let live = self.live.as_ref().and_then(|live| {
            let relay = live.relay.as_ref().map(|relay| relay.until);
            [relay, Some(live.heard + live.patience()), live.checkpoint].into_iter().flatten().min()
        });
        let held = self.held.as_ref().map(|(_, until)| *until);
        [retry, live, self.prepare_until, held].into_iter().flatten().min()
    }

    // ---- 持久与视图 ----

    async fn persist(&mut self) -> ServiceResult<()> {
        let (store, record) = (self.shared.store.clone(), self.record.clone());
        let saved = tokio::task::spawn_blocking(move || store.save(&record)).await;
        let result = saved.map_err(ServiceError::internal).and_then(|saved| saved.map_err(ServiceError::internal));
        self.dirty = result.is_err();
        if let Err(error) = &result {
            tracing::warn!(%error, "topic record not written, will retry");
            self.schedule_retry();
        }
        result
    }

    fn schedule_retry(&mut self) {
        let wait = self.retry.map_or(RETRY_FIRST, |(_, wait)| (wait * 2).min(RETRY_MAX));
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
            preview: Option<&'a str>,
            continuation: bool,
        }
        // 排队只给开头；退回的要放回输入框，给全文。
        fn items(entries: &[Entry], whole: bool) -> Vec<Item<'_>> {
            entries
                .iter()
                .map(|entry| Item {
                    id: &entry.id,
                    message: entry.message.as_deref().filter(|_| whole),
                    message_id: entry.message.as_deref().and_then(message_id),
                    preview: entry.preview.as_deref(),
                    continuation: entry.continuation,
                })
                .collect()
        }
        #[derive(Serialize)]
        struct State<'a> {
            queue: Vec<Item<'a>>,
            returned: Vec<Item<'a>>,
            paused: Option<&'a str>,
        }
        // 马上就会入场的不算排队，免得界面闪一下“等待中”。
        let waiting = self.record.reply.is_some() || self.paused.is_some() || self.dirty;
        let state = State {
            queue: if waiting { items(&self.record.queue, false) } else { vec![] },
            returned: items(&self.record.returned, true),
            paused: self.paused.as_deref(),
        };
        self.shared.views.set_queue(&self.record.topic, serde_json::to_string(&state).unwrap_or_default());
    }

    // ---- 命令 ----

    /// 先更新视图再答复：调用方收到答复时，已能看到自己那一步的结果。
    async fn command(&mut self, command: Command) {
        match command {
            // 话题被占住：先等着，不拒绝也不丢。
            Command::Submit(submit, answer) if self.held.is_some() => self.parked.push((submit, answer)),
            Command::Submit(submit, answer) => {
                let result = self.submit(submit).await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Hold(answer) => {
                let free = self.idle();
                let _ = answer.send(if free {
                    let lease = Uuid::new_v4().to_string();
                    self.held = Some((lease.clone(), Instant::now() + HOLD_FOR));
                    Ok(lease)
                } else {
                    Err(ServiceError::Conflict("话题正在回复、有待处理的消息，或已被占住".into()))
                });
            }
            Command::Release(lease, answer) => {
                if self.held.as_ref().is_some_and(|(held, _)| *held == lease) {
                    self.release().await;
                }
                let _ = answer.send(Ok(()));
            }
            Command::Import(import, answer) => {
                let result = self.import(import).await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Stop(retract_within, answer) => {
                let result = self.stop(retract_within).await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Discard(answer) => {
                let result = self.discard().await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Edit(edit, answer) => {
                let result = self.edit(edit).await;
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
                        self.record.queue.remove(at);
                        self.settle_pause();
                        self.persist().await
                    }
                    None => Err(ServiceError::NotFound("这条消息已不在排队中".into())),
                };
                self.negotiate();
                self.project();
                let _ = answer.send(result);
            }
            Command::Preparing(id, answer) => {
                if self.prepare_until.is_some() && self.reply_id() == id {
                    self.prepare_until = Some(Instant::now() + COMPRESS_WAIT);
                }
                let _ = answer.send(Ok(()));
            }
            Command::Resume(answer) => {
                self.paused = None;
                self.rounds = 0;
                self.project();
                let _ = answer.send(Ok(()));
            }
            Command::ConfirmReturned(ids, answer) => {
                self.record.returned.retain(|entry| !ids.contains(&entry.id));
                let result = self.persist().await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Prepared(prepared, answer) => {
                let result = self.prepared(prepared).await;
                self.project();
                let _ = answer.send(result);
            }
            Command::Materials(materials, answer) => {
                let result = self.materials(materials).await;
                self.project();
                let _ = answer.send(result);
            }
        }
    }

    /// 放开占用：期间等着的提交依次处理。话题若在这期间被删除或归档，它们不被接受，原文留在调用方。
    async fn release(&mut self) {
        self.held = None;
        let parked = std::mem::take(&mut self.parked);
        if parked.is_empty() {
            return;
        }
        let exists = self.shared.history.exists(&self.record.topic).await;
        for (submit, answer) in parked {
            let result = match &exists {
                Ok(true) => self.submit(submit).await,
                _ => Err(ServiceError::NotFound(TOPIC_GONE.into())),
            };
            self.project();
            let _ = answer.send(result);
        }
    }

    /// 带回执的提交：同一个键只接受一次，再来时给出当时的答复。
    async fn submit(&mut self, mut submit: Submit) -> ServiceResult<Submitted> {
        let Some(ReceiptKey { key, fingerprint }) = submit.receipt.take() else { return self.accept(submit).await };
        if let Some(known) = self.record.receipts.iter().find(|receipt| receipt.key == key) {
            if known.fingerprint != fingerprint {
                return Err(ServiceError::Conflict("同一个回执键对应的内容与上次不同".into()));
            }
            return Ok(Submitted { id: known.id.clone(), message_id: known.message_id.clone(), replayed: true, queued: known.queued });
        }
        let done = self.accept(submit).await?;
        let now = now_ms();
        let receipts = &mut self.record.receipts;
        receipts.push(Receipt { key, fingerprint, id: done.id.clone(), message_id: done.message_id.clone(), queued: done.queued, at: now });
        receipts.retain(|receipt| now - receipt.at < RECEIPT_DAYS * 24 * 3600 * 1000);
        let extra = receipts.len().saturating_sub(MAX_RECEIPTS);
        receipts.drain(..extra);
        // 意图已经接受；回执一时记不下也不反悔，重发时仍按消息标识认出来。
        let _ = self.persist().await;
        Ok(done)
    }

    async fn import(&mut self, import: Import) -> ServiceResult<()> {
        let ids: Vec<String> = import.queue.iter().chain(&import.returned).filter_map(|item| message_id(&item.message)).collect();
        let present = move |messages: &mut Messages| Ok(ids.iter().filter(|id| position(messages, id).is_some()).cloned().collect::<HashSet<_>>());
        let mut known = self.shared.history.mutate(&self.record.topic, present).await?;
        let waiting = self.record.queue.iter().chain(&self.record.returned).filter_map(|entry| message_id(entry.message.as_deref()?));
        known.extend(waiting.chain(self.record.reply.as_ref().and_then(|reply| reply.entry.answers.clone())));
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
                    trigger: if user && !back { Trigger::Reply } else { item.trigger },
                    prompt: item.prompt,
                    continuation: false,
                    compress: false,
                    answers: None,
                    takeover: false,
                    options: None,
                };
                let list = if back { &mut self.record.returned } else { &mut self.record.queue };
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

    async fn accept(&mut self, submit: Submit) -> ServiceResult<Submitted> {
        let busy = self.record.reply.is_some() || !self.record.queue.is_empty();
        if submit.immediate && busy {
            return Err(ServiceError::Conflict("话题正在回复或有待处理的消息".into()));
        }
        let message = submit.message.as_deref();
        let id = message.and_then(message_id);
        let again = |entry: Option<&str>| Submitted { id: entry.map(str::to_owned), message_id: id.clone(), replayed: true, queued: busy };
        // 同一条消息重复提交不会入队两次。
        if let Some(entry) = self
            .record
            .queue
            .iter()
            .find(|entry| id.is_some() && entry.message.as_deref().and_then(message_id) == id)
        {
            return Ok(again(Some(&entry.id)));
        }
        // 正在回复的就是这条消息：重发的提交不再排一次。
        if let Some(reply) = self.record.reply.as_ref().filter(|reply| id.is_some() && reply.entry.answers == id) {
            return Ok(again(Some(&reply.entry.id)));
        }
        // 已经在历史里：上一次提交其实成功了（调用方等超时后重发），不再排队，也不再回复。
        if let (Some(id), None) = (id.clone(), &submit.remove_from) {
            let present = move |messages: &mut Messages| Ok(position(messages, &id).is_some());
            // 历史一时读不了就照常排队，入场时再分辨。
            if self.shared.history.mutate(&self.record.topic, present).await.unwrap_or(false) {
                return Ok(again(None));
            }
        }
        // 空闲时当场核对要替换的消息；忙时它可能正是还没存好的回复，留到入场时核对。
        if let (false, Some(target)) = (busy, submit.remove_from.clone()) {
            let own = id.clone();
            let lost = move |messages: &mut Messages| Ok(target_gone(messages, Some(&target), own.as_deref()));
            if self.shared.history.mutate(&self.record.topic, lost).await? {
                return Err(ServiceError::Conflict(TARGET_GONE.into()));
            }
        }
        let user = message.and_then(message_role).as_deref() == Some("user");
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
        };
        let entry_id = entry.id.clone();
        self.record.queue.push(entry);
        if let Err(error) = self.persist().await {
            // 没能落盘就不算接受，由调用方保留原文。
            self.record.queue.retain(|entry| entry.id != entry_id);
            return Err(error);
        }
        self.negotiate();
        Ok(Submitted { id: Some(entry_id), message_id: id, replayed: false, queued: busy })
    }

    /// 停止当前回复；没入场的用户消息退回输入框，别处来的消息照常入场但不再触发回复。
    async fn stop(&mut self, retract_within: Option<Duration>) -> ServiceResult<()> {
        let in_flight = self.unsaved.is_none() && self.record.reply.is_some();
        // 按核心自己的时钟算：窗口的计时会随重新订阅而重来。
        let retract = retract_within.is_some_and(|within| self.asked_at.is_some_and(|at| at.elapsed() <= within));
        let admitted = self.admitted_before().await;
        // 只撤回由用户消息直接触发的回复：重新回复、续写与来信没有可以放回输入框的提问。
        let question = self.record.reply.as_ref().filter(|_| retract && in_flight).and_then(|reply| {
            let user = reply.entry.message.as_deref().and_then(message_role).as_deref() == Some("user");
            user.then(|| reply.entry.clone())
        });
        // 被撤回的提问比排队的消息发得早，放回时也在前面。
        self.record.returned.extend(question.clone());
        let mut kept = vec![];
        for mut entry in std::mem::take(&mut self.record.queue) {
            match entry.message.as_deref().and_then(message_role) {
                // 上次运行已经写进历史的：留在历史里，不再退回一份。
                Some(_) if entry.message.as_deref().and_then(message_id).is_some_and(|id| admitted.contains(&id)) => {}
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
        if !in_flight {
            let _ = self.persist().await;
            return Ok(());
        }
        if let Some(live) = &self.live {
            let request = serde_json::json!({ "requestId": self.reply_id() });
            self.shared.upstream.notify(&self.shared.tasks, &live.transport, request);
        }
        // 还没发出的接续与重新回复什么都没收到：历史保持原样，不添一条空的“已中止”。
        let reply = self.record.reply.as_ref();
        if reply.is_some_and(|reply| !reply.sent && reply.entry.message.is_none() && (reply.entry.continuation || reply.entry.remove_from.is_some())) {
            self.drop_reply(Phase::Cancelled);
            let _ = self.persist().await;
            return Ok(());
        }
        match question {
            Some(question) => self.retract(question).await,
            None => {
                self.settle(Phase::Cancelled, None).await;
                Ok(())
            }
        }
    }

    /// 上次运行留下的排队里，消息已经在历史里的那些（入场写了历史，记录没来得及更新）。
    async fn admitted_before(&self) -> HashSet<String> {
        let left = |entry: &&Entry| self.redo.contains(&entry.id);
        let ids: Vec<String> = self.record.queue.iter().filter(left).filter_map(|entry| message_id(entry.message.as_deref()?)).collect();
        if ids.is_empty() {
            return HashSet::new();
        }
        let present = move |messages: &mut Messages| Ok(ids.iter().filter(|id| position(messages, id).is_some()).cloned().collect());
        self.shared.history.mutate(&self.record.topic, present).await.unwrap_or_default()
    }

    /// 回复就此作废，不写入历史。
    fn drop_reply(&mut self, phase: Phase) {
        let id = self.reply_id();
        self.prepare_until = None;
        self.assembly = None;
        self.shared.views.close_prepare(&id);
        self.live = None;
        self.unsaved = None;
        self.record.reply = None;
        self.shared.views.set_phase(&id, phase, None);
    }

    /// 话题即将被删除：什么都不保存、不退回，所有者随后空闲退出。
    async fn discard(&mut self) -> ServiceResult<()> {
        if let Some(live) = &self.live {
            let request = serde_json::json!({ "requestId": self.reply_id() });
            self.shared.upstream.notify(&self.shared.tasks, &live.transport, request);
        }
        if self.record.reply.is_some() {
            self.drop_reply(Phase::Cancelled);
        }
        self.record.queue.clear();
        self.record.returned.clear();
        self.record.receipts.clear();
        self.redo.clear();
        (self.paused, self.rounds, self.retry) = (None, 0, None);
        // 记录没删掉时留下来重试，否则重启后它会回来。
        self.persist().await
    }

    /// 撤回：回复不保存，提问从历史里删除并退回输入框。
    async fn retract(&mut self, question: Entry) -> ServiceResult<()> {
        let id = self.reply_id();
        self.prepare_until = None;
        self.assembly = None;
        self.shared.views.close_prepare(&id);
        self.live = None;
        self.record.reply = None;
        // 先记下退回、再删历史：中途退出只会多出一份，不会丢。
        let _ = self.persist().await;
        let asked = question.message.as_deref().and_then(message_id).unwrap_or_default();
        let target = asked.clone();
        let removed = self
            .shared
            .history
            .mutate(&self.record.topic, move |messages| {
                let at = position(messages, &target);
                Ok(at.map(|at| messages.remove(at)).is_some())
            })
            .await;
        let result = match removed {
            Ok(true) => {
                self.shared.views.removed(&self.record.topic, &[asked]);
                Ok(())
            }
            Ok(false) | Err(ServiceError::NotFound(_)) => Ok(()),
            Err(error) => {
                // 删不掉：提问留在历史里，就不再退回，免得出现两份。
                self.record.returned.retain(|entry| entry.id != question.id);
                let _ = self.persist().await;
                Err(error)
            }
        };
        self.shared.views.set_phase(&id, Phase::Retracted, None);
        result
    }

    // ---- 其他写入口 ----

    /// 与排队、回复在同一处串行。整体替换不能与已发出的回复并行；按标识的改动随时可做，
    /// 但不能动进行中的回复和它回应的那条消息。
    async fn edit(&mut self, edit: Edit) -> ServiceResult<String> {
        let Edit { topic: _, expect, replace, upsert, after, insert, remove } = edit;
        let mut runs = vec![(after, upsert)];
        runs.extend(insert.into_iter().map(|run| (run.after, run.messages)));
        if let Some(reply) = &self.record.reply {
            if replace.is_some() && reply.sent {
                return Err(ServiceError::Conflict("话题正在回复，请先停止".into()));
            }
            let own = |id: &String| *id == reply.id;
            let held = |id: &String| own(id) || reply.entry.answers.as_ref() == Some(id);
            if remove.iter().any(held) || runs.iter().flat_map(|(_, list)| list).filter_map(|message| message_id(message)).any(|id| own(&id)) {
                return Err(ServiceError::Conflict("这条消息正在回复中，请先停止".into()));
            }
        }
        // 还没进历史的消息就地更新。
        let mut updated = false;
        let waiting = self.record.queue.iter_mut().chain(&mut self.record.returned);
        for entry in waiting {
            let id = entry.message.as_deref().and_then(message_id);
            for (_, upsert) in &mut runs {
                if let Some(at) = upsert.iter().position(|message| id.is_some() && message_id(message) == id) {
                    let message = upsert.remove(at);
                    entry.preview = preview(&message);
                    entry.message = Some(message);
                    updated = true;
                }
            }
        }
        if updated {
            self.persist().await?;
        }
        let topic = &self.record.topic;
        if replace.is_none() && runs.iter().all(|(_, list)| list.is_empty()) && remove.is_empty() {
            return self.shared.history.revision(topic).await;
        }
        let change = move |messages: &mut Messages| {
            let mut changed = false;
            if let Some(all) = &replace {
                changed = replace_all(messages, all);
            }
            let gone: Vec<String> = remove.iter().filter(|id| position(messages, id).map(|at| messages.remove(at)).is_some()).cloned().collect();
            let (mut put, mut head) = (vec![], false);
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
                                put.push((message, None));
                            }
                        }
                        None => {
                            let at = match &anchor {
                                None => messages.len(),
                                Some(None) => 0,
                                Some(Some(anchor)) => position(messages, anchor).map_or(messages.len(), |at| at + 1),
                            };
                            let previous = at.checked_sub(1).and_then(|at| message_id(&messages[at]));
                            // 视图里的 `after: null` 是“放在末尾”，放到最前面的只能请窗口重读。
                            head |= at == 0 && !messages.is_empty();
                            messages.insert(at, message.clone());
                            put.push((message.clone(), previous));
                            anchor = Some(Some(id));
                        }
                    }
                }
            }
            Ok((changed | head, gone, if head { vec![] } else { put }))
        };
        let ((changed, gone, put), revision) = self.shared.history.mutate_if(topic, expect, change).await?;
        if changed {
            self.shared.views.replaced(topic);
        }
        if !gone.is_empty() {
            self.shared.views.removed(topic, &gone);
        }
        for (message, after) in put {
            self.shared.views.upserted(topic, &message, after.as_deref());
        }
        Ok(revision)
    }

    fn waiting(&self) -> Vec<Box<RawValue>> {
        let item = |entry: &Entry, state: &str| {
            // 消息原样给出，不重新序列化。
            let (message, quote) = (entry.message.as_deref()?, |text: &str| serde_json::to_string(text).unwrap_or_default());
            let topic = serde_json::to_string(&self.record.topic).ok()?;
            let json = format!("{{\"topic\":{topic},\"id\":{},\"state\":\"{state}\",\"message\":{}}}", quote(&entry.id), message.get());
            RawValue::from_string(json).ok()
        };
        let queued = self.record.queue.iter().filter_map(|entry| item(entry, "queued"));
        queued.chain(self.record.returned.iter().filter_map(|entry| item(entry, "returned"))).collect()
    }

    /// 暂停只对排队有意义。
    fn settle_pause(&mut self) {
        if self.record.queue.is_empty() {
            self.paused = None;
        }
    }

    // ---- 一轮回复 ----

    /// 空闲时推进排队：依次入场，直到一条需要回复的意图。
    async fn advance(&mut self) {
        while self.record.reply.is_none() && self.paused.is_none() && !self.dirty {
            let Some(entry) = self.record.queue.first().cloned() else { return };
            let (after, fresh, replaced, stamp) = match self.admit(&entry, self.redo.contains(&entry.id)).await {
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
            let user = entry.message.as_deref().and_then(message_role).as_deref() == Some("user");
            if user {
                self.rounds = 0;
            }
            self.record.queue.remove(0);
            // 后面还有来信时合在一轮里回应，直到用户消息为止。
            let more = !user
                && !entry.continuation
                && self.record.queue.first().is_some_and(|next| next.message.is_some() && next.remove_from.is_none());
            let automatic = !user && !entry.continuation && entry.message.is_some();
            // 消息早已在历史里、又不是上次运行留下的：是重复提交，已经回复过。
            let wanted = entry.trigger == Trigger::Reply && (fresh || self.redo.remove(&entry.id));
            let spent = automatic && self.rounds >= MAX_AUTO_ROUNDS;
            let reply = wanted && !more && !spent;
            if wanted && !more && spent && entry.takeover {
                // 被接手的任务不能就此丢下：留一项接续，等用户继续。
                self.record.queue.insert(0, Entry { message: None, continuation: true, takeover: false, preview: None, ..entry.clone() });
                self.paused = Some(ROUNDS_SPENT.into());
            }
            if wanted && more {
                let next = &mut self.record.queue[0];
                next.trigger = Trigger::Reply;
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
            if reply {
                self.rounds += u32::from(automatic);
                // 回复的时间不早于它的提问。
                self.started_at = stamp;
                self.asked_at = (user && fresh).then(Instant::now);
                self.record.reply = Some(ReplyRecord {
                    id: format!("reply_{}", Uuid::new_v4().simple()),
                    entry: Entry {
                        answers: entry.answers.clone().or_else(|| entry.message.as_deref().and_then(message_id)),
                        ..entry
                    },
                    after,
                    sent: false,
                    message: None,
                    replaced,
                });
            }
            // 没记下也照常进行：重启后重复入场会被消息标识挡住，尚未发出的请求只会暂停等待。
            let _ = self.persist().await;
            if self.record.reply.is_some() {
                if self.assembles() {
                    self.begin_assembly(automatic).await;
                } else {
                    self.ask_prepare(automatic);
                }
                return;
            }
        }
    }

    /// 把意图写进历史，返回此时历史的最后一条。可以安全重做：`redone` 的意图来自上次运行，
    /// 可能已经移除过，不再核对要替换的消息。
    ///
    /// 要替换的消息此时不动，只返回它们的标识：请求真正发出时才移除，发不出去就什么都没丢。
    /// 最后一项是回复可用的时间，不早于历史里最晚的一条。
    async fn admit(&self, entry: &Entry, redone: bool) -> ServiceResult<(Option<String>, bool, Vec<String>, i64)> {
        let topic = &self.record.topic;
        let (message, remove_from) = (entry.message.clone(), entry.remove_from.clone());
        let (after, replaced, stored, stamp) = self
            .shared
            .history
            .mutate(topic, move |messages| {
                let id = message.as_deref().and_then(message_id);
                if !redone && target_gone(messages, remove_from.as_deref(), id.as_deref()) {
                    // 照做就会把消息或回复接在不相干的位置上。
                    return Err(ServiceError::Conflict(TARGET_GONE.into()));
                }
                let from = remove_from.as_deref().and_then(|id| position(messages, id));
                let replaced: Vec<String> = from.map(|at| messages[at..].iter().filter_map(|message| message_id(message)).collect()).unwrap_or_default();
                let mut stored = None;
                if let Some(message) = &message {
                    if message_id(message).is_none_or(|id| position(messages, &id).is_none()) {
                        let message = with_timestamp(message, next_timestamp(messages)).map_err(ServiceError::internal)?;
                        messages.push(message.clone());
                        stored = Some(message);
                    }
                }
                Ok((messages.last().and_then(|message| message_id(message)), replaced, stored, next_timestamp(messages)))
            })
            .await?;
        let fresh = stored.is_some() || entry.message.is_none();
        if let Some(message) = stored {
            self.shared.views.upserted(topic, &message, None);
        }
        Ok((after, fresh, replaced, stamp))
    }

    /// 把要替换的消息从历史里移除，返回此后历史的最后一条与回复可用的时间。可以重做。
    async fn replace(&self, replaced: Vec<String>) -> ServiceResult<(Option<String>, i64)> {
        let topic = &self.record.topic;
        let change = move |messages: &mut Messages| {
            let gone = remove_block(messages, &replaced);
            Ok((gone, messages.last().and_then(|message| message_id(message)), next_timestamp(messages)))
        };
        let (gone, last, stamp) = self.shared.history.mutate(topic, change).await?;
        if !gone.is_empty() {
            self.shared.views.removed(topic, &gone);
        }
        Ok((last, stamp))
    }

    fn ask_prepare(&mut self, automatic: bool) {
        let reply = self.record.reply.as_ref().expect("a reply was just opened");
        self.shared.views.open(&reply.id, &self.record.topic);
        self.shared.views.set_replaces(&reply.id, &reply.replaced);
        let json = serde_json::json!({
            "topic": self.record.topic,
            "id": reply.id,
            "answers": reply.entry.answers,
            "automatic": automatic,
            "continuation": reply.entry.continuation,
            "compress": reply.entry.compress,
            "prompt": reply.entry.prompt,
            "options": reply.entry.options,
            // 这些消息还在历史里，请求发出时才移除：组装时当它们不存在。
            "replaces": reply.replaced,
        });
        self.shared.views.ask_prepare(&reply.id, json.to_string());
        let wait = if reply.entry.compress { COMPRESS_WAIT } else { PREPARE_WAIT };
        self.prepare_until = Some(Instant::now() + wait);
    }

    /// 请求没有发出：意图回到队首，用户继续时重来。
    fn requeue(&mut self, reason: String) {
        self.prepare_until = None;
        self.assembly = None;
        let Some(reply) = self.record.reply.take() else { return };
        self.shared.views.close_prepare(&reply.id);
        self.shared.views.set_phase(&reply.id, Phase::Failed, Some(reason.clone()));
        self.record.queue.insert(0, again(reply.entry));
        self.paused = Some(reason);
    }

    async fn prepared(&mut self, prepared: Prepared) -> ServiceResult<()> {
        if self.assembles() {
            return self.compacted(prepared).await;
        }
        let stale = || ServiceError::Conflict("这条回复不再需要请求".into());
        if self.live.is_some() || self.unsaved.is_some() || self.reply_id() != prepared.id || prepared.id.is_empty() {
            return Err(stale());
        }
        let checked = match (prepared.request, prepared.error) {
            (Some(request), None) => {
                let valid = request.transport.validate().and_then(|()| check_body(&request.body, &prepared.id));
                valid.map(|stream| (request, stream)).map_err(|error| error.to_string())
            }
            (_, error) => Err(error.unwrap_or_else(|| "请求组装失败".into())),
        };
        let (request, stream) = match checked {
            Ok(checked) => checked,
            Err(error) => {
                self.requeue(error);
                return self.persist().await;
            }
        };
        self.send(&prepared.id, request, stream).await
    }

    /// 请求确定要发：记下“已发出”、移除被替换的消息、连上后端。
    async fn send(&mut self, id: &str, request: PreparedRequest, stream: bool) -> ServiceResult<()> {
        self.prepare_until = None;
        self.shared.views.close_prepare(id);
        if let Some(reply) = &mut self.record.reply {
            reply.sent = true;
        }
        if let Err(error) = self.persist().await {
            // 记不下“已发出”就不发，否则重启后可能重复执行工具。
            self.requeue(error.to_string());
            return Err(error);
        }
        // 到这里请求确定要发：被替换的消息此刻才移除。回复排在此时的最后一条之后，
        // 组装期间写入的内容（如压缩存档）是它的上文。
        let replaced = self.record.reply.as_ref().map(|reply| reply.replaced.clone()).unwrap_or_default();
        match self.replace(replaced).await {
            Ok((after, stamp)) => {
                self.started_at = stamp;
                if let Some(reply) = &mut self.record.reply {
                    reply.after = after;
                    reply.replaced.clear();
                }
            }
            Err(error) => {
                self.requeue(error.to_string());
                return self.persist().await;
            }
        }
        let mut reply = Reply::default();
        if !stream {
            reply.expect_whole();
        }
        if let Some(Budget { base, limit }) = request.budget {
            reply.set_budget(base, limit);
        }
        let (incoming, connection) = self.shared.upstream.open(&self.shared.tasks, &request.transport, request.body);
        self.live = Some(Live {
            transport: request.transport,
            name: request.name,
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
            checkpoint: None,
        });
        Ok(())
    }

    async fn incoming(&mut self, incoming: Option<Incoming>) {
        let id = self.reply_id();
        let Some(live) = &mut self.live else { return };
        live.heard = Instant::now();
        let mut events = vec![];
        let ended = match incoming {
            Some(Incoming::Open { handoff }) => {
                live.handoff = handoff;
                None
            }
            Some(Incoming::Bytes(bytes)) => match live.reply.read(&bytes, &mut events) {
                Ok(()) => live.reply.done().then_some(Ok(())),
                Err(error) => Some(Err(error)),
            },
            Some(Incoming::End) => Some(live.reply.end(&mut events)),
            Some(Incoming::Failed(error)) => Some(Err(error)),
            None => Some(Err("连接意外结束".into())),
        };
        if !events.is_empty() && live.checkpoint.is_none() {
            live.checkpoint = Some(Instant::now() + CHECKPOINT);
        }
        self.shared.views.apply(&id, events);
        match ended {
            // 已要求让出后，断开与报错都是这次让出的结果。
            Some(Err(_)) if self.live.as_ref().is_some_and(|live| live.relay.is_some()) => self.settle(Phase::Completed, None).await,
            Some(Err(error)) => self.settle(Phase::Failed, Some(error)).await,
            Some(Ok(())) => self.settle(Phase::Completed, None).await,
            None => {
                self.negotiate();
                self.consider_relay();
            }
        }
    }

    fn has_waiting(&self) -> bool {
        self.paused.is_none() && self.record.queue.iter().any(|entry| entry.message.is_some())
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
            live.handoff_notices = Some(self.shared.upstream.in_order(&self.shared.tasks, &live.transport));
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
        let Some(boundary) = live.reply.boundary() else { return };
        let compress = live.reply.over_budget();
        if compress || (waiting && !boundary.continued) {
            live.relay = Some(Relay { compress, until: Instant::now() + RELAY_SETTLE });
            self.shared.upstream.notify(&self.shared.tasks, &live.transport, serde_json::json!({ "requestId": id }));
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
        if live.heard + live.patience() <= now {
            return self.settle(Phase::Failed, Some("等待响应数据超时".into())).await;
        }
        if live.checkpoint.is_some_and(|at| at <= now) {
            live.checkpoint = None;
            let live = self.live.as_ref().expect("checked above");
            let message = self.compose(&live.reply, Outcome::Failed(CLOSED), Phase::Failed, live.name.as_deref(), None);
            if let Some(reply) = &mut self.record.reply {
                reply.message = Some(message);
            }
            let _ = self.persist().await;
        }
    }

    /// 回复到此结束：定稿、保存，再决定排队何去何从。
    async fn settle(&mut self, phase: Phase, error: Option<String>) {
        let id = self.reply_id();
        self.prepare_until = None;
        self.assembly = None;
        self.shared.views.close_prepare(&id);
        let live = self.live.take();
        let mut reply = Reply::default();
        let (mut name, mut prefix) = (None, None);
        if let Some(live) = live {
            reply = live.reply;
            (name, prefix) = (live.name, live.prefix_estimate);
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
        let message = self.compose(&reply, outcome, phase, name.as_deref(), prefix);
        if let Some(record) = &mut self.record.reply {
            if !record.sent {
                // 请求没有发出：不替换任何消息。
                record.replaced.clear();
            }
            record.sent = true;
            record.message = Some(message);
        }
        if phase == Phase::Failed && !self.record.queue.is_empty() {
            self.paused = Some(format!("上一轮未完成：{}", error.as_deref().unwrap_or("未知错误")));
        }
        // 先落盘再写历史：之后任何时候退出，重启都能补上。
        let _ = self.persist().await;
        let mut facts = String::new();
        reply.write_facts(&mut facts);
        self.unsaved = Some(Unsaved { phase, error, recovered: false, facts });
        self.save().await;
    }

    /// 中止处之后：有消息在等就由它们开启下一轮，否则接着做原来的任务。
    fn continue_after(&mut self, compress: bool) {
        // 接续的是同一项任务，沿用它的组装参数。
        let options = self.record.reply.as_ref().and_then(|reply| reply.entry.options.clone());
        match self.record.queue.iter_mut().find(|entry| entry.trigger == Trigger::Reply) {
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
            }),
        }
    }

    async fn save(&mut self) {
        let (Some(reply), Some(unsaved)) = (&self.record.reply, &self.unsaved) else { return };
        let (id, after, phase, recovered) = (reply.id.clone(), reply.after.clone(), unsaved.phase, unsaved.recovered);
        let Some(message) = reply.message.clone() else { return };
        let (target, value, place_after, replaced) = (id.clone(), message.clone(), after.clone(), reply.replaced.clone());
        let result = self
            .shared
            .history
            .mutate(&self.record.topic, move |messages| {
                // 记下“已发出”后、移除之前退出过：此时补上。
                let gone = remove_block(messages, &replaced);
                // 上次运行可能已经存好了更完整的一份，旧记录不能盖掉它。
                let kept = recovered && position(messages, &target).is_some();
                if !kept {
                    place(messages, &target, place_after.as_deref(), value.clone());
                }
                Ok((!kept, gone))
            })
            .await;
        let error = unsaved.error.clone();
        match result {
            Ok((placed, gone)) => {
                if !gone.is_empty() {
                    self.shared.views.removed(&self.record.topic, &gone);
                }
                if placed {
                    self.shared.views.upserted(&self.record.topic, &message, after.as_deref());
                    self.shared.views.set_facts(&id, format!("{{\"message\":{}{}}}", message.get(), unsaved.facts));
                }
                self.shared.views.set_phase(&id, phase, error);
            }
            Err(ServiceError::NotFound(gone)) => {
                // 话题已被删除：回复随之作废，不重建目录。
                self.shared.views.set_phase(&id, Phase::Failed, Some(gone));
                self.record.queue.clear();
                self.record.returned.clear();
            }
            Err(failure) => {
                tracing::error!(error = %failure, "reply not saved, will retry");
                self.shared.views.set_phase(&id, Phase::Unsaved, Some(failure.to_string()));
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

    /// 写进历史的消息；内容规则同 `streamTerminalPayload.js`。
    fn compose(&self, reply: &Reply, outcome: Outcome, phase: Phase, name: Option<&str>, prefix: Option<u64>) -> Box<RawValue> {
        let quote = |text: &str| serde_json::to_string(text).unwrap_or_default();
        let topic = &self.record.topic;
        let mut out = format!(
            "{{\"id\":{},\"role\":\"assistant\",\"agentId\":{},\"topicId\":{}",
            quote(&self.reply_id()),
            quote(&topic.owner_id),
            quote(&topic.topic_id),
        );
        if let Some(name) = name {
            out.push_str(&format!(",\"name\":{}", quote(name)));
        }
        out.push_str(&format!(",\"timestamp\":{},\"isThinking\":false,", self.started_at));
        reply.write_content(&mut out, outcome);
        let reason = match phase {
            Phase::Completed => "completed",
            Phase::Cancelled => "cancelled",
            _ => "failed",
        };
        out.push_str(&format!(",\"finishReason\":\"{reason}\""));
        if let (Phase::Completed, Some(usage)) = (phase, reply.usage()) {
            out.push_str(&format!(",\"contextUsage\":{{\"inputTokens\":{}", usage.input.unwrap_or_default()));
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

/// 要替换的消息不在历史里，而这项意图也还没入场（它的消息不在历史里）。
fn target_gone(messages: &Messages, remove_from: Option<&str>, message: Option<&str>) -> bool {
    let admitted = message.is_some_and(|id| position(messages, id).is_some());
    remove_from.is_some_and(|target| position(messages, target).is_none()) && !admitted
}

/// 已入场但请求没有发出的意图：不再写入历史，只重新请求。
fn again(entry: Entry) -> Entry {
    // 要替换的消息还在历史里（请求发出时才移除），重来时仍要替换。
    Entry { message: None, trigger: Trigger::Reply, ..entry }
}

/// 移除这些消息连同夹在它们之间的内容，返回实际移除的标识。已经不在的不算错。
fn remove_block(messages: &mut Messages, ids: &[String]) -> Vec<String> {
    let places: Vec<usize> = ids.iter().filter_map(|id| position(messages, id)).collect();
    let (Some(&first), Some(&last)) = (places.iter().min(), places.iter().max()) else { return vec![] };
    messages.drain(first..=last).filter_map(|message| message_id(&message)).collect()
}

/// 同一标识就地替换；否则放在事务开始时的最后一条之后。
fn place(messages: &mut Messages, id: &str, after: Option<&str>, message: Box<RawValue>) {
    if let Some(at) = position(messages, id) {
        messages[at] = message;
        return;
    }
    let at = after.and_then(|after| position(messages, after)).map_or(messages.len(), |at| at + 1);
    messages.insert(at, message);
}

/// 整体替换，语义没变的消息沿用原来的字节。返回是否有改动。
fn replace_all(messages: &mut Messages, all: &Messages) -> bool {
    let old = std::mem::take(messages);
    let places: HashMap<String, usize> = old.iter().enumerate().filter_map(|(at, message)| Some((message_id(message)?, at))).collect();
    let mut changed = all.len() != old.len();
    for (at, message) in all.iter().enumerate() {
        let kept = message_id(message).and_then(|id| places.get(&id).copied()).filter(|&was| same(&old[was], message));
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
        _ => Err(ServiceError::InvalidRequest("请求体的 requestId 须与回复标识一致".into())),
    }
}
