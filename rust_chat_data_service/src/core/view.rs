//! 视图投影：话题的排队、历史改动与回复内容；每个订阅者一个游标。
//!
//! 不排队、不广播分片。订阅者来取时，把游标之后的内容合成一帧；取得慢就自然合并，
//! 没有人看的话题不产生任何帧。新订阅者的游标为零，第一帧就是完整快照。

use std::{collections::HashMap, time::Duration};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::{sync::watch, time::Instant};

use super::{
    reply::{
        js::{write_str, JsStr},
        usage_json, Drafts, Event,
    },
    store::topic_key,
};
use crate::{
    domain::{OwnerType, TopicKey},
    storage::Database,
};

/// Authoritative SQLite watermark snapshot attached to settled `LiveAll` turns
/// immediately after single-topic mirroring completes in `Owner::save()`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnWatermark {
    pub hub_epoch: String,
    pub history_reset_seq: u64,
    pub topic_seq: u64,
    pub remote_msg_count: i64,
}

/// Authoritative `Scope::LiveAll` visibility filter: excludes sidechats and non-whitelisted groups
/// (`game`, `arena`, etc.) directly at the CDS view source in pure O(1) memory (zero SQLite / disk IO
/// while holding `Views::board.lock()`).
#[derive(Clone)]
pub struct LiveTopicFilter {
    database: Database,
}

impl LiveTopicFilter {
    pub fn new(database: Database) -> Self {
        Self { database }
    }

    #[inline]
    fn allows(&self, topic: &TopicKey) -> bool {
        if vcp_hub_contract::is_sidechat_topic_id(&topic.topic_id) {
            return false;
        }
        if topic.owner_type == OwnerType::Agent {
            return true;
        }
        self.database
            .is_hub_allowed_group_cached(&topic.owner_id)
            .unwrap_or(false)
    }
}

/// 已结束的回复与历史改动再保留这么久，让暂时落后的订阅者取到；之后以历史为准。
const RETAIN: Duration = Duration::from_secs(30);
/// “这个话题有改动已清除”的记号再留这么久：落后更多的订阅者早已断开，重连后第一帧本来就重读。
const RETAIN_PURGED: Duration = Duration::from_secs(3600);
/// 没有人来取帧时，隔这么久清理一次。
pub const SWEEP_EVERY: Duration = RETAIN;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// 正在准备请求或等待响应。
    Waiting,
    Streaming,
    Completed,
    Cancelled,
    Failed,
    /// 停止时连同提问一起撤回：回复不写入历史。
    Retracted,
    /// 回复已结束但还没能写入历史；核心会继续重试。
    Unsaved,
}

impl Phase {
    pub fn settled(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Cancelled | Self::Failed | Self::Retracted
        )
    }
}

/// 上下文读数用的三样，每样只留最新的一份；下标同这里的次序，也是一帧里给出的次序。
const NOTES: [&str; 3] = ["checkpoint", "usage", "inputAudit"];
const CHECKPOINT: usize = 0;
const USAGE: usize = 1;
const INPUT_AUDIT: usize = 2;

/// 一样读数：改过几次与当前的内容（JSON）。订阅者记着看到第几次，落后的只拿最新的。
#[derive(Default)]
struct Note {
    revision: u64,
    json: Option<String>,
}

impl Note {
    fn set(&mut self, json: Option<String>) {
        self.revision += 1;
        self.json = json;
    }
}

enum Part {
    Text(JsStr),
    Reasoning(JsStr),
    Calls(String),
    Preview(u64),
}

/// 连续预览只占一个 part。各窗口共享有限增量尾窗，慢窗口落出后一次恢复。
#[derive(Default)]
struct Preview {
    state: Drafts,
    revision: u64,
    bytes: usize,
    tail: std::collections::VecDeque<String>,
}

impl Preview {
    fn push(&mut self, packet: Option<super::reply::js::Value>) {
        let json = if let Some(value) = packet {
            self.state.update(&value);
            Drafts::packet(&value)
        } else {
            self.state.clear();
            String::from("null")
        };
        self.revision += 1;
        self.bytes += json.len();
        self.tail.push_back(json);
        while self.tail.len() > 512 || self.bytes > 512 * 1024 {
            self.bytes -= self.tail.pop_front().unwrap().len();
        }
    }

    fn base(&self) -> u64 {
        self.revision - self.tail.len() as u64
    }
}

/// 与回复一起发布，窗口首帧就可以按标识接管气泡。
#[derive(Default)]
pub struct Origin {
    pub entry: String,
    pub question: Option<(String, Instant)>,
    pub replaces: Vec<String>,
}

struct HostUsage {
    round: usize,
    rev: u64,
    part: usize,
    offset: usize,
    json: String,
}

struct Turn {
    entry: String,
    question: Option<(String, Instant)>,
    topic: TopicKey,
    key: String,
    phase: Phase,
    parts: Vec<Part>,
    host_usages: Vec<HostUsage>,
    preview: Preview,
    notes: [Note; 3],
    error: Option<String>,
    /// 结束后的事实（JSON 对象），只给主进程。
    facts: Option<String>,
    /// 请求发出后将被这条回复换掉的消息标识（JSON 数组）。
    replaces: Option<String>,
    /// 请求发出时的事实（JSON 对象：署名与请求体），只给主进程。请求体可能内嵌整份附件，而等工具可以等上半天：
    /// 交给主进程之后只再留 `RETAIN`（这期间重连的还能再拿到），回复结束时也不再保留。
    sent: Option<String>,
    sent_given: Option<Instant>,
    /// 群聊：发言的成员。
    speaker: Option<String>,
    settled_at: Option<Instant>,
    /// 单话题快速镜像落库 SQLite 后的权威水位（仅随 `Scope::LiveAll` 终态输出）。
    watermark: Option<TurnWatermark>,
}

struct Change {
    serial: u64,
    key: String,
    topic_key: TopicKey,
    topic: String,
    json: String,
    at: Instant,
}

struct Queue {
    topic: TopicKey,
    revision: u64,
    json: String,
    /// 所有者空闲退出的时刻：这份（空的）排队再留 `RETAIN` 给落后的订阅者，然后清除。
    retired: Option<Instant>,
}

struct Prepare {
    serial: u64,
    id: String,
    json: String,
    /// 要的是组装材料（`materials` 帧），不是 `prepare`。
    materials: bool,
}

#[derive(Default)]
struct Board {
    serial: u64,
    turns: Vec<(String, Turn)>,
    changes: Vec<Change>,
    queues: HashMap<String, Queue>,
    prepares: Vec<Prepare>,
    /// 每个话题已清除的最后一项改动；落后于它的订阅者要重读历史。
    purged: HashMap<String, (u64, String, TopicKey, Instant)>,
}

struct SeenQueue {
    revision: u64,
    topic: TopicKey,
    /// 看到的是空的那一份。
    idle: bool,
}

#[derive(Default)]
struct Seen {
    phase: Option<Phase>,
    part: usize,
    offset: usize,
    draft: u64,
    notes: [u64; 3],
    usage_revs: Vec<u64>,
    sent: bool,
}

