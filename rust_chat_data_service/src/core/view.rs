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
        Event,
    },
    store::topic_key,
};
use crate::domain::TopicKey;

/// 已结束的回复与历史改动再保留这么久，让暂时落后的订阅者取到；之后以历史为准。
const RETAIN: Duration = Duration::from_secs(30);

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
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed | Self::Retracted)
    }
}

enum Part {
    Text(JsStr),
    Reasoning(JsStr),
    Calls(String),
}

struct Turn {
    topic: TopicKey,
    key: String,
    phase: Phase,
    parts: Vec<Part>,
    draft: Option<String>,
    draft_revision: u64,
    error: Option<String>,
    /// 结束后的事实（JSON 对象），只给主进程。
    facts: Option<String>,
    /// 请求发出后将被这条回复换掉的消息标识（JSON 数组）。
    replaces: Option<String>,
    /// 请求发出时的事实（JSON 对象：署名与请求体），只给主进程；回复结束后不再保留。
    sent: Option<String>,
    /// 群聊：发言的成员。
    speaker: Option<String>,
    settled_at: Option<Instant>,
}

struct Change {
    serial: u64,
    key: String,
    topic: String,
    json: String,
    at: Instant,
}

struct Queue {
    topic: TopicKey,
    revision: u64,
    json: String,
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
    purged: HashMap<String, (u64, String)>,
}

#[derive(Default)]
struct Seen {
    phase: Option<Phase>,
    part: usize,
    offset: usize,
    draft: u64,
    sent: bool,
}

pub enum Scope {
    Topics(Vec<TopicKey>),
    /// 主进程：所有话题，另加待组装的请求。
    Host,
}

pub struct Cursor {
    started: bool,
    host: bool,
    topics: Vec<String>,
    changes: u64,
    prepares: u64,
    queues: HashMap<String, u64>,
    seen: HashMap<String, Seen>,
    activity: Option<String>,
}

impl Cursor {
    pub fn new(scope: Scope) -> Self {
        let (host, topics) = match scope {
            Scope::Topics(topics) => (false, topics.iter().map(topic_key).collect()),
            Scope::Host => (true, vec![]),
        };
        Self {
            started: false,
            host,
            topics,
            changes: 0,
            prepares: 0,
            queues: HashMap::new(),
            seen: HashMap::new(),
            activity: None,
        }
    }

    fn watches(&self, key: &str) -> bool {
        self.host || self.topics.iter().any(|topic| topic == key)
    }
}

pub struct Views {
    board: Mutex<Board>,
    changed: watch::Sender<u64>,
}

