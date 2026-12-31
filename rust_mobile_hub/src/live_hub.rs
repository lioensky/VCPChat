use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;
use vcp_hub_contract::{
    dto::{HubOwnerType, HubTopicKey},
    projector::HubMessage,
    rules::is_sidechat_topic_id,
};

use crate::cds::{
    turn_projector::{is_settled_phase, is_terminal_or_unsaved_phase, ProjectedTurnState},
    wire::CdsViewTurn,
};

const MAX_LIVE_CLIENT_QUEUE: usize = 256;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveTurnSnapshotRef<'a> {
    topic: &'a HubTopicKey,
    reply_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speaker: Option<&'a str>,
    phase: &'a str,
    seq: u64,
    content: &'a str,
}

impl<'a> From<&'a ProjectedTurnState> for LiveTurnSnapshotRef<'a> {
    fn from(turn: &'a ProjectedTurnState) -> Self {
        Self {
            topic: &turn.topic,
            reply_id: &turn.reply_id,
            entry_id: turn.entry_id.as_deref(),
            question_id: turn.question_id.as_deref(),
            speaker: turn.speaker.as_deref(),
            phase: &turn.phase,
            seq: turn.seq,
            content: &turn.committed_content,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRoundEntry {
    pub topic: HubTopicKey,
    pub round: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityItem {
    pub owner_type: HubOwnerType,
    pub owner_id: String,
    pub topic_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    pub phase: String,
}

#[derive(Debug, Clone)]
pub struct LiveSseFrame {
    pub event: &'static str,
    pub data: Arc<str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotPayload<'a> {
    cds_ready: bool,
    active_turns: &'a [LiveTurnSnapshotRef<'a>],
    active_rounds: &'a [LiveRoundEntry],
    activity: &'a [ActivityItem],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnDeltaPayload<'a> {
    topic: &'a HubTopicKey,
    reply_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    speaker: Option<&'a str>,
    seq: u64,
    delta: &'a str,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnEndWatermark {
    pub hub_epoch: Option<String>,
    pub history_reset_seq: Option<u64>,
    pub topic_seq: Option<u64>,
    pub remote_msg_count: Option<i64>,
}

#[cfg(test)]
pub struct TurnEndEvent<'a> {
    pub topic: &'a HubTopicKey,
    pub reply_id: &'a str,
    pub entry_id: Option<&'a str>,
    pub question_id: Option<&'a str>,
    pub speaker: Option<&'a str>,
    pub phase: &'a str,
    pub error: Option<&'a str>,
    pub message: Option<&'a HubMessage>,
    pub watermark: TurnEndWatermark,
    pub remove_live: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnEndPayload<'a> {
    topic: &'a HubTopicKey,
    reply_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speaker: Option<&'a str>,
    phase: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'a HubMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hub_epoch: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    history_reset_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    topic_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_msg_count: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupRoundPayload<'a> {
    topic: &'a HubTopicKey,
    round: Option<&'a Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivityPayload<'a> {
    items: &'a [ActivityItem],
}

#[derive(Default)]
struct SubscriberQueueState {
    frames: VecDeque<LiveSseFrame>,
    needs_snapshot: bool,
}

struct SubscriberQueue {
    state: Mutex<SubscriberQueueState>,
    notify: Notify,
}

impl SubscriberQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(SubscriberQueueState::default()),
            notify: Notify::new(),
        }
    }

    fn push_event(&self, frame: LiveSseFrame) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.needs_snapshot {
            return;
        }
        if guard.frames.len() >= MAX_LIVE_CLIENT_QUEUE {
            guard.frames.clear();
            guard.needs_snapshot = true;
            drop(guard);
            self.notify.notify_one();
            return;
        }
        guard.frames.push_back(frame);
        drop(guard);
        self.notify.notify_one();
    }

    fn replace_with_snapshot(&self, frame: LiveSseFrame) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.frames.clear();
        guard.needs_snapshot = false;
        guard.frames.push_back(frame);
        drop(guard);
        self.notify.notify_one();
    }

    fn pop_next_or_flag_resync(&self) -> Result<Option<LiveSseFrame>, ()> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.needs_snapshot {
            return Err(());
        }
        Ok(guard.frames.pop_front())
    }
}

