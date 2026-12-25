//! 视图投影：每条回复一份累积内容，每个订阅者一个游标。
//!
//! 不排队、不广播分片。订阅者来取时，把游标之后的内容合成一帧；取得慢就自然合并，
//! 没有人看的话题不产生任何帧。新订阅者的游标为零，第一帧就是完整快照。

use std::{collections::HashMap, sync::Arc, time::Duration};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::{sync::watch, time::Instant};

use super::reply::{
    js::{write_str, JsStr},
    Event,
};
use crate::{domain::TopicKey, error::ServiceError};

/// 回复落盘后视图再保留这么久，让暂时落后的订阅者取到结果；之后以历史为准。
const RETAIN: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// 用户消息已保存，正在等待响应。
    Waiting,
    Streaming,
    Saving,
    Completed,
    Cancelled,
    Failed,
    /// 回复已结束但没能写入历史；内容仍在核心与恢复日志里。
    Unsaved,
}

impl Phase {
    pub fn settled(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed)
    }
}

enum Part {
    Text(JsStr),
    Reasoning(JsStr),
    Calls(String),
}

struct Turn {
    topic: TopicKey,
    phase: Phase,
    parts: Vec<Part>,
    draft: Option<String>,
    draft_revision: u64,
    /// 本次事务写入历史的消息，按写入顺序；最后一条可能是回复本身。
    messages: Vec<Box<RawValue>>,
    error: Option<String>,
    settled_at: Option<Instant>,
}

#[derive(Default)]
struct Seen {
    phase: Option<Phase>,
    part: usize,
    offset: usize,
    draft: u64,
    messages: usize,
}

#[derive(Default)]
pub struct Cursor {
    started: bool,
    topics: Vec<TopicKey>,
    seen: HashMap<String, Seen>,
    activity: Option<String>,
}

impl Cursor {
    pub fn new(topics: Vec<TopicKey>) -> Self {
        Self { topics, ..Self::default() }
    }
}

pub struct Views {
    turns: Mutex<Vec<(String, Turn)>>,
    changed: watch::Sender<u64>,
}

impl Default for Views {
    fn default() -> Self {
        Self { turns: Mutex::default(), changed: watch::Sender::new(0) }
    }
}

impl Views {
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// 占用话题。同一话题同时只有一个事务。
    pub fn open(&self, id: &str, topic: &TopicKey) -> Result<(), ServiceError> {
        let mut turns = self.turns.lock();
        purge(&mut turns);
        if turns.iter().any(|(open, _)| open == id) {
            return Err(ServiceError::Conflict("该回复已经开始".into()));
        }
        if turns.iter().any(|(_, turn)| turn.topic == *topic && !turn.phase.settled()) {
            return Err(ServiceError::Conflict("该话题正在回复".into()));
        }
        // 同一话题的下一次事务开始后，上一次的视图不再有意义。
        turns.retain(|(_, turn)| turn.topic != *topic);
        turns.push((
            id.to_owned(),
            Turn {
                topic: topic.clone(),
                phase: Phase::Waiting,
                parts: vec![],
                draft: None,
                draft_revision: 0,
                messages: vec![],
                error: None,
                settled_at: None,
            },
        ));
        drop(turns);
        self.notify();
        Ok(())
    }

    /// 事务没有产生任何历史改动就失败，撤销占用。
    pub fn close(&self, id: &str) {
        self.turns.lock().retain(|(open, _)| open != id);
        self.notify();
    }

    pub fn phase(&self, id: &str) -> Option<Phase> {
        self.turns.lock().iter().find(|(open, _)| open == id).map(|(_, turn)| turn.phase)
    }

    /// 该话题里写入失败、等待补存的回复。
    pub fn unsaved(&self, topic: &TopicKey) -> Option<String> {
        self.turns.lock().iter().find(|(_, t)| t.topic == *topic && t.phase == Phase::Unsaved).map(|(id, _)| id.clone())
    }

    pub fn set_phase(&self, id: &str, phase: Phase, error: Option<String>) {
        self.update(id, |turn| {
            turn.phase = phase;
            turn.error = error;
            turn.settled_at = phase.settled().then(Instant::now);
        });
    }