impl Seen {
    fn usage_rev(&self, round: usize) -> u64 {
        self.usage_revs.get(round).copied().unwrap_or(0)
    }

    fn mark_usage(&mut self, round: usize, rev: u64) {
        if self.usage_revs.len() <= round {
            self.usage_revs.resize(round + 1, 0);
        }
        self.usage_revs[round] = rev;
    }
}

pub enum Scope {
    Topics(Vec<TopicKey>),
    /// 只读全活跃话题视图：排除 sidechat 与非白名单群，不含主进程私密字段（prepare/materials/sent/settled）。
    LiveAll(Option<LiveTopicFilter>),
    /// 主进程：所有话题，另加待组装的请求。
    Host,
}

pub struct Cursor {
    started: bool,
    host: bool,
    all_topics: bool,
    live_filter: Option<LiveTopicFilter>,
    topics: Vec<(String, TopicKey)>,
    changes: u64,
    prepares: u64,
    queues: HashMap<String, SeenQueue>,
    seen: HashMap<String, Seen>,
    activity: Option<String>,
}

impl Cursor {
    pub fn new(scope: Scope) -> Self {
        let (host, all_topics, live_filter, topics) = match scope {
            Scope::Topics(topics) => (
                false,
                false,
                None,
                topics
                    .into_iter()
                    .map(|topic| (topic_key(&topic), topic))
                    .collect(),
            ),
            Scope::LiveAll(filter) => (false, true, filter, vec![]),
            Scope::Host => (true, false, None, vec![]),
        };
        Self {
            started: false,
            host,
            all_topics,
            live_filter,
            topics,
            changes: 0,
            prepares: 0,
            queues: HashMap::new(),
            seen: HashMap::new(),
            activity: None,
        }
    }

    fn watches(&self, key: &str, topic: &TopicKey) -> bool {
        if self.host {
            return true;
        }
        if self.all_topics {
            if vcp_hub_contract::is_sidechat_topic_id(&topic.topic_id) {
                return false;
            }
            return match &self.live_filter {
                Some(filter) => filter.allows(topic),
                None => true,
            };
        }
        self.topics.iter().any(|(watched, _)| watched == key)
    }
}

pub struct Views {
    board: Mutex<Board>,
    changed: watch::Sender<u64>,
}

impl Default for Views {
    fn default() -> Self {
        Self {
            board: Mutex::default(),
            changed: watch::Sender::new(0),
        }
    }
}

impl Views {
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    fn update<T>(&self, change: impl FnOnce(&mut Board) -> T) -> T {
        let value = change(&mut self.board.lock());
        self.changed.send_modify(|version| *version += 1);
        value
    }

    pub fn open(&self, id: &str, topic: &TopicKey, speaker: Option<&str>, origin: Origin) {
        self.update(|board| {
            // 所有者意外重启后会再次打开同一条回复，已有的内容留着。
            if board.turns.iter().any(|(open, _)| open == id) {
                return;
            }
            board.turns.push((
                id.to_owned(),
                Turn {
                    topic: topic.clone(),
                    key: topic_key(topic),
                    phase: Phase::Waiting,
                    parts: vec![],
                    host_usages: vec![],
                    preview: Preview::default(),
                    notes: Default::default(),
                    error: None,
                    facts: None,
                    entry: origin.entry,
                    question: origin.question,
                    replaces: (!origin.replaces.is_empty())
                        .then(|| serde_json::to_string(&origin.replaces).unwrap_or_default()),
                    sent: None,
                    sent_given: None,
                    speaker: speaker.map(str::to_owned),
                    settled_at: None,
                    watermark: None,
                },
            ));
        });
    }

    #[cfg(test)]
    pub fn phase(&self, id: &str) -> Option<Phase> {
        self.board
            .lock()
            .turns
            .iter()
            .find(|(open, _)| open == id)
            .map(|(_, turn)| turn.phase)
    }

    pub fn set_phase(&self, id: &str, phase: Phase, error: Option<String>) {
        self.turn(id, |turn| turn.settle(phase, error));
    }

    fn turn(&self, id: &str, change: impl FnOnce(&mut Turn)) {
        self.update(|board| {
            if let Some((_, turn)) = board.turns.iter_mut().find(|(open, _)| open == id) {
                change(turn);
            }
        });
    }

    /// 历史新增或替换了一条消息。
    pub fn upserted(
        &self,
        topic: &TopicKey,
        message: &RawValue,
        after: Option<&str>,
        ordinal: Option<usize>,
    ) {
        self.changed(topic, vec![upsert(message, after, ordinal)]);
    }

    /// 一条回复的结局，连同它引起的历史改动，一步给出：订阅者要么都还没看到，要么在同一帧里一起看到。
    /// 分两步的话，恰在其间订阅的窗口会把改动当作“已在历史里”跳过，随后只收到结局。
    #[cfg(test)]
    pub fn finish(
        &self,
        id: &str,
        topic: &TopicKey,
        changes: Vec<String>,
        facts: Option<String>,
        phase: Phase,
        error: Option<String>,
    ) {
        self.finish_with_watermark(id, topic, changes, facts, phase, error, None);
    }

    /// 同 [`finish`]，额外附带单话题快速镜像落库后的权威水位（仅随 `Scope::LiveAll` 终态输出）。
    #[allow(clippy::too_many_arguments)]
    pub fn finish_with_watermark(
        &self,
        id: &str,
        topic: &TopicKey,
        changes: Vec<String>,
        facts: Option<String>,
        phase: Phase,
        error: Option<String>,
        watermark: Option<TurnWatermark>,
    ) {
        self.update(|board| {
            board.push(topic, changes);
            if let Some((_, turn)) = board.turns.iter_mut().find(|(open, _)| open == id) {
                turn.facts = facts.or(turn.facts.take());
                if watermark.is_some() {
                    turn.watermark = watermark;
                }
                turn.settle(phase, error);
            }
        });
    }

    /// 没有人来取帧时的定时清理。不通知订阅者：清掉的内容他们下次来取时自会得知（`gone`、`reread`）。
    pub fn sweep(&self) {
        self.board.lock().purge();
    }

    /// 还留着的回复与历史改动各有多少。
    #[cfg(test)]
    pub fn held(&self) -> (usize, usize) {
        let board = self.board.lock();
        (board.turns.len(), board.changes.len())
    }

    /// 请求已发出：署名与请求体交给主进程，供调用记录等附带功能使用。
    pub fn set_sent(&self, id: &str, sent: String) {
        self.turn(id, |turn| turn.sent = Some(sent));
    }

    /// 这条回复发出请求时会换掉这些消息；此前历史不动，窗口可以先按换掉后的样子显示。
    pub fn set_replaces(&self, id: &str, ids: &[String]) {
        let json = (!ids.is_empty()).then(|| serde_json::to_string(ids).unwrap_or_default());
        self.turn(id, |turn| turn.replaces = json);
    }