#[derive(Default)]
struct LiveHubInner {
    /// Whether CDS endpoint is configured & reachable (set by CdsProxy supervisor).
    cds_available: bool,
    /// Whether the persistent `Scope::LiveAll` view has delivered its authoritative initial reset.
    view_synced: bool,
    /// Single authoritative buffer for active streaming turns (eliminates duplicate text copies).
    active_turns: HashMap<String, ProjectedTurnState>,
    active_rounds: HashMap<HubTopicKey, Value>,
    activity: Vec<ActivityItem>,
    subscribers: HashMap<u64, Arc<SubscriberQueue>>,
}

impl LiveHubInner {
    fn build_snapshot_frame(&self) -> Option<LiveSseFrame> {
        let mut turns: Vec<LiveTurnSnapshotRef<'_>> = self
            .active_turns
            .values()
            .map(LiveTurnSnapshotRef::from)
            .collect();
        turns.sort_by(|a, b| a.reply_id.cmp(b.reply_id));

        let mut rounds: Vec<LiveRoundEntry> = self
            .active_rounds
            .iter()
            .map(|(topic, round)| LiveRoundEntry {
                topic: topic.clone(),
                round: round.clone(),
            })
            .collect();
        rounds.sort_by(|a, b| {
            (
                a.topic.owner_type.as_str(),
                a.topic.owner_id.as_str(),
                a.topic.topic_id.as_str(),
            )
                .cmp(&(
                    b.topic.owner_type.as_str(),
                    b.topic.owner_id.as_str(),
                    b.topic.topic_id.as_str(),
                ))
        });

        let payload = SnapshotPayload {
            cds_ready: self.cds_available && self.view_synced,
            active_turns: &turns,
            active_rounds: &rounds,
            activity: &self.activity,
        };
        serde_json::to_string(&payload)
            .ok()
            .map(|data| LiveSseFrame {
                event: "snapshot",
                data: Arc::from(data),
            })
    }

    fn broadcast_to(subscribers: &HashMap<u64, Arc<SubscriberQueue>>, frame: LiveSseFrame) {
        for queue in subscribers.values() {
            queue.push_event(frame.clone());
        }
    }

    fn broadcast_event(&self, frame: LiveSseFrame) {
        Self::broadcast_to(&self.subscribers, frame);
    }

    fn broadcast_snapshot(&self) {
        let Some(frame) = self.build_snapshot_frame() else {
            return;
        };
        for queue in self.subscribers.values() {
            queue.replace_with_snapshot(frame.clone());
        }
    }
}

fn serialize_turn_start(state: &ProjectedTurnState) -> Option<LiveSseFrame> {
    serde_json::to_string(&LiveTurnSnapshotRef::from(state))
        .ok()
        .map(|data| LiveSseFrame {
            event: "turn_start",
            data: Arc::from(data),
        })
}

#[allow(clippy::too_many_arguments)]
fn serialize_turn_end(
    topic: &HubTopicKey,
    reply_id: &str,
    entry_id: Option<&str>,
    question_id: Option<&str>,
    speaker: Option<&str>,
    phase: &str,
    error: Option<&str>,
    message: Option<&HubMessage>,
    watermark: &TurnEndWatermark,
) -> Option<LiveSseFrame> {
    serde_json::to_string(&TurnEndPayload {
        topic,
        reply_id,
        entry_id,
        question_id,
        speaker,
        phase,
        error,
        message,
        hub_epoch: watermark.hub_epoch.as_deref().filter(|s| !s.is_empty()),
        history_reset_seq: watermark.history_reset_seq,
        topic_seq: watermark.topic_seq,
        remote_msg_count: watermark.remote_msg_count,
    })
    .ok()
    .map(|data| LiveSseFrame {
        event: "turn_end",
        data: Arc::from(data),
    })
}

#[derive(Clone)]
pub struct LiveHub {
    inner: Arc<Mutex<LiveHubInner>>,
    subscriber_count_tx: Arc<watch::Sender<usize>>,
    next_id: Arc<AtomicU64>,
    shutdown: CancellationToken,
}

