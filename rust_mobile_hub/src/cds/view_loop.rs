use std::{collections::HashMap, time::Duration};

use futures::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION};
use serde::Deserialize;
use serde_json::{value::RawValue, Value};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use vcp_hub_contract::{
    dto::{HubOwnerType, HubTopicKey},
    projector::project_message_parts,
    rules::{is_allowed_group_mode, is_sidechat_topic_id},
};

use crate::{
    live_hub::{ActivityItem, LiveHub, LiveRoundEntry, TurnEndWatermark},
    ws_hub::WsHub,
};

use super::{
    http::ActiveCds,
    sse::{SseParser, SSE_MAX_LINE_BYTES},
    turn_projector::{is_settled_phase, is_terminal_or_unsaved_phase, ProjectedTurnState},
    wire::{CdsViewActivity, CdsViewTurn, ViewFrame},
};

const VIEW_INTERVAL_LIVE_MS: u64 = 33;

enum StreamStopReason {
    Cancelled,
    NoSubscribers,
    Disconnected,
}

fn is_whitelisted_group_round(round: &Value) -> bool {
    is_allowed_group_mode(round.get("mode").and_then(Value::as_str))
}

fn is_allowed_view_topic(topic: &HubTopicKey) -> bool {
    !is_sidechat_topic_id(&topic.topic_id)
}

fn extract_upsert_id(raw: &RawValue) -> Option<String> {
    #[derive(Deserialize)]
    struct IdOnly {
        #[serde(default)]
        id: Option<String>,
    }
    serde_json::from_str::<IdOnly>(raw.get())
        .ok()
        .and_then(|v| v.id)
        .filter(|s| !s.is_empty())
}

fn build_turn_end_watermark(turn: Option<&CdsViewTurn>, ws_hub: &WsHub) -> TurnEndWatermark {
    let hub_epoch = turn
        .and_then(|t| t.hub_epoch.as_deref())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let ep = ws_hub.snapshot().hub_epoch;
            (!ep.is_empty()).then_some(ep)
        });
    TurnEndWatermark {
        hub_epoch,
        history_reset_seq: turn.and_then(|t| t.history_reset_seq),
        topic_seq: turn.and_then(|t| t.topic_seq),
        remote_msg_count: turn.and_then(|t| t.remote_msg_count),
    }
}

async fn wait_for_zero_subscribers(subscribers_rx: &mut watch::Receiver<usize>) {
    loop {
        if *subscribers_rx.borrow_and_update() == 0 {
            return;
        }
        if subscribers_rx.changed().await.is_err() {
            return;
        }
    }
}