    /// 历史里的这些消息被删除。
    pub fn removed(&self, topic: &TopicKey, ids: &[String]) {
        self.changed(topic, vec![removal(ids)]);
    }

    /// 历史被整体替换：订阅者重读。
    pub fn replaced(&self, topic: &TopicKey) {
        self.changed(topic, vec!["{\"reread\":true}".to_owned()]);
    }

    /// 历史的几项改动（见 [`upsert`]、[`removal`]），一步给出。
    pub fn changed(&self, topic: &TopicKey, changes: Vec<String>) {
        if !changes.is_empty() {
            self.update(|board| board.push(topic, changes));
        }
    }

    pub fn set_queue(&self, topic: &TopicKey, json: String) {
        self.update(|board| {
            let queue = board
                .queues
                .entry(topic_key(topic))
                .or_insert_with(|| Queue {
                    topic: topic.clone(),
                    revision: 0,
                    json: String::new(),
                    retired: None,
                });
            queue.retired = None;
            if queue.json != json {
                // 用全局的序号：清除后重建的排队不会与订阅者记得的版本撞上。
                board.serial += 1;
                queue.revision = board.serial;
                queue.json = json;
            }
        });
    }

    /// 话题的所有者空闲退出：它的排队（此时是空的）不必一直留着。
    /// `forget`：话题已被丢弃（删除），它的改动记录与记号当场清掉。
    pub fn retire(&self, topic: &TopicKey, forget: bool) {
        let key = topic_key(topic);
        self.update(|board| {
            if forget {
                board.queues.remove(&key);
                board.purged.remove(&key);
                board.changes.retain(|change| change.key != key);
            } else if let Some(queue) = board.queues.get_mut(&key) {
                queue.retired = Some(Instant::now());
            }
        });
    }

    /// 在主进程事件流上问一件事：先压缩上下文，或 JEV 裁决。
    pub fn ask_prepare(&self, id: &str, json: String) {
        self.update(|board| {
            board.serial += 1;
            board.prepares.push(Prepare {
                serial: board.serial,
                id: id.to_owned(),
                json,
                materials: false,
            });
        });
    }

    /// 向主进程要这条回复的组装材料。同一条回复再问时取代上一次。
    pub fn ask_materials(&self, id: &str, json: String) {
        self.update(|board| {
            board.serial += 1;
            board
                .prepares
                .retain(|prepare| !(prepare.materials && prepare.id == id));
            board.prepares.push(Prepare {
                serial: board.serial,
                id: id.to_owned(),
                json,
                materials: true,
            });
        });
    }

    pub fn close_prepare(&self, id: &str) {
        self.update(|board| board.prepares.retain(|prepare| prepare.id != id));
    }

    pub fn apply(&self, id: &str, events: Vec<Event>) {
        if events.is_empty() {
            return;
        }
        self.turn(id, |turn| {
            // 只有读数（例如正文之前的存档通知）不算开始生成。
            if events.iter().any(|event| {
                !matches!(
                    event,
                    Event::Usage { .. }
                        | Event::RoundUsage { .. }
                        | Event::InputAudit(_)
                        | Event::Checkpoint(_)
                )
            }) {
                turn.phase = Phase::Streaming;
            }
            for event in events {
                match event {
                    Event::Text(text) => match turn.parts.last_mut() {
                        Some(Part::Text(last)) => last.extend_from_slice(&text),
                        _ => turn.parts.push(Part::Text(text)),
                    },
                    Event::Reasoning(text) => match turn.parts.last_mut() {
                        Some(Part::Reasoning(last)) => last.extend_from_slice(&text),
                        _ => turn.parts.push(Part::Reasoning(text)),
                    },
                    Event::Calls(calls) => {
                        // 只清恢复态，不能吞掉同帧先于 calls 的预览事件。
                        turn.preview.state.clear();
                        turn.parts.push(Part::Calls(calls));
                    }
                    Event::Draft(draft) => {
                        turn.preview.push(draft);
                        let end = turn.preview.revision;
                        if let Some(Part::Preview(last)) = turn.parts.last_mut() {
                            *last = end;
                        } else {
                            turn.parts.push(Part::Preview(end));
                        }
                    }
                    Event::Usage { input, output, at } => {
                        turn.notes[USAGE].set(Some(usage_json(input, output, Some(at))))
                    }
                    Event::RoundUsage { round, usage } => {
                        let (part, offset) = match turn.parts.last() {
                            Some(Part::Text(text)) | Some(Part::Reasoning(text)) => {
                                (turn.parts.len() - 1, text.len())
                            }
                            _ => (turn.parts.len(), 0),
                        };
                        let mut json = String::new();
                        usage.write(&mut json);
                        if let Some(slot) = turn
                            .host_usages
                            .iter_mut()
                            .find(|entry| entry.round == round)
                        {
                            slot.rev += 1;
                            slot.part = part;
                            slot.offset = offset;
                            slot.json = json;
                        } else {
                            turn.host_usages.push(HostUsage {
                                round,
                                rev: 1,
                                part,
                                offset,
                                json,
                            });
                        }
                    }
                    Event::InputAudit(audit) => turn.notes[INPUT_AUDIT].set(audit),
                    Event::Checkpoint(notice) => {
                        // 存档之前那次请求的用量不再作数：之后才订阅的窗口不该再拿到它。
                        turn.notes[USAGE].set(None);
                        turn.notes[INPUT_AUDIT].set(None);
                        turn.notes[CHECKPOINT].set(Some(notice));
                    }
                }
            }
        });
    }