impl LiveHub {
    pub fn new(shutdown: CancellationToken) -> Self {
        let (subscriber_count_tx, _rx) = watch::channel(0usize);
        Self {
            inner: Arc::new(Mutex::new(LiveHubInner::default())),
            subscriber_count_tx: Arc::new(subscriber_count_tx),
            next_id: Arc::new(AtomicU64::new(1)),
            shutdown,
        }
    }

    pub fn subscribe_subscriber_count(&self) -> watch::Receiver<usize> {
        self.subscriber_count_tx.subscribe()
    }

    pub fn subscriber_count(&self) -> usize {
        *self.subscriber_count_tx.borrow()
    }

    /// Marks whether the upstream CDS endpoint is configured/available.
    /// When switching to a new endpoint, resets `view_synced` so subscribers wait for
    /// the new endpoint's authoritative `reset: true` snapshot without flashing `cdsReady: false`.
    pub fn set_cds_available(&self, available: bool) {
        if !available {
            self.on_cds_unavailable();
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.cds_available = true;
        inner.view_synced = false;
        inner.active_turns.clear();
        inner.active_rounds.clear();
        inner.activity.clear();
    }

    /// Clears local view mirror when `/v1/chat/view` suspends at zero subscribers or
    /// transiently disconnects while CDS itself remains configured/available.
    /// Deliberately keeps `cds_available` untouched and avoids broadcasting a spurious
    /// `cdsReady: false` snapshot that would conflict with `/ws-hub` and `/hub/info`.
    pub fn clear_view_synced(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.view_synced = false;
        inner.active_turns.clear();
        inner.active_rounds.clear();
        inner.activity.clear();
    }

    /// Transient `/v1/chat/view` stream disconnect handler (distinct from full CDS unavailability).
    pub fn on_view_disconnected(&self) {
        self.clear_view_synced();
    }

    /// Atomically replaces all live state from a CDS `Scope::LiveAll` `reset: true` frame
    /// and pushes an authoritative `snapshot` to every active SSE subscriber.
    pub(crate) fn apply_cds_reset(
        &self,
        active_turns: Vec<ProjectedTurnState>,
        active_rounds: Vec<LiveRoundEntry>,
        activity: Vec<ActivityItem>,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.cds_available = true;
        inner.view_synced = true;
        inner.active_turns.clear();
        for turn in active_turns {
            inner.active_turns.insert(turn.reply_id.clone(), turn);
        }
        inner.active_rounds.clear();
        for entry in active_rounds {
            inner.active_rounds.insert(entry.topic, entry.round);
        }
        inner.activity = activity;
        inner.broadcast_snapshot();
    }

    /// Marks CDS unavailable, clears all active live state, and notifies connected SSE clients.
    pub fn on_cds_unavailable(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let had_state = inner.cds_available
            || inner.view_synced
            || !inner.active_turns.is_empty()
            || !inner.active_rounds.is_empty()
            || !inner.activity.is_empty();
        inner.cds_available = false;
        inner.view_synced = false;
        inner.active_turns.clear();
        inner.active_rounds.clear();
        inner.activity.clear();
        if had_state {
            inner.broadcast_snapshot();
        }
    }

    /// Looks up the `HubTopicKey` of a tracked active turn without cloning its streaming body.
    pub(crate) fn turn_topic(&self, reply_id: &str) -> Option<HubTopicKey> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_turns
            .get(reply_id)
            .map(|t| t.topic.clone())
    }

    /// Applies a single `/v1/chat/view` turn update directly onto the unified `LiveHubInner`
    /// active turn table (zero duplicate full-text buffer).
    pub(crate) fn apply_view_turn(
        &self,
        turn: &CdsViewTurn,
        projected_msg: Option<&HubMessage>,
        removes_by_topic: &HashMap<HubTopicKey, Vec<String>>,
        watermark: TurnEndWatermark,
    ) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let inner = &mut *guard;