pub(super) async fn run_view_stream_supervisor(
    active: ActiveCds,
    ws_hub: WsHub,
    live_hub: LiveHub,
    cancel: CancellationToken,
) {
    let mut subscribers_rx = live_hub.subscribe_subscriber_count();
    let mut backoff = Duration::from_millis(300);
    let mut last_emitted_activity: Option<Vec<ActivityItem>> = None;

    while !cancel.is_cancelled() {
        // Suspend /v1/chat/view SSE when zero /hub/live/stream clients are connected; resume immediately on connect.
        if live_hub.subscriber_count() == 0 {
            live_hub.clear_view_synced();
            last_emitted_activity = None;
            loop {
                subscribers_rx.mark_unchanged();
                if live_hub.subscriber_count() > 0 {
                    break;
                }
                tokio::select! {
                    () = cancel.cancelled() => return,
                    changed = subscribers_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
            }
            backoff = Duration::from_millis(300);
        }

        let url = format!("{}/v1/chat/view", active.endpoint.base_url());
        let body = serde_json::json!({
            "all": true,
            "intervalMs": VIEW_INTERVAL_LIVE_MS,
        });

        let response = tokio::select! {
            () = cancel.cancelled() => return,
            () = wait_for_zero_subscribers(&mut subscribers_rx) => {
                live_hub.clear_view_synced();
                last_emitted_activity = None;
                continue;
            }
            res = active
                .client
                .post(&url)
                .header(AUTHORIZATION, format!("Bearer {}", active.endpoint.view_token))
                .header(ACCEPT, "text/event-stream")
                .json(&body)
                .send() => res,
        };

        match response {
            Ok(resp) if resp.status().is_success() => {
                backoff = Duration::from_millis(300);
                let reason = consume_view_stream(
                    resp,
                    &ws_hub,
                    &live_hub,
                    &mut subscribers_rx,
                    &cancel,
                    &mut last_emitted_activity,
                )
                .await;
                match reason {
                    StreamStopReason::Cancelled => return,
                    StreamStopReason::NoSubscribers => {
                        live_hub.clear_view_synced();
                        last_emitted_activity = None;
                        continue;
                    }
                    StreamStopReason::Disconnected => {
                        // Transient view stream disconnect: keep cds_available aligned with
                        // /ws-hub and /hub/info while reconnecting for an authoritative reset.
                        live_hub.on_view_disconnected();
                        last_emitted_activity = None;
                    }
                }
            }
            Ok(resp) => {
                live_hub.on_view_disconnected();
                last_emitted_activity = None;
                tracing::warn!(
                    status = resp.status().as_u16(),
                    "CDS /v1/chat/view (all=true) returned non-2xx; retrying"
                );
            }
            Err(error) => {
                live_hub.on_view_disconnected();
                last_emitted_activity = None;
                tracing::warn!(
                    error = %error,
                    "CDS /v1/chat/view (all=true) connection failed; retrying"
                );
            }
        }

        tokio::select! {
            () = cancel.cancelled() => return,
            () = wait_for_zero_subscribers(&mut subscribers_rx) => continue,
            () = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(Duration::from_secs(5));
    }
}

struct ViewSessionState {
    /// Tracks last emitted `group_round` per topic for idle-queue deduplication;
    /// active streaming turn bodies live solely inside `LiveHub` (zero dual-buffer copy).
    last_rounds: HashMap<HubTopicKey, Option<Value>>,
}

impl ViewSessionState {
    fn new() -> Self {
        Self {
            last_rounds: HashMap::new(),
        }
    }
}

async fn consume_view_stream(
    resp: reqwest::Response,
    ws_hub: &WsHub,
    live_hub: &LiveHub,
    subscribers_rx: &mut watch::Receiver<usize>,
    cancel: &CancellationToken,
    last_emitted_activity: &mut Option<Vec<ActivityItem>>,
) -> StreamStopReason {
    let mut stream = resp.bytes_stream();
    let mut parser = SseParser::default();
    let mut events = Vec::new();
    let mut session = ViewSessionState::new();

    loop {
        tokio::select! {
            () = cancel.cancelled() => return StreamStopReason::Cancelled,
            () = wait_for_zero_subscribers(subscribers_rx) => return StreamStopReason::NoSubscribers,
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        events.clear();
                        let outcome = parser.push_chunk(&bytes, &mut events);
                        for payload in events.drain(..) {
                            match serde_json::from_str::<ViewFrame>(&payload) {
                                Ok(frame) => {
                                    process_view_frame(
                                        frame,
                                        ws_hub,
                                        live_hub,
                                        &mut session,
                                        last_emitted_activity,
                                    );
                                }
                                Err(error) => {
                                    tracing::warn!(
                                        error = %error,
                                        payload_len = payload.len(),
                                        "failed to parse CDS /v1/chat/view frame"
                                    );
                                }
                            }
                        }
                        if outcome.overflowed {
                            tracing::warn!(
                                max_bytes = SSE_MAX_LINE_BYTES,
                                "CDS /v1/chat/view SSE line exceeded limit; dropping corrupted frame and reconnecting for resync"
                            );
                            return StreamStopReason::Disconnected;
                        }
                    }
                    Some(Err(error)) => {
                        tracing::warn!(error = %error, "CDS /v1/chat/view stream error");
                        return StreamStopReason::Disconnected;
                    }
                    None => return StreamStopReason::Disconnected,
                }
            }
        }
    }
}