    /// 游标之后的内容；没有新内容时返回 None。
    pub fn frame(&self, cursor: &mut Cursor) -> Option<String> {
        let mut board = self.board.lock();
        board.purge();
        let first = !std::mem::replace(&mut cursor.started, true);
        if first && !cursor.host {
            // 此刻之前的改动都已在历史里。窗口先订阅、再读历史，就不会漏。
            cursor.changes = board.serial;
        }
        let mut fields = vec![];
        if first {
            fields.push("\"reset\":true".to_owned());
        }

        let changes: Vec<_> = board
            .changes
            .iter()
            .filter(|change| {
                change.serial > cursor.changes && cursor.watches(&change.key, &change.topic_key)
            })
            .map(|change| change.json.as_str())
            .collect();
        if !changes.is_empty() {
            fields.push(format!("\"changes\":[{}]", changes.join(",")));
        }
        let mut reread = vec![];
        for (key, (serial, topic, topic_key_val, _)) in &board.purged {
            if !first && *serial > cursor.changes && cursor.watches(key, topic_key_val) {
                reread.push(topic.as_str());
            }
        }
        if !reread.is_empty() {
            fields.push(format!("\"reread\":[{}]", reread.join(",")));
        }
        cursor.changes = board.serial;

        let mut queues = vec![];
        // 空闲已久的话题不留排队。还没看到它空了的订阅者（刚订阅的窗口、落后的连接）补一份空的。
        if first {
            let unlisted = cursor
                .topics
                .iter()
                .filter(|(key, _)| !board.queues.contains_key(key));
            queues.extend(unlisted.map(|(_, topic)| inject_topic_field(topic, idle_queue(topic))));
        }
        cursor.queues.retain(|key, seen| {
            let listed = board.queues.contains_key(key);
            if !listed && !seen.idle {
                queues.push(inject_topic_field(&seen.topic, idle_queue(&seen.topic)));
            }
            listed
        });
        for (key, queue) in &board.queues {
            if cursor.watches(key, &queue.topic)
                && cursor.queues.get(key).map(|seen| seen.revision) != Some(queue.revision)
            {
                let idle = queue.json == idle_queue(&queue.topic);
                cursor.queues.insert(
                    key.clone(),
                    SeenQueue {
                        revision: queue.revision,
                        topic: queue.topic.clone(),
                        idle,
                    },
                );
                queues.push(inject_topic_field(&queue.topic, &queue.json));
            }
        }
        if !queues.is_empty() {
            fields.push(format!("\"queues\":[{}]", queues.join(",")));
        }

        let mut turns = vec![];
        for (id, turn) in &mut board.turns {
            if !cursor.watches(&turn.key, &turn.topic) {
                continue;
            }
            if first && !cursor.host && turn.phase.settled() {
                // 结果已在历史里，窗口不必再看一遍。
                let notes = [CHECKPOINT, USAGE, INPUT_AUDIT].map(|note| turn.notes[note].revision);
                let seen = Seen {
                    phase: Some(turn.phase),
                    part: usize::MAX,
                    offset: 0,
                    draft: turn.preview.revision,
                    notes,
                    usage_revs: vec![],
                    sent: true,
                };
                cursor.seen.insert(id.clone(), seen);
                continue;
            }
            if let Some(frame) = turn.frame(
                id,
                cursor.seen.entry(id.clone()).or_default(),
                cursor.host,
                cursor.all_topics,
                first,
            ) {
                turns.push(frame);
            }
        }
        // 视图已经清除而订阅者还没看到结局：让窗口改读历史。
        cursor.seen.retain(|id, seen| {
            let alive = board.turns.iter().any(|(open, _)| open == id);
            if !alive && !seen.phase.is_some_and(Phase::settled) {
                turns.push(format!("{{\"id\":{},\"gone\":true}}", quote(id)));
            }
            alive
        });
        if !turns.is_empty() {
            fields.push(format!("\"turns\":[{}]", turns.join(",")));
        }

        if cursor.host {
            let fresh = board
                .prepares
                .iter()
                .filter(|prepare| prepare.serial > cursor.prepares);
            let (materials, prepares): (Vec<_>, Vec<_>) =
                fresh.partition(|prepare| prepare.materials);
            for (name, asks) in [("prepare", prepares), ("materials", materials)] {
                if !asks.is_empty() {
                    let asks: Vec<_> = asks.iter().map(|ask| ask.json.as_str()).collect();
                    fields.push(format!("\"{name}\":[{}]", asks.join(",")));
                }
            }
            cursor.prepares = board.serial;
        }

        let activity = if cursor.all_topics {
            board.activity(|turn| cursor.watches(&turn.key, &turn.topic))
        } else {
            board.activity(|_| true)
        };
        if cursor.activity.as_ref() != Some(&activity) {
            fields.push(format!("\"activity\":{activity}"));
            cursor.activity = Some(activity);
        }
        (!fields.is_empty()).then(|| format!("{{{}}}", fields.join(",")))
    }
}

impl Board {
    fn push(&mut self, topic: &TopicKey, changes: Vec<String>) {
        let topic_json = serde_json::to_string(topic).unwrap_or_default();
        for change in changes {
            self.serial += 1;
            self.changes.push(Change {
                serial: self.serial,
                key: topic_key(topic),
                topic_key: topic.clone(),
                json: inject_topic_field(topic, &change),
                topic: topic_json.clone(),
                at: Instant::now(),
            });
        }
    }

    fn purge(&mut self) {
        self.turns
            .retain(|(_, turn)| turn.settled_at.is_none_or(|at| at.elapsed() < RETAIN));
        for (_, turn) in &mut self.turns {
            if turn.sent_given.is_some_and(|at| at.elapsed() >= RETAIN) {
                turn.sent = None;
            }
        }
        self.queues.retain(|_, queue| {
            queue.retired.is_none_or(|at| at.elapsed() < RETAIN)
                || queue.json != idle_queue(&queue.topic)
        });
        self.purged
            .retain(|_, (_, _, _, at)| at.elapsed() < RETAIN_PURGED);
        let expired = self
            .changes
            .iter()
            .take_while(|change| change.at.elapsed() >= RETAIN)
            .count();
        for change in self.changes.drain(..expired) {
            self.purged.insert(
                change.key,
                (
                    change.serial,
                    change.topic,
                    change.topic_key,
                    Instant::now(),
                ),
            );
        }
    }

    /// 所有进行中的回复，供侧栏等只关心状态的界面使用。
    fn activity(&self, mut include: impl FnMut(&Turn) -> bool) -> String {
        #[derive(Serialize)]
        struct Item<'a> {
            id: &'a str,
            topic: &'a TopicKey,
            #[serde(skip_serializing_if = "Option::is_none")]
            speaker: Option<&'a str>,
            phase: Phase,
        }
        let items: Vec<_> = self
            .turns
            .iter()
            .filter(|(_, turn)| !turn.phase.settled() && include(turn))
            .map(|(id, turn)| Item {
                id,
                topic: &turn.topic,
                speaker: turn.speaker.as_deref(),
                phase: turn.phase,
            })
            .collect();
        serde_json::to_string(&items).unwrap_or_else(|_| "[]".into())
    }
}

impl Turn {
    fn settle(&mut self, phase: Phase, error: Option<String>) {
        self.phase = phase;
        self.error = error;
        self.settled_at = phase.settled().then(Instant::now);
        if phase.settled() {
            self.sent = None;
        }
    }