        if turn.gone {
            if let Some(prev) = inner.active_turns.remove(&turn.id) {
                if let Some(frame) = serialize_turn_end(
                    &prev.topic,
                    &prev.reply_id,
                    prev.entry_id.as_deref(),
                    prev.question_id.as_deref(),
                    prev.speaker.as_deref(),
                    "gone",
                    None,
                    None,
                    &watermark,
                ) {
                    LiveHubInner::broadcast_to(&inner.subscribers, frame);
                }
            }
            return;
        }

        if !inner.active_turns.contains_key(&turn.id) {
            let Some(topic) = turn.topic.clone() else {
                return;
            };
            if is_sidechat_topic_id(&topic.topic_id) {
                return;
            }
            let phase = turn.phase.clone().unwrap_or_else(|| "waiting".to_string());
            let terminal = is_terminal_or_unsaved_phase(&phase);
            let is_retracted = phase == "retracted";
            let mut state = ProjectedTurnState::new(
                topic,
                turn.id.clone(),
                turn.entry_id.clone(),
                turn.question_id.clone(),
                turn.speaker.clone(),
                phase.clone(),
            );
            if is_retracted && state.question_id.is_none() {
                if let Some(removed) = removes_by_topic.get(&state.topic) {
                    if removed.len() == 1 {
                        state.question_id = Some(removed[0].clone());
                    }
                }
            }
            if !is_retracted {
                state.apply_append(&turn.append, terminal);
            }

            if terminal {
                let effective_msg = if is_retracted { None } else { projected_msg };
                if !is_retracted && !state.committed_content.is_empty() && effective_msg.is_none() {
                    if let Some(start_frame) = serialize_turn_start(&state) {
                        LiveHubInner::broadcast_to(&inner.subscribers, start_frame);
                    }
                }
                let settled = is_settled_phase(&phase);
                if let Some(end_frame) = serialize_turn_end(
                    &state.topic,
                    &state.reply_id,
                    state.entry_id.as_deref(),
                    state.question_id.as_deref(),
                    state.speaker.as_deref(),
                    &phase,
                    turn.error.as_deref(),
                    effective_msg,
                    &watermark,
                ) {
                    LiveHubInner::broadcast_to(&inner.subscribers, end_frame);
                }
                if !settled {
                    state.unsaved_emitted = true;
                    inner.active_turns.insert(turn.id.clone(), state);
                }
            } else {
                if let Some(start_frame) = serialize_turn_start(&state) {
                    LiveHubInner::broadcast_to(&inner.subscribers, start_frame);
                }
                inner.active_turns.insert(turn.id.clone(), state);
            }
            return;
        }

        let (settled, end_frame) = {
            let Some(state) = inner.active_turns.get_mut(&turn.id) else {
                return;
            };
            let prev_phase = state.phase.clone();
            if let Some(ref phase) = turn.phase {
                state.phase.clone_from(phase);
            }
            if state.entry_id.is_none() {
                state.entry_id.clone_from(&turn.entry_id);
            }
            if state.question_id.is_none() {
                state.question_id.clone_from(&turn.question_id);
            }
            let current_phase = state.phase.clone();
            let terminal = is_terminal_or_unsaved_phase(&current_phase);
            let is_retracted = current_phase == "retracted";
            if is_retracted && state.question_id.is_none() {
                if let Some(removed) = removes_by_topic.get(&state.topic) {
                    if removed.len() == 1 {
                        state.question_id = Some(removed[0].clone());
                    }
                }
            }

            let delta = if is_retracted {
                String::new()
            } else {
                state.apply_append(&turn.append, terminal)
            };

            if !delta.is_empty() {
                if let Ok(data) = serde_json::to_string(&TurnDeltaPayload {
                    topic: &state.topic,
                    reply_id: &state.reply_id,
                    speaker: state.speaker.as_deref(),
                    seq: state.seq,
                    delta: &delta,
                }) {
                    LiveHubInner::broadcast_to(
                        &inner.subscribers,
                        LiveSseFrame {
                            event: "turn_delta",
                            data: Arc::from(data),
                        },
                    );
                }
            } else if !terminal && prev_phase == "waiting" && current_phase == "streaming" {
                if let Some(start_frame) = serialize_turn_start(state) {
                    LiveHubInner::broadcast_to(&inner.subscribers, start_frame);
                }
            }

            if terminal {
                let settled = is_settled_phase(&current_phase);
                let should_emit_end = settled || !state.unsaved_emitted;
                if !settled {
                    state.unsaved_emitted = true;
                }
                let effective_msg = if is_retracted { None } else { projected_msg };
                let end_frame = should_emit_end
                    .then(|| {
                        serialize_turn_end(
                            &state.topic,
                            &state.reply_id,
                            state.entry_id.as_deref(),
                            state.question_id.as_deref(),
                            state.speaker.as_deref(),
                            &current_phase,
                            turn.error.as_deref(),
                            effective_msg,
                            &watermark,
                        )
                    })
                    .flatten();
                (settled, end_frame)
            } else {
                (false, None)
            }
        };