fn process_view_frame(
    frame: ViewFrame,
    ws_hub: &WsHub,
    live_hub: &LiveHub,
    session: &mut ViewSessionState,
    last_emitted_activity: &mut Option<Vec<ActivityItem>>,
) {
    // 1. Pre-scan frame.changes keyed by `(HubTopicKey, msg_id)` so cross-topic identical IDs
    //    can never cross-contaminate `turn_end.message`, and apply same-frame `remove` retractions.
    let mut upserts_by_key: HashMap<(HubTopicKey, String), (&RawValue, i64)> = HashMap::new();
    let mut removes_by_topic: HashMap<HubTopicKey, Vec<String>> = HashMap::new();
    for change in &frame.changes {
        let Some(ref topic) = change.topic else {
            continue;
        };
        if !is_allowed_view_topic(topic) {
            continue;
        }
        if let (Some(ref raw), Some(ord)) = (&change.upsert, change.ordinal) {
            if ord >= 0 {
                if let Some(id) = extract_upsert_id(raw) {
                    upserts_by_key.insert((topic.clone(), id), (raw.as_ref(), ord));
                }
            }
        }
        if !change.remove.is_empty() {
            let entry = removes_by_topic.entry(topic.clone()).or_default();
            for removed_id in &change.remove {
                if !removed_id.is_empty() {
                    upserts_by_key.remove(&(topic.clone(), removed_id.clone()));
                    if !entry.contains(removed_id) {
                        entry.push(removed_id.clone());
                    }
                }
            }
        }
    }

    // 2. Handle initial reset frame atomically.
    if frame.reset {
        session.last_rounds.clear();

        let mut reset_rounds: Vec<LiveRoundEntry> = Vec::new();
        for queue in frame.queues {
            if queue.topic.owner_type != HubOwnerType::Group || !is_allowed_view_topic(&queue.topic)
            {
                continue;
            }
            let round = queue.round.filter(is_whitelisted_group_round);
            session
                .last_rounds
                .insert(queue.topic.clone(), round.clone());
            if let Some(active_round) = round {
                reset_rounds.push(LiveRoundEntry {
                    topic: queue.topic,
                    round: active_round,
                });
            }
        }

        let mut active_turns: Vec<ProjectedTurnState> = Vec::new();
        for turn in frame.turns {
            if turn.gone {
                continue;
            }
            let Some(topic) = turn.topic else {
                continue;
            };
            if !is_allowed_view_topic(&topic) {
                continue;
            }
            let phase = turn.phase.unwrap_or_else(|| "waiting".to_string());
            if is_settled_phase(&phase) {
                continue;
            }
            let is_unsaved = phase == "unsaved";
            let mut state = ProjectedTurnState::new(
                topic,
                turn.id,
                turn.entry_id,
                turn.question_id,
                turn.speaker,
                phase,
            );
            state.apply_append(&turn.append, is_unsaved);
            if is_unsaved {
                state.unsaved_emitted = true;
            }
            active_turns.push(state);
        }

        let filtered_activity = frame
            .activity
            .map(filter_activity_items)
            .unwrap_or_default();
        *last_emitted_activity = Some(filtered_activity.clone());
        live_hub.apply_cds_reset(active_turns, reset_rounds, filtered_activity);
        return;
    }

    // 3. Process group_round updates on non-reset frames.
    for queue in frame.queues {
        if queue.topic.owner_type != HubOwnerType::Group || !is_allowed_view_topic(&queue.topic) {
            continue;
        }
        let round = queue.round.filter(is_whitelisted_group_round);
        if session.last_rounds.get(&queue.topic) != Some(&round) {
            session
                .last_rounds
                .insert(queue.topic.clone(), round.clone());
            live_hub.emit_group_round(&queue.topic, round);
        }
    }

    // 4. Process turn updates on non-reset frames directly against LiveHub's single active-turn map.
    for turn in &frame.turns {
        let projected_msg = if !turn.gone
            && turn
                .phase
                .as_deref()
                .is_some_and(|p| is_terminal_or_unsaved_phase(p) && p != "retracted")
        {
            let resolved_topic = turn.topic.clone().or_else(|| live_hub.turn_topic(&turn.id));
            resolved_topic.and_then(|topic| {
                upserts_by_key
                    .get(&(topic.clone(), turn.id.clone()))
                    .and_then(|(raw, ord)| {
                        project_message_parts(
                            &turn.id,
                            *ord,
                            "",
                            None,
                            None,
                            None,
                            0,
                            raw.get(),
                            topic.owner_type.as_str(),
                            &topic.owner_id,
                        )
                    })
            })
        } else {
            None
        };

        let watermark = build_turn_end_watermark(Some(turn), ws_hub);
        live_hub.apply_view_turn(turn, projected_msg.as_ref(), &removes_by_topic, watermark);
    }

    // 4b. Clean up any remaining active/unsaved turns whose reply or question was retracted via `changes[].remove`.
    if !removes_by_topic.is_empty() {
        let fallback_wm = build_turn_end_watermark(None, ws_hub);
        live_hub.retract_removed_turns(&removes_by_topic, &fallback_wm);
    }

    // 5. Deduplicated global activity updates (sidechat filtered out; group whitelist enforced by CDS LiveTopicFilter).
    if let Some(raw_items) = frame.activity {
        let filtered = filter_activity_items(raw_items);
        if last_emitted_activity.as_ref() != Some(&filtered) {
            *last_emitted_activity = Some(filtered.clone());
            live_hub.emit_activity(filtered);
        }
    }
}