    fn frame(
        &mut self,
        id: &str,
        seen: &mut Seen,
        host: bool,
        all_topics: bool,
        first: bool,
    ) -> Option<String> {
        let mut out = format!("{{\"id\":{}", quote(id));
        let empty = out.len();
        if seen.phase.is_none() {
            out.push_str(",\"topic\":");
            out.push_str(&serde_json::to_string(&self.topic).unwrap_or_default());
            if !self.entry.is_empty() {
                out.push_str(",\"entryId\":");
                out.push_str(&quote(&self.entry));
            }
            if let Some((id, at)) = &self.question {
                out.push_str(&format!(
                    ",\"questionId\":{},\"questionAgeMs\":{}",
                    quote(id),
                    at.elapsed().as_millis()
                ));
            }
            if let Some(speaker) = &self.speaker {
                out.push_str(",\"speaker\":");
                out.push_str(&quote(speaker));
            }
            // 只在还没发出时有意义：发出后它们已从历史里移除，另有 `changes` 说明。
            if let (Phase::Waiting, Some(replaces)) = (self.phase, &self.replaces) {
                out.push_str(",\"replaces\":");
                out.push_str(replaces);
            }
        }
        if let (true, false, Some(sent)) = (host, seen.sent, &self.sent) {
            seen.sent = true;
            out.push_str(",\"sent\":");
            out.push_str(sent);
            self.sent_given.get_or_insert_with(Instant::now);
        }
        let recover = !host && (first || seen.draft < self.preview.base());
        if host || recover {
            seen.draft = self.preview.revision;
        }
        self.append(&mut out, seen, host);
        for (index, note) in self.notes.iter().enumerate() {
            if std::mem::replace(&mut seen.notes[index], note.revision) != note.revision {
                if let Some(json) = &note.json {
                    out.push_str(&format!(",\"{}\":{json}", NOTES[index]));
                }
            }
        }
        if recover && self.preview.revision > 0 {
            out.push_str(",\"draft\":");
            out.push_str(self.preview.state.json().as_deref().unwrap_or("null"));
        }
        if seen.phase != Some(self.phase) {
            seen.phase = Some(self.phase);
            out.push_str(",\"phase\":");
            out.push_str(&serde_json::to_string(&self.phase).unwrap_or_default());
            if let Some(error) = &self.error {
                out.push_str(",\"error\":");
                out.push_str(&quote(error));
            }
            if let (true, true, Some(facts)) = (host, self.phase.settled(), &self.facts) {
                out.push_str(",\"settled\":");
                out.push_str(facts);
            }
            if let (true, false, true, Some(wm)) =
                (all_topics, host, self.phase.settled(), &self.watermark)
            {
                out.push_str(&format!(
                    ",\"hubEpoch\":{},\"historyResetSeq\":{},\"topicSeq\":{},\"remoteMsgCount\":{}",
                    quote(&wm.hub_epoch),
                    wm.history_reset_seq,
                    wm.topic_seq,
                    wm.remote_msg_count
                ));
            }
        }
        (out.len() > empty).then(|| out + "}")
    }

    fn append(&self, out: &mut String, seen: &mut Seen, host: bool) {
        let mut items = Vec::new();
        let emit_usage = |items: &mut Vec<String>, seen: &mut Seen, entry: &HostUsage| {
            if seen.usage_rev(entry.round) >= entry.rev {
                return;
            }
            seen.mark_usage(entry.round, entry.rev);
            items.push(format!(
                "{{\"round\":{},\"rev\":{},\"usage\":{}}}",
                entry.round, entry.rev, entry.json
            ));
        };
        let push_text_slice = |items: &mut Vec<String>,
                               part: usize,
                               kind: &str,
                               text: &[u16],
                               start: usize,
                               end: usize,
                               with_offset: bool| {
            if end <= start {
                return;
            }
            let mut item = if with_offset {
                format!("{{\"part\":{part},\"offset\":{start},\"{kind}\":")
            } else {
                format!("{{\"part\":{part},\"{kind}\":")
            };
            write_str(&mut item, &text[start..end]);
            item.push('}');
            items.push(item);
        };
        if host {
            for entry in &self.host_usages {
                if (entry.part, entry.offset) <= (seen.part, seen.offset) {
                    emit_usage(&mut items, seen, entry);
                }
            }
        }
        let mut tail_held = false;
        while let Some(part) = self.parts.get(seen.part) {
            let last = seen.part + 1 == self.parts.len();
            let (kind, text) = match part {
                Part::Text(text) => ("text", text),
                Part::Reasoning(text) => ("reasoning", text),
                Part::Preview(end) => {
                    if host {
                        for entry in &self.host_usages {
                            if entry.part == seen.part {
                                emit_usage(&mut items, seen, entry);
                            }
                        }
                    }
                    while seen.draft < *end {
                        let packet =
                            &self.preview.tail[(seen.draft - self.preview.base()) as usize];
                        items.push(format!("{{\"preview\":{packet}}}"));
                        seen.draft += 1;
                    }
                    if last {
                        break;
                    }
                    seen.part += 1;
                    seen.offset = 0;
                    continue;
                }
                Part::Calls(calls) => {
                    // offset 1 表示这一批已送出。
                    if seen.offset == 0 {
                        if host {
                            for entry in &self.host_usages {
                                if entry.part == seen.part && entry.offset == 0 {
                                    emit_usage(&mut items, seen, entry);
                                }
                            }
                        }
                        items.push(format!("{{\"part\":{},\"calls\":{calls}}}", seen.part));
                        seen.offset = 1;
                    }
                    if last {
                        break;
                    }
                    seen.part += 1;
                    seen.offset = 0;
                    continue;
                }
            };
            let mut end = text.len();
            // 代理对的另一半可能还没到，先不送出前一半。
            if last && text.last().is_some_and(|c| (0xd800..0xdc00).contains(c)) {
                end -= 1;
                tail_held = true;
            }
            let hold_tail_usage = tail_held && !self.phase.settled();
            if host
                && self
                    .host_usages
                    .iter()
                    .any(|entry| entry.part == seen.part && seen.usage_rev(entry.round) < entry.rev)
            {
                for entry in &self.host_usages {
                    if entry.part != seen.part || seen.usage_rev(entry.round) >= entry.rev {
                        continue;
                    }
                    if hold_tail_usage && entry.offset > end {
                        continue;
                    }
                    let mut cut = entry.offset.min(end);
                    if cut > seen.offset
                        && cut < text.len()
                        && (0xd800..0xdc00).contains(&text[cut - 1])
                    {
                        cut -= 1;
                    }
                    if cut > seen.offset {
                        push_text_slice(&mut items, seen.part, kind, text, seen.offset, cut, true);
                        seen.offset = cut;
                    }
                    emit_usage(&mut items, seen, entry);
                }
                if end > seen.offset {
                    push_text_slice(&mut items, seen.part, kind, text, seen.offset, end, true);
                    seen.offset = end;
                }
            } else if end > seen.offset {
                push_text_slice(&mut items, seen.part, kind, text, seen.offset, end, host);
                seen.offset = end;
            }
            if last {
                break;
            }
            seen.part += 1;
            seen.offset = 0;
        }
        if host && !(tail_held && !self.phase.settled()) {
            for entry in &self.host_usages {
                if entry.part >= self.parts.len() {
                    emit_usage(&mut items, seen, entry);
                }
            }
        }
        if !items.is_empty() {
            out.push_str(",\"append\":[");
            out.push_str(&items.join(","));
            out.push(']');
        }
    }
}

/// 没有排队、没有待退回、没有暂停（群话题另加：没有进行中的一轮）时的排队状态，写法同所有者给出的。
fn idle_queue(topic: &TopicKey) -> &'static str {
    match topic.owner_type {
        OwnerType::Group => "{\"queue\":[],\"returned\":[],\"paused\":null,\"round\":null}",
        _ => "{\"queue\":[],\"returned\":[],\"paused\":null}",
    }
}

fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_default()
}