        if settled {
            inner.active_turns.remove(&turn.id);
        }
        if let Some(frame) = end_frame {
            LiveHubInner::broadcast_to(&inner.subscribers, frame);
        }
    }

    /// Cleans up any residual active/unsaved turn whose `reply_id` or `question_id`
    /// was explicitly removed via `changes[].remove` without an accompanying settled turn entry.
    pub(crate) fn retract_removed_turns(
        &self,
        removes_by_topic: &HashMap<HubTopicKey, Vec<String>>,
        watermark: &TurnEndWatermark,
    ) {
        if removes_by_topic.is_empty() {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let matched_ids: Vec<String> = inner
            .active_turns
            .iter()
            .filter_map(|(reply_id, state)| {
                let removed = removes_by_topic.get(&state.topic)?;
                let hit = removed
                    .iter()
                    .any(|id| id == reply_id || state.question_id.as_deref() == Some(id.as_str()));
                hit.then(|| reply_id.clone())
            })
            .collect();

        for reply_id in matched_ids {
            if let Some(prev) = inner.active_turns.remove(&reply_id) {
                if let Some(frame) = serialize_turn_end(
                    &prev.topic,
                    &prev.reply_id,
                    prev.entry_id.as_deref(),
                    prev.question_id.as_deref(),
                    prev.speaker.as_deref(),
                    "retracted",
                    None,
                    None,
                    watermark,
                ) {
                    inner.broadcast_event(frame);
                }
            }
        }
    }

    #[cfg(test)]
    pub fn emit_turn_delta(
        &self,
        topic: &HubTopicKey,
        reply_id: &str,
        speaker: Option<&str>,
        seq: u64,
        delta: &str,
        phase: &str,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(turn) = inner.active_turns.get_mut(reply_id) {
            turn.seq = seq;
            if turn.phase != phase {
                turn.phase.clear();
                turn.phase.push_str(phase);
            }
            turn.committed_content.push_str(delta);
        }
        if let Ok(data) = serde_json::to_string(&TurnDeltaPayload {
            topic,
            reply_id,
            speaker,
            seq,
            delta,
        }) {
            inner.broadcast_event(LiveSseFrame {
                event: "turn_delta",
                data: Arc::from(data),
            });
        }
    }

    #[cfg(test)]
    pub fn emit_turn_end(&self, event: TurnEndEvent<'_>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if event.remove_live {
            inner.active_turns.remove(event.reply_id);
        } else if let Some(turn) = inner.active_turns.get_mut(event.reply_id) {
            if turn.phase != event.phase {
                turn.phase.clear();
                turn.phase.push_str(event.phase);
            }
        }
        if let Some(frame) = serialize_turn_end(
            event.topic,
            event.reply_id,
            event.entry_id,
            event.question_id,
            event.speaker,
            event.phase,
            event.error,
            event.message,
            &event.watermark,
        ) {
            inner.broadcast_event(frame);
        }
    }

    pub fn emit_group_round(&self, topic: &HubTopicKey, round: Option<Value>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(data) = serde_json::to_string(&GroupRoundPayload {
            topic,
            round: round.as_ref(),
        }) {
            inner.broadcast_event(LiveSseFrame {
                event: "group_round",
                data: Arc::from(data),
            });
        }
        match round {
            Some(value) => {
                inner.active_rounds.insert(topic.clone(), value);
            }
            None => {
                inner.active_rounds.remove(topic);
            }
        }
    }

    pub fn emit_activity(&self, items: Vec<ActivityItem>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(data) = serde_json::to_string(&ActivityPayload { items: &items }) {
            inner.broadcast_event(LiveSseFrame {
                event: "activity",
                data: Arc::from(data),
            });
        }
        inner.activity = items;
    }

    /// Registers a new SSE subscriber atomically under the state mutex.
    /// - If `view_synced` is true or CDS is unavailable, enqueues the initial `snapshot` immediately.
    /// - If CDS is available and `LiveAll` is waking from 0 -> 1 subscribers, waits for `apply_cds_reset`
    ///   to deliver the first authoritative `snapshot` without emitting a transient `cdsReady: false`.
    pub fn subscribe(&self) -> LiveSubscription {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let queue = Arc::new(SubscriberQueue::new());
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.view_synced || !inner.cds_available {
                if let Some(snapshot) = inner.build_snapshot_frame() {
                    queue.replace_with_snapshot(snapshot);
                }
            }
            inner.subscribers.insert(id, queue.clone());
            let _ = self
                .subscriber_count_tx
                .send_replace(inner.subscribers.len());
        }
        LiveSubscription {
            id,
            hub: self.clone(),
            queue,
        }
    }

    fn resync_subscriber(&self, id: u64) -> Option<LiveSseFrame> {
        // Lock ordering matches broadcast/apply_cds_reset: `inner` -> `queue.state`.
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // Mirror `subscribe` guard: never emit a false `cdsReady: false` snapshot while
        // `/v1/chat/view` is transiently reconnecting and CDS itself remains available.
        if !(inner.view_synced || !inner.cds_available) {
            return None;
        }
        let queue = inner.subscribers.get(&id)?;
        let snapshot = inner.build_snapshot_frame()?;
        let mut guard = queue.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.frames.clear();
        guard.needs_snapshot = false;
        Some(snapshot)
    }

    fn remove_subscriber(&self, id: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.subscribers.remove(&id).is_some() {
            let _ = self
                .subscriber_count_tx
                .send_replace(inner.subscribers.len());
        }
    }
}