impl Default for Views {
    fn default() -> Self {
        Self { board: Mutex::default(), changed: watch::Sender::new(0) }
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

    pub fn open(&self, id: &str, topic: &TopicKey, speaker: Option<&str>) {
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
                    draft: None,
                    draft_revision: 0,
                    error: None,
                    facts: None,
                    replaces: None,
                    sent: None,
                    speaker: speaker.map(str::to_owned),
                    settled_at: None,
                },
            ));
        });
    }

    #[cfg(test)]
    pub fn phase(&self, id: &str) -> Option<Phase> {
        self.board.lock().turns.iter().find(|(open, _)| open == id).map(|(_, turn)| turn.phase)
    }

    pub fn set_phase(&self, id: &str, phase: Phase, error: Option<String>) {
        self.turn(id, |turn| {
            turn.phase = phase;
            turn.error = error;
            turn.settled_at = phase.settled().then(Instant::now);
            if phase.settled() {
                turn.sent = None;
            }
        });
    }

    fn turn(&self, id: &str, change: impl FnOnce(&mut Turn)) {
        self.update(|board| {
            if let Some((_, turn)) = board.turns.iter_mut().find(|(open, _)| open == id) {
                change(turn);
            }
        });
    }

    /// 历史新增或替换了一条消息。
    pub fn upserted(&self, topic: &TopicKey, message: &RawValue, after: Option<&str>) {
        let after = serde_json::to_string(&after).unwrap_or_default();
        self.change(topic, format!("{{\"upsert\":{},\"after\":{after}}}", message.get()));
    }

    /// 回复结束后的事实，随结束的那一帧交给主进程。
    pub fn set_facts(&self, id: &str, facts: String) {
        self.turn(id, |turn| turn.facts = Some(facts));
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
        self.change(topic, format!("{{\"remove\":{}}}", serde_json::to_string(ids).unwrap_or_default()));
    }

    /// 历史被整体替换：订阅者重读。
    pub fn replaced(&self, topic: &TopicKey) {
        self.change(topic, "{\"reread\":true}".to_owned());
    }

    fn change(&self, topic: &TopicKey, change: String) {
        let topic_json = serde_json::to_string(topic).unwrap_or_default();
        self.update(|board| {
            board.serial += 1;
            board.changes.push(Change {
                serial: board.serial,
                key: topic_key(topic),
                json: format!("{{\"topic\":{topic_json},{}", &change[1..]),
                topic: topic_json,
                at: Instant::now(),
            });
        });
    }

    pub fn set_queue(&self, topic: &TopicKey, json: String) {
        self.update(|board| {
            let queue = board.queues.entry(topic_key(topic)).or_insert_with(|| Queue {
                topic: topic.clone(),
                revision: 0,
                json: String::new(),
            });
            if queue.json != json {
                queue.revision += 1;
                queue.json = json;
            }
        });
    }

    /// 请主进程组装这条回复的请求。
    pub fn ask_prepare(&self, id: &str, json: String) {
        self.update(|board| {
            board.serial += 1;
            board.prepares.push(Prepare { serial: board.serial, id: id.to_owned(), json, materials: false });
        });
    }

    /// 向主进程要这条回复的组装材料。同一条回复再问时取代上一次。
    pub fn ask_materials(&self, id: &str, json: String) {
        self.update(|board| {
            board.serial += 1;
            board.prepares.retain(|prepare| !(prepare.materials && prepare.id == id));
            board.prepares.push(Prepare { serial: board.serial, id: id.to_owned(), json, materials: true });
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
            turn.phase = Phase::Streaming;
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
                    Event::Calls(calls) => turn.parts.push(Part::Calls(calls)),
                    Event::Draft(draft) => {
                        turn.draft = draft;
                        turn.draft_revision += 1;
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
            .filter(|change| change.serial > cursor.changes && cursor.watches(&change.key))
            .map(|change| change.json.as_str())
            .collect();
        if !changes.is_empty() {
            fields.push(format!("\"changes\":[{}]", changes.join(",")));
        }
        let mut reread = vec![];
        for (key, (serial, topic)) in &board.purged {
            if !first && *serial > cursor.changes && cursor.watches(key) {
                reread.push(topic.as_str());
            }
        }
        if !reread.is_empty() {
            fields.push(format!("\"reread\":[{}]", reread.join(",")));
        }
        cursor.changes = board.serial;

        let mut queues = vec![];
        for (key, queue) in &board.queues {
            if cursor.watches(key) && cursor.queues.get(key) != Some(&queue.revision) {
                cursor.queues.insert(key.clone(), queue.revision);
                let topic = serde_json::to_string(&queue.topic).unwrap_or_default();
                queues.push(format!("{{\"topic\":{topic},{}", &queue.json[1..]));
            }
        }
        if !queues.is_empty() {
            fields.push(format!("\"queues\":[{}]", queues.join(",")));
        }

        let mut turns = vec![];
        for (id, turn) in &board.turns {
            if !cursor.watches(&turn.key) {
                continue;
            }
            if first && !cursor.host && turn.phase.settled() {
                // 结果已在历史里，窗口不必再看一遍。
                let seen = Seen { phase: Some(turn.phase), part: usize::MAX, offset: 0, draft: turn.draft_revision, sent: true };
                cursor.seen.insert(id.clone(), seen);
                continue;
            }
            if let Some(frame) = turn.frame(id, cursor.seen.entry(id.clone()).or_default(), cursor.host) {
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
            let fresh = board.prepares.iter().filter(|prepare| prepare.serial > cursor.prepares);
            let (materials, prepares): (Vec<_>, Vec<_>) = fresh.partition(|prepare| prepare.materials);
            for (name, asks) in [("prepare", prepares), ("materials", materials)] {
                if !asks.is_empty() {
                    let asks: Vec<_> = asks.iter().map(|ask| ask.json.as_str()).collect();
                    fields.push(format!("\"{name}\":[{}]", asks.join(",")));
                }
            }
            cursor.prepares = board.serial;
        }

        let activity = board.activity();
        if cursor.activity.as_ref() != Some(&activity) {
            fields.push(format!("\"activity\":{activity}"));
            cursor.activity = Some(activity);
        }
        (!fields.is_empty()).then(|| format!("{{{}}}", fields.join(",")))
    }
}

impl Board {
    fn purge(&mut self) {
        self.turns.retain(|(_, turn)| turn.settled_at.is_none_or(|at| at.elapsed() < RETAIN));
        let expired = self.changes.iter().take_while(|change| change.at.elapsed() >= RETAIN).count();
        for change in self.changes.drain(..expired) {
            self.purged.insert(change.key, (change.serial, change.topic));
        }
    }

    /// 所有进行中的回复，供侧栏等只关心状态的界面使用。
    fn activity(&self) -> String {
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
            .filter(|(_, turn)| !turn.phase.settled())
            .map(|(id, turn)| Item { id, topic: &turn.topic, speaker: turn.speaker.as_deref(), phase: turn.phase })
            .collect();
        serde_json::to_string(&items).unwrap_or_else(|_| "[]".into())
    }
}

impl Turn {
    fn frame(&self, id: &str, seen: &mut Seen, host: bool) -> Option<String> {
        let mut out = format!("{{\"id\":{}", quote(id));
        let empty = out.len();
        if seen.phase.is_none() {
            out.push_str(",\"topic\":");
            out.push_str(&serde_json::to_string(&self.topic).unwrap_or_default());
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
        }
        self.append(&mut out, seen);
        if seen.draft != self.draft_revision {
            seen.draft = self.draft_revision;
            out.push_str(",\"draft\":");
            out.push_str(self.draft.as_deref().unwrap_or("null"));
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
        }
        (out.len() > empty).then(|| out + "}")
    }

    fn append(&self, out: &mut String, seen: &mut Seen) {
        let mut items = Vec::new();
        while let Some(part) = self.parts.get(seen.part) {
            let last = seen.part + 1 == self.parts.len();
            let (kind, text) = match part {
                Part::Text(text) => ("text", text),
                Part::Reasoning(text) => ("reasoning", text),
                Part::Calls(calls) => {
                    // offset 1 表示这一批已送出。
                    if seen.offset == 0 {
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
            }
            if end > seen.offset {
                let mut item = format!("{{\"part\":{},\"{kind}\":", seen.part);
                write_str(&mut item, &text[seen.offset..end]);
                item.push('}');
                items.push(item);
                seen.offset = end;
            }
            if last {
                break;
            }
            seen.part += 1;
            seen.offset = 0;
        }
        if !items.is_empty() {
            out.push_str(",\"append\":[");
            out.push_str(&items.join(","));
            out.push(']');
        }
    }
}

fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_default()
}