/// Prepends `"topic": <topic>` to a JSON object string using structured serde serialization
/// (no byte-offset string slicing `&json[1..]`, no intermediate `Value` DOM).
fn inject_topic_field(topic: &TopicKey, object_json: &str) -> String {
    struct RawFields(Vec<(String, Box<RawValue>)>);
    impl<'de> Deserialize<'de> for RawFields {
        fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> serde::de::Visitor<'de> for V {
                type Value = RawFields;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("a JSON object")
                }
                fn visit_map<A: serde::de::MapAccess<'de>>(
                    self,
                    mut map: A,
                ) -> Result<Self::Value, A::Error> {
                    let mut entries = Vec::new();
                    while let Some(entry) = map.next_entry()? {
                        entries.push(entry);
                    }
                    Ok(RawFields(entries))
                }
            }
            deserializer.deserialize_map(V)
        }
    }
    struct WithTopic<'a> {
        topic: &'a TopicKey,
        fields: Vec<(String, Box<RawValue>)>,
    }
    impl Serialize for WithTopic<'_> {
        fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            use serde::ser::SerializeMap;
            let mut map = serializer.serialize_map(Some(self.fields.len() + 1))?;
            map.serialize_entry("topic", self.topic)?;
            for (key, value) in &self.fields {
                map.serialize_entry(key, value)?;
            }
            map.end()
        }
    }
    let fields = serde_json::from_str::<RawFields>(object_json)
        .map(|parsed| parsed.0)
        .unwrap_or_default();
    serde_json::to_string(&WithTopic { topic, fields }).unwrap_or_else(|_| "{}".to_string())
}

/// 一项历史改动：新增或替换了一条消息。
pub fn upsert(message: &RawValue, after: Option<&str>, ordinal: Option<usize>) -> String {
    #[derive(Serialize)]
    struct UpsertChange<'a> {
        upsert: &'a RawValue,
        after: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ordinal: Option<usize>,
    }
    serde_json::to_string(&UpsertChange {
        upsert: message,
        after,
        ordinal,
    })
    .unwrap_or_else(|_| "{}".to_string())
}