fn filter_activity_items(raw_items: Vec<CdsViewActivity>) -> Vec<ActivityItem> {
    raw_items
        .into_iter()
        .filter(|item| is_allowed_view_topic(&item.topic))
        .map(|item| ActivityItem {
            owner_type: item.topic.owner_type,
            owner_id: item.topic.owner_id,
            topic_id: item.topic.topic_id,
            speaker: item.speaker,
            phase: item.phase,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn view_frame_scopes_upserts_handles_retracted_remove_and_filters_rounds() {
        let shutdown = CancellationToken::new();
        let ws_hub = WsHub::new(shutdown.clone());
        ws_hub.set_cds_state(true, Some(("epoch-live-1".to_string(), 10)));
        let live_hub = LiveHub::new(shutdown);
        live_hub.set_cds_available(true);
        let mut sub = live_hub.subscribe();
        let mut session = ViewSessionState::new();
        let mut last_activity = None;

        // 1. Reset frame: mode="" group round is ALLOWED, non-whitelisted mode="game" round is filtered,
        //    and sidechat topics are excluded across queues/turns/activity.
        let reset_frame: ViewFrame = serde_json::from_value(json!({
            "reset": true,
            "queues": [
                {
                    "topic": { "ownerType": "group", "ownerId": "g_default", "topicId": "t1" },
                    "round": { "id": "rnd_ok", "mode": "" }
                },
                {
                    "topic": { "ownerType": "group", "ownerId": "g_game", "topicId": "tg1" },
                    "round": { "id": "rnd_game", "mode": "game" }
                }
            ],
            "turns": [
                {
                    "id": "reply_sidechat",
                    "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "sidechat_1700_abcdef" },
                    "phase": "streaming",
                    "append": [{ "text": "hidden sidechat" }]
                }
            ],
            "activity": [
                {
                    "topic": { "ownerType": "group", "ownerId": "g_default", "topicId": "t1" },
                    "phase": "streaming"
                },
                {
                    "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "sidechat_1700_abcdef" },
                    "phase": "streaming"
                }
            ]
        }))
        .unwrap();

        process_view_frame(
            reset_frame,
            &ws_hub,
            &live_hub,
            &mut session,
            &mut last_activity,
        );
        let snap_frame = sub.next_frame().await.unwrap();
        assert_eq!(snap_frame.event, "snapshot");
        let snap: Value = serde_json::from_str(&snap_frame.data).unwrap();
        assert_eq!(snap["cdsReady"], true);
        assert_eq!(snap["activeRounds"].as_array().unwrap().len(), 1);
        assert_eq!(snap["activeRounds"][0]["topic"]["ownerId"], "g_default");
        assert!(snap["activeTurns"].as_array().unwrap().is_empty());
        assert_eq!(snap["activity"].as_array().unwrap().len(), 1);
        assert_eq!(snap["activity"][0]["ownerId"], "g_default");

        // 2. Two topics emit the same msg_id in one frame: each turn_end binds only its own topic's upsert + watermark.
        let finish_frame: ViewFrame = serde_json::from_value(json!({
            "changes": [
                {
                    "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "t1" },
                    "upsert": { "id": "dup_id", "role": "assistant", "content": "from a1", "timestamp": 100 },
                    "ordinal": 3
                },
                {
                    "topic": { "ownerType": "agent", "ownerId": "a2", "topicId": "t2" },
                    "upsert": { "id": "dup_id", "role": "assistant", "content": "from a2", "timestamp": 200 },
                    "ordinal": 9
                }
            ],
            "turns": [
                {
                    "id": "dup_id",
                    "topic": { "ownerType": "agent", "ownerId": "a2", "topicId": "t2" },
                    "phase": "completed",
                    "hubEpoch": "epoch-live-1",
                    "historyResetSeq": 1,
                    "topicSeq": 55,
                    "remoteMsgCount": 10
                }
            ]
        }))
        .unwrap();

        process_view_frame(
            finish_frame,
            &ws_hub,
            &live_hub,
            &mut session,
            &mut last_activity,
        );
        let end_frame = sub.next_frame().await.unwrap();
        assert_eq!(end_frame.event, "turn_end");
        let end: Value = serde_json::from_str(&end_frame.data).unwrap();
        assert_eq!(end["message"]["content"], "from a2");
        assert_eq!(end["message"]["remoteOrdinal"], 9);
        assert_eq!(end["hubEpoch"], "epoch-live-1");
        assert_eq!(end["historyResetSeq"], 1);
        assert_eq!(end["topicSeq"], 55);
        assert_eq!(end["remoteMsgCount"], 10);

        // 3. `turn_end(phase="retracted")` accompanied by `changes[].remove` clears live turn state
        //    and forwards CDS `TurnWatermark` + `questionId`.
        let open_frame: ViewFrame = serde_json::from_value(json!({
            "turns": [
                {
                    "id": "reply_ret_1",
                    "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "t1" },
                    "entryId": "entry_ret_1",
                    "questionId": "q_ret_1",
                    "phase": "streaming",
                    "append": [{ "text": "partial draft" }]
                }
            ]
        }))
        .unwrap();
        process_view_frame(
            open_frame,
            &ws_hub,
            &live_hub,
            &mut session,
            &mut last_activity,
        );
        let start_frame = sub.next_frame().await.unwrap();
        assert_eq!(start_frame.event, "turn_start");
        assert!(live_hub.turn_topic("reply_ret_1").is_some());

        let retract_frame: ViewFrame = serde_json::from_value(json!({
            "changes": [
                {
                    "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "t1" },
                    "remove": ["q_ret_1"]
                }
            ],
            "turns": [
                {
                    "id": "reply_ret_1",
                    "phase": "retracted",
                    "hubEpoch": "epoch-live-1",
                    "historyResetSeq": 2,
                    "topicSeq": 77,
                    "remoteMsgCount": 4
                }
            ]
        }))
        .unwrap();
        process_view_frame(
            retract_frame,
            &ws_hub,
            &live_hub,
            &mut session,
            &mut last_activity,
        );
        assert!(live_hub.turn_topic("reply_ret_1").is_none());
        let ret_end = sub.next_frame().await.unwrap();
        assert_eq!(ret_end.event, "turn_end");
        let ret_json: Value = serde_json::from_str(&ret_end.data).unwrap();
        assert_eq!(ret_json["replyId"], "reply_ret_1");
        assert_eq!(ret_json["questionId"], "q_ret_1");
        assert_eq!(ret_json["phase"], "retracted");
        assert!(ret_json.get("message").is_none());
        assert_eq!(ret_json["hubEpoch"], "epoch-live-1");
        assert_eq!(ret_json["historyResetSeq"], 2);
        assert_eq!(ret_json["topicSeq"], 77);
        assert_eq!(ret_json["remoteMsgCount"], 4);
    }
}