pub struct LiveSubscription {
    id: u64,
    hub: LiveHub,
    queue: Arc<SubscriberQueue>,
}

impl LiveSubscription {
    pub async fn next_frame(&mut self) -> Option<LiveSseFrame> {
        loop {
            if self.hub.shutdown.is_cancelled() {
                return None;
            }
            match self.queue.pop_next_or_flag_resync() {
                Ok(Some(frame)) => return Some(frame),
                Err(()) => {
                    if let Some(snapshot) = self.hub.resync_subscriber(self.id) {
                        return Some(snapshot);
                    }
                }
                Ok(None) => {}
            }
            tokio::select! {
                () = self.hub.shutdown.cancelled() => return None,
                () = self.queue.notify.notified() => {}
            }
        }
    }
}

impl Drop for LiveSubscription {
    fn drop(&mut self) {
        self.hub.remove_subscriber(self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn topic(owner_type: HubOwnerType, owner_id: &str, topic_id: &str) -> HubTopicKey {
        HubTopicKey {
            owner_type,
            owner_id: owner_id.to_string(),
            topic_id: topic_id.to_string(),
        }
    }

    #[tokio::test]
    async fn atomic_initial_snapshot_delta_end_and_slow_client_resync() {
        let hub = LiveHub::new(CancellationToken::new());
        let t1 = topic(HubOwnerType::Agent, "a1", "t1");
        let g1 = topic(HubOwnerType::Group, "g1", "gt1");

        hub.apply_cds_reset(
            vec![ProjectedTurnState::with_initial_snapshot(
                t1.clone(),
                "r1".to_string(),
                Some("e1".to_string()),
                Some("q1".to_string()),
                None,
                "streaming".to_string(),
                1,
                "hello".to_string(),
            )],
            vec![LiveRoundEntry {
                topic: g1.clone(),
                round: json!({ "id": "rnd1", "mode": "sequential" }),
            }],
            vec![ActivityItem {
                owner_type: HubOwnerType::Agent,
                owner_id: "a1".to_string(),
                topic_id: "t1".to_string(),
                speaker: None,
                phase: "streaming".to_string(),
            }],
        );

        let mut sub = hub.subscribe();
        assert_eq!(hub.subscriber_count(), 1);
        let first = sub.next_frame().await.unwrap();
        assert_eq!(first.event, "snapshot");
        let snap: Value = serde_json::from_str(&first.data).unwrap();
        assert_eq!(snap["cdsReady"], true);
        assert_eq!(snap["activeTurns"][0]["replyId"], "r1");
        assert_eq!(snap["activeTurns"][0]["content"], "hello");
        assert_eq!(snap["activeRounds"][0]["round"]["id"], "rnd1");
        assert_eq!(snap["activity"][0]["topicId"], "t1");

        // Overflow slow subscriber queue -> automatically heals with full snapshot.
        for seq in 2..=(MAX_LIVE_CLIENT_QUEUE as u64 + 10) {
            hub.emit_turn_delta(&t1, "r1", None, seq, "x", "streaming");
        }
        let healed = sub.next_frame().await.unwrap();
        assert_eq!(healed.event, "snapshot");
        let healed_json: Value = serde_json::from_str(&healed.data).unwrap();
        assert_eq!(
            healed_json["activeTurns"][0]["seq"],
            MAX_LIVE_CLIENT_QUEUE as u64 + 10
        );

        // Overflow followed by transient `/v1/chat/view` disconnect MUST NOT emit fake `cdsReady: false`
        // during `resync_subscriber`; it waits until authoritative `apply_cds_reset` or `on_cds_unavailable`.
        for seq in 1..=(MAX_LIVE_CLIENT_QUEUE as u64 + 5) {
            hub.emit_turn_delta(&t1, "r1", None, seq, "y", "streaming");
        }
        hub.on_view_disconnected();
        assert!(
            hub.resync_subscriber(sub.id).is_none(),
            "resync_subscriber must withhold snapshot while view_synced=false && cds_available=true"
        );
        hub.apply_cds_reset(vec![], vec![], vec![]);
        let recovered = sub.next_frame().await.unwrap();
        assert_eq!(recovered.event, "snapshot");
        let recovered_json: Value = serde_json::from_str(&recovered.data).unwrap();
        assert_eq!(recovered_json["cdsReady"], true);

        // turn_end removes live turn and preserves authoritative watermark fields.
        hub.emit_turn_end(TurnEndEvent {
            topic: &t1,
            reply_id: "r1",
            entry_id: Some("e1"),
            question_id: Some("q1"),
            speaker: None,
            phase: "completed",
            error: None,
            message: None,
            watermark: TurnEndWatermark {
                hub_epoch: Some("epoch-1".to_string()),
                history_reset_seq: Some(0),
                topic_seq: Some(12),
                remote_msg_count: Some(5),
            },
            remove_live: true,
        });
        let end = sub.next_frame().await.unwrap();
        assert_eq!(end.event, "turn_end");
        let end_json: Value = serde_json::from_str(&end.data).unwrap();
        assert_eq!(end_json["hubEpoch"], "epoch-1");
        assert_eq!(end_json["historyResetSeq"], 0);
        assert_eq!(end_json["topicSeq"], 12);
        assert_eq!(end_json["remoteMsgCount"], 5);

        // Transient view disconnect does NOT flip cdsReady=false or emit a false-down snapshot.
        hub.on_view_disconnected();
        hub.on_cds_unavailable();
        let down = sub.next_frame().await.unwrap();
        assert_eq!(down.event, "snapshot");
        let down_json: Value = serde_json::from_str(&down.data).unwrap();
        assert_eq!(down_json["cdsReady"], false);
        assert_eq!(down_json["activeTurns"], json!([]));
        assert_eq!(down_json["activeRounds"], json!([]));
        assert_eq!(down_json["activity"], json!([]));

        drop(sub);
        assert_eq!(hub.subscriber_count(), 0);
    }
}