/// 一项历史改动：这些消息被删除。
pub fn removal(ids: &[String]) -> String {
    #[derive(Serialize)]
    struct RemoveChange<'a> {
        remove: &'a [String],
    }
    serde_json::to_string(&RemoveChange { remove: ids }).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(raw: &str) -> Event {
        use super::super::reply::js::{parse, u};
        Event::Draft(Some(parse(&u(raw)).unwrap()))
    }

    #[tokio::test]
    async fn previews_are_ordered_deltas_and_only_lagging_windows_recover() {
        let views = Views::default();
        let open = || Cursor::new(Scope::Topics(vec![topic("t")]));
        let (mut fast, mut slow) = (open(), open());
        frame(&views, &mut fast);
        frame(&views, &mut slow);
        views.open("r", &topic("t"), None, Default::default());
        views.apply(
            "r",
            vec![draft(
                r#"{"parts":[{"index":0,"id":"c1","name":"f","arguments":"a"}]}"#,
            )],
        );
        assert_eq!(
            frame(&views, &mut fast)["turns"][0]["append"][0]["preview"]["parts"][0]["id"],
            "c1"
        );
        for _ in 0..520 {
            views.apply(
                "r",
                vec![draft(r#"{"parts":[{"index":0,"arguments":"b"}]}"#)],
            );
            let f = frame(&views, &mut fast);
            let turn = &f["turns"][0];
            assert!(turn.get("draft").is_none());
            assert_eq!(
                turn["append"][0]["preview"],
                serde_json::json!({"parts":[{"index":0,"arguments":"b"}]})
            );
        }
        for mut cursor in [slow, open()] {
            let f = frame(&views, &mut cursor);
            let snap = &f["turns"][0]["draft"][0];
            assert_eq!(snap["arguments"], format!("a{}", "b".repeat(520)));
            assert_eq!(snap["id"], "c1");
            assert!(f["turns"][0].get("append").is_none());
        }
        views.apply(
            "r",
            vec![
                draft(r#"{"replace":true,"parts":[{"index":0,"arguments":"z"}]}"#),
                Event::Calls("[]".into()),
                Event::Text(vec![65]),
                Event::Draft(None),
            ],
        );
        let f = frame(&views, &mut fast);
        let items = &f["turns"][0]["append"];
        assert_eq!(items[0]["preview"]["replace"], true);
        assert!(items[1]["calls"].is_array());
        assert_eq!(items[2]["text"], "A");
        assert_eq!(items[3], serde_json::json!({"preview":null}));
    }

    fn topic(id: &str) -> TopicKey {
        TopicKey {
            owner_type: OwnerType::Agent,
            owner_id: "a1".into(),
            topic_id: id.into(),
        }
    }

    fn frame(views: &Views, cursor: &mut Cursor) -> serde_json::Value {
        views
            .frame(cursor)
            .map_or(serde_json::Value::Null, |frame| {
                serde_json::from_str(&frame).unwrap()
            })
    }

    const BUSY: &str =
        r#"{"queue":[{"id":"e1","continuation":false}],"returned":[],"paused":null}"#;

    #[tokio::test(start_paused = true)]
    async fn an_idle_topics_queue_is_dropped_and_nobody_is_left_showing_it() {
        let views = Views::default();
        let (mut host, mut window) = (
            Cursor::new(Scope::Host),
            Cursor::new(Scope::Topics(vec![topic("t")])),
        );
        views.set_queue(&topic("t"), BUSY.into());
        assert_eq!(
            frame(&views, &mut host)["queues"][0]["queue"][0]["id"],
            "e1"
        );
        assert_eq!(
            frame(&views, &mut window)["queues"][0]["queue"][0]["id"],
            "e1"
        );
        // 排队空了、所有者退出；主进程看到了，窗口那条连接一直没来取。
        views.set_queue(&topic("t"), idle_queue(&topic("t")).into());
        views.retire(&topic("t"), false);
        assert_eq!(
            frame(&views, &mut host)["queues"][0]["queue"],
            serde_json::json!([])
        );
        tokio::time::advance(RETAIN + Duration::from_secs(1)).await;
        assert!(
            frame(&views, &mut host).get("queues").is_none(),
            "看到过空排队的不必再说一遍"
        );
        assert_eq!(views.board.lock().queues.len(), 0);
        let empty = serde_json::json!([{ "topic": topic("t"), "queue": [], "returned": [], "paused": null }]);
        assert_eq!(frame(&views, &mut window)["queues"], empty);
        assert!(frame(&views, &mut window).get("queues").is_none());
        // 刚订阅的窗口也得知是空的；主进程的第一帧不为没记着的话题多说什么。
        assert_eq!(
            frame(&views, &mut Cursor::new(Scope::Topics(vec![topic("t")])))["queues"],
            empty
        );
        assert!(frame(&views, &mut Cursor::new(Scope::Host))
            .get("queues")
            .is_none());
        // 话题又有了排队：版本不与订阅者记得的撞上。
        views.set_queue(&topic("t"), BUSY.into());
        assert_eq!(
            frame(&views, &mut host)["queues"][0]["queue"][0]["id"],
            "e1"
        );
        assert_eq!(
            frame(&views, &mut window)["queues"][0]["queue"][0]["id"],
            "e1"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_discarded_topic_leaves_nothing_and_old_marks_expire() {
        let views = Views::default();
        views.set_queue(&topic("t"), idle_queue(&topic("t")).into());
        views.set_queue(&topic("kept"), BUSY.into());
        views.removed(&topic("t"), &["m1".into()]);
        views.removed(&topic("old"), &["m2".into()]);
        tokio::time::advance(RETAIN + Duration::from_secs(1)).await;
        views.removed(&topic("t"), &["m3".into()]);
        frame(&views, &mut Cursor::new(Scope::Host));
        assert_eq!(views.board.lock().purged.len(), 2);
        views.retire(&topic("t"), true);
        {
            let board = views.board.lock();
            assert_eq!(
                (board.queues.len(), board.purged.len(), board.changes.len()),
                (1, 1, 0)
            );
        }
        // 还有排队（暂停着）的话题不因所有者退出而清掉。
        views.retire(&topic("kept"), false);
        tokio::time::advance(RETAIN_PURGED + Duration::from_secs(1)).await;
        frame(&views, &mut Cursor::new(Scope::Host));
        let board = views.board.lock();
        assert_eq!((board.queues.len(), board.purged.len()), (1, 0));
    }

    /// 回复存好的那一刻订阅的窗口：要么看到进行中的回复、随后在同一帧里拿到消息与结局，要么回复已结束、直接读历史。
    /// 不会只拿到结局而拿不到消息。
    #[tokio::test(start_paused = true)]
    async fn the_saved_message_and_the_ending_reach_subscribers_in_one_step() {
        let views = Views::default();
        let message =
            RawValue::from_string(r#"{"id":"r1","role":"assistant","content":"好"}"#.into())
                .unwrap();
        views.open("r1", &topic("t"), None, Default::default());
        views.apply("r1", vec![Event::Text("好".encode_utf16().collect())]);
        let mut early = Cursor::new(Scope::Topics(vec![topic("t")]));
        assert_eq!(
            frame(&views, &mut early)["turns"][0]["append"][0]["text"],
            "好"
        );
        let version = *views.subscribe().borrow();
        views.finish(
            "r1",
            &topic("t"),
            vec![upsert(&message, Some("u1"), Some(1))],
            Some("{}".into()),
            Phase::Completed,
            None,
        );
        assert_eq!(
            *views.subscribe().borrow(),
            version + 1,
            "一步，中间没有别人能看到的状态"
        );
        let last = frame(&views, &mut early);
        assert_eq!(
            (
                &last["changes"][0]["upsert"]["id"],
                &last["changes"][0]["ordinal"],
                &last["turns"][0]["phase"]
            ),
            (
                &serde_json::json!("r1"),
                &serde_json::json!(1),
                &serde_json::json!("completed")
            )
        );
        // 此后才订阅的：回复已结束，改动也算在历史里，什么都不必给。
        let late = frame(&views, &mut Cursor::new(Scope::Topics(vec![topic("t")])));
        assert!(late.get("turns").is_none() && late.get("changes").is_none());
        // 撤回同理：删掉提问与“已撤回”一起到。
        views.open("r2", &topic("t"), None, Default::default());
        frame(&views, &mut early);
        views.finish(
            "r2",
            &topic("t"),
            vec![removal(&["u2".into()])],
            None,
            Phase::Retracted,
            None,
        );
        let last = frame(&views, &mut early);
        assert_eq!(
            (&last["changes"][0]["remove"][0], &last["turns"][0]["phase"]),
            (&serde_json::json!("u2"), &serde_json::json!("retracted"))
        );
    }

    /// 没有任何订阅者来取帧，结束的回复与历史改动也会过期清掉。
    #[tokio::test(start_paused = true)]
    async fn nothing_piles_up_when_nobody_is_watching() {
        let views = Views::default();
        for n in 0..50 {
            let id = format!("r{n}");
            views.open(&id, &topic("t"), None, Default::default());
            views.apply(
                &id,
                vec![Event::Text("很长的正文".encode_utf16().collect())],
            );
            views.finish(
                &id,
                &topic("t"),
                vec![removal(&[id.clone()])],
                None,
                Phase::Completed,
                None,
            );
        }
        views.open("live", &topic("t"), None, Default::default());
        assert_eq!(views.held(), (51, 50));
        tokio::time::advance(RETAIN + Duration::from_secs(1)).await;
        views.sweep();
        assert_eq!(views.held(), (1, 0), "进行中的留着");
    }

    #[tokio::test(start_paused = true)]
    async fn the_sent_request_body_is_not_kept_for_the_whole_reply() {
        let views = Views::default();
        views.open("r1", &topic("t"), None, Default::default());
        views.set_sent("r1", r#"{"name":"砚","body":{"messages":[]}}"#.into());
        // 没有主进程来取之前一直留着。
        tokio::time::advance(RETAIN * 4).await;
        let mut host = Cursor::new(Scope::Host);
        assert_eq!(frame(&views, &mut host)["turns"][0]["sent"]["name"], "砚");
        // 取走之后短时间内重连的还能再拿到，窗口始终没有。
        tokio::time::advance(RETAIN / 2).await;
        assert_eq!(
            frame(&views, &mut Cursor::new(Scope::Host))["turns"][0]["sent"]["name"],
            "砚"
        );
        assert!(
            frame(&views, &mut Cursor::new(Scope::Topics(vec![topic("t")])))["turns"][0]
                .get("sent")
                .is_none()
        );
        tokio::time::advance(RETAIN).await;
        let late = frame(&views, &mut Cursor::new(Scope::Host));
        assert!(late["turns"][0]["id"] == "r1" && late["turns"][0].get("sent").is_none());
        assert!(views.board.lock().turns[0].1.sent.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn live_all_watches_active_topics_skips_sidechat_and_host_only_fields() {
        let views = Views::default();
        let t1 = topic("t1");
        let t2 = topic("t2");
        let side = topic("sidechat_1700000000000_deadbeef");

        // Pre-settled turn before subscription must NOT replay on first frame.
        views.open("old", &t1, None, Default::default());
        views.finish(
            "old",
            &t1,
            vec![],
            Some(r#"{"tokens":1}"#.into()),
            Phase::Completed,
            None,
        );

        // Active turns across normal + sidechat topics + host-only prepares/materials/sent.
        views.open("r1", &t1, None, Default::default());
        views.set_sent("r1", r#"{"name":"agent","body":{}}"#.into());
        views.apply("r1", vec![Event::Text("hi".encode_utf16().collect())]);
        views.open("rs", &side, None, Default::default());
        views.apply("rs", vec![Event::Text("secret".encode_utf16().collect())]);
        views.ask_prepare("p1", r#"{"id":"p1"}"#.into());
        views.ask_materials("m1", r#"{"id":"m1"}"#.into());

        let mut live = Cursor::new(Scope::LiveAll(None));
        let first = frame(&views, &mut live);
        assert_eq!(first["reset"], true);
        assert!(first.get("prepare").is_none() && first.get("materials").is_none());
        let turns = first["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0]["id"], "r1");
        assert!(turns[0].get("sent").is_none());
        assert!(turns[0].get("settled").is_none());

        // Subsequent turn on a brand-new topic t2 arrives automatically without re-subscribing,
        // while settled facts remain hidden and sidechat changes remain excluded.
        let msg = RawValue::from_string(r#"{"id":"r2","role":"assistant","content":"ok"}"#.into())
            .unwrap();
        views.open("r2", &t2, None, Default::default());
        views.apply("r2", vec![Event::Text("ok".encode_utf16().collect())]);
        views.finish(
            "r2",
            &t2,
            vec![upsert(&msg, None, Some(0))],
            Some(r#"{"tokens":2}"#.into()),
            Phase::Completed,
            None,
        );
        views.finish(
            "rs",
            &side,
            vec![upsert(&msg, None, Some(0))],
            None,
            Phase::Completed,
            None,
        );

        let next = frame(&views, &mut live);
        assert!(next.get("prepare").is_none() && next.get("materials").is_none());
        let next_turns = next["turns"].as_array().unwrap();
        assert_eq!(next_turns.len(), 1);
        assert_eq!(next_turns[0]["id"], "r2");
        assert_eq!(next_turns[0]["phase"], "completed");
        assert!(next_turns[0].get("settled").is_none());
        let next_changes = next["changes"].as_array().unwrap();
        assert_eq!(next_changes.len(), 1);
        assert_eq!(next_changes[0]["topic"]["topicId"], "t2");
    }

    #[test]
    fn host_round_usage_keeps_order_across_split_and_stays_hidden_from_windows() {
        use super::super::reply::Usage;
        let views = Views::default();
        views.open("r1", &topic("t"), None, Default::default());

        let u0 = Usage {
            input: Some(100.0),
            output: Some(20.0),
            total: 120.0,
            cached: Some(60.0),
            reasoning: Some(5.0),
        };
        let u1 = Usage {
            input: Some(250.0),
            output: Some(30.0),
            total: 280.0,
            cached: Some(180.0),
            reasoning: None,
        };

        // 仅 RoundUsage 不触发 Phase::Streaming
        views.apply(
            "r1",
            vec![Event::RoundUsage {
                round: 0,
                usage: u0.clone(),
            }],
        );
        assert_eq!(views.phase("r1"), Some(Phase::Waiting));

        // 文本工具循环路径：首轮正文 -> 首轮 usage 更新 -> 批次文本（同 Part::Text 内） -> 次轮 usage
        views.apply(
            "r1",
            vec![
                Event::Text("你好".encode_utf16().collect()),
                Event::RoundUsage {
                    round: 0,
                    usage: Usage {
                        output: Some(25.0),
                        total: 125.0,
                        ..u0
                    },
                },
                Event::Text("\n<<<[VCP_TOOL_BATCH_START:1]>>>".encode_utf16().collect()),
                Event::Calls(r#"[{"id":"c1"}]"#.into()),
                Event::RoundUsage {
                    round: 1,
                    usage: u1,
                },
            ],
        );

        // Turn.parts 未被 RoundUsage 切碎：仍是 [Text, Calls]
        assert_eq!(views.board.lock().turns[0].1.parts.len(), 2);

        // 窗口端完全不可见 host usage 与 offset
        let mut win = Cursor::new(Scope::Topics(vec![topic("t")]));
        let wf = frame(&views, &mut win);
        let w_append = wf["turns"][0]["append"].as_array().unwrap();
        assert_eq!(w_append.len(), 2);
        assert_eq!(w_append[0]["text"], "你好\n<<<[VCP_TOOL_BATCH_START:1]>>>");
        assert!(w_append[0].get("offset").is_none());
        assert!(w_append.iter().all(|item| item.get("usage").is_none()));

        // Host 端严格按 正文(offset=0) -> Round0 usage -> 批次文本(offset=2) -> Calls -> Round1 usage 顺序输出
        let mut host = Cursor::new(Scope::Host);
        let hf = frame(&views, &mut host);
        let h_append = hf["turns"][0]["append"].as_array().unwrap();
        assert_eq!(h_append.len(), 5);
        assert_eq!(
            (
                &h_append[0]["part"],
                &h_append[0]["offset"],
                &h_append[0]["text"]
            ),
            (&0.into(), &0.into(), &"你好".into())
        );
        assert_eq!(
            (
                &h_append[1]["round"],
                &h_append[1]["rev"],
                &h_append[1]["usage"]["outputTokens"],
                &h_append[1]["usage"]["cachedInputTokens"]
            ),
            (&0.into(), &2.into(), &25.into(), &60.into())
        );
        assert_eq!(
            (
                &h_append[2]["part"],
                &h_append[2]["offset"],
                &h_append[2]["text"]
            ),
            (
                &0.into(),
                &2.into(),
                &"\n<<<[VCP_TOOL_BATCH_START:1]>>>".into()
            )
        );
        assert!(h_append[3].get("calls").is_some());
        assert_eq!(
            (&h_append[4]["round"], &h_append[4]["usage"]["inputTokens"]),
            (&1.into(), &250.into())
        );

        // 无新事件时不再重复吐出 usage
        assert!(views.frame(&mut host).is_none());
    }

    #[test]
    fn settled_turn_flushes_trailing_host_usage_even_after_lone_high_surrogate() {
        use super::super::reply::Usage;
        let views = Views::default();
        views.open("r-sur", &topic("t"), None, Default::default());
        let u0 = Usage {
            input: Some(120.0),
            output: Some(15.0),
            total: 135.0,
            cached: None,
            reasoning: None,
        };
        let mut units: Vec<u16> = "你好".encode_utf16().collect();
        units.push(0xD83D); // 孤立高代理

        let mut host = Cursor::new(Scope::Host);
        views.apply(
            "r-sur",
            vec![
                Event::Text(units),
                Event::RoundUsage {
                    round: 0,
                    usage: u0,
                },
            ],
        );
        // 流式未结束前，末尾孤立高代理暂缓锚定在其后的 usage
        let streaming = frame(&views, &mut host);
        let s_append = streaming["turns"][0]["append"].as_array().unwrap();
        assert_eq!(s_append.len(), 1);
        assert_eq!(s_append[0]["text"], "你好");

        // 结束落定后，不得因孤立高代理永久阻塞末尾 HostUsage
        views.finish(
            "r-sur",
            &topic("t"),
            vec![],
            Some(r#"{"finishReason":"stop"}"#.into()),
            Phase::Completed,
            None,
        );
        let settled = frame(&views, &mut host);
        let f_append = settled["turns"][0]["append"].as_array().unwrap();
        assert_eq!(f_append.len(), 1);
        assert_eq!(
            (&f_append[0]["round"], &f_append[0]["usage"]["inputTokens"]),
            (&0.into(), &120.into())
        );
    }
}