    pub fn push_message(&self, id: &str, message: Box<RawValue>) {
        self.update(id, |turn| turn.messages.push(message));
    }

    pub fn apply(&self, id: &str, events: Vec<Event>) {
        if events.is_empty() {
            return;
        }
        self.update(id, |turn| {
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

    fn update(&self, id: &str, change: impl FnOnce(&mut Turn)) {
        if let Some((_, turn)) = self.turns.lock().iter_mut().find(|(open, _)| open == id) {
            change(turn);
        }
        self.notify();
    }

    fn notify(&self) {
        self.changed.send_modify(|version| *version += 1);
    }

    /// 游标之后的内容；没有新内容时返回 None。
    pub fn frame(&self, cursor: &mut Cursor) -> Option<String> {
        let mut turns = self.turns.lock();
        purge(&mut turns);
        let mut out = Vec::new();
        for (id, turn) in turns.iter().filter(|(_, turn)| cursor.topics.contains(&turn.topic)) {
            if let Some(frame) = turn.frame(id, cursor.seen.entry(id.clone()).or_default()) {
                out.push(frame);
            }
        }
        // 视图已经清除而订阅者还没看到结局：让窗口改读历史。
        cursor.seen.retain(|id, seen| {
            let alive = turns.iter().any(|(open, _)| open == id);
            if !alive && !seen.phase.is_some_and(Phase::settled) {
                out.push(format!("{{\"id\":{},\"gone\":true}}", quote(id)));
            }
            alive
        });
        let activity = activity(&turns);
        drop(turns);

        let mut frame = String::from("{");
        if !cursor.started {
            frame.push_str("\"reset\":true,");
        }
        frame.push_str("\"turns\":[");
        frame.push_str(&out.join(","));
        frame.push(']');
        let moved = cursor.activity.as_ref() != Some(&activity);
        if moved {
            frame.push_str(",\"activity\":");
            frame.push_str(&activity);
            cursor.activity = Some(activity);
        }
        frame.push('}');
        let first = !std::mem::replace(&mut cursor.started, true);
        (first || moved || !out.is_empty()).then_some(frame)
    }
}

impl Turn {
    fn frame(&self, id: &str, seen: &mut Seen) -> Option<String> {
        let mut out = format!("{{\"id\":{}", quote(id));
        let empty = out.len();
        if seen.phase.is_none() {
            out.push_str(",\"topic\":");
            out.push_str(&serde_json::to_string(&self.topic).unwrap_or_default());
        }
        self.append(&mut out, seen);
        if seen.draft != self.draft_revision {
            seen.draft = self.draft_revision;
            out.push_str(",\"draft\":");
            out.push_str(self.draft.as_deref().unwrap_or("null"));
        }
        if seen.messages < self.messages.len() {
            out.push_str(",\"messages\":[");
            let messages: Vec<_> = self.messages[seen.messages..].iter().map(|message| message.get()).collect();
            out.push_str(&messages.join(","));
            out.push(']');
            seen.messages = self.messages.len();
        }
        if seen.phase != Some(self.phase) {
            seen.phase = Some(self.phase);
            out.push_str(",\"phase\":");
            out.push_str(&serde_json::to_string(&self.phase).unwrap_or_default());
            if let Some(error) = &self.error {
                out.push_str(",\"error\":");
                out.push_str(&quote(error));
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
            if last && !self.phase.settled() && text.last().is_some_and(|c| (0xd800..0xdc00).contains(c)) {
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

fn purge(turns: &mut Vec<(String, Turn)>) {
    turns.retain(|(_, turn)| turn.settled_at.is_none_or(|at| at.elapsed() < RETAIN));
}

/// 所有进行中的回复，供侧栏等只关心状态的界面使用。
fn activity(turns: &[(String, Turn)]) -> String {
    #[derive(Serialize)]
    struct Item<'a> {
        id: &'a str,
        topic: &'a TopicKey,
        phase: Phase,
    }
    let items: Vec<_> = turns
        .iter()
        .filter(|(_, turn)| !turn.phase.settled())
        .map(|(id, turn)| Item { id, topic: &turn.topic, phase: turn.phase })
        .collect();
    serde_json::to_string(&items).unwrap_or_else(|_| "[]".into())
}

fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_default()
}

pub type SharedViews = Arc<Views>;
