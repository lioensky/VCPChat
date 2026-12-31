use std::{pin::Pin, time::Duration};

use futures::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION};
use serde::Deserialize;
use tokio::time::{Instant, Sleep};
use tokio_util::sync::CancellationToken;

use crate::ws_hub::WsHub;

use super::{
    http::{fetch_info_once, ActiveCds},
    sse::{SseParser, SSE_MAX_LINE_BYTES},
};

const SSE_THROTTLE_WINDOW: Duration = Duration::from_millis(80);
const INITIAL_INFO_RETRIES: u32 = 3;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SseSeqPayload {
    #[serde(default)]
    hub_epoch: Option<String>,
    latest_seq: u64,
}

/// Sole lifecycle coroutine responsible for writing `(cds_ready, hub_epoch, latest_seq)`
/// into `WsHub` while a CDS endpoint is active.
pub(super) async fn run_events_loop(active: ActiveCds, ws_hub: WsHub, cancel: CancellationToken) {
    let mut backoff = Duration::from_millis(200);

    while !cancel.is_cancelled() {
        let url = format!("{}/v1/hub/events", active.endpoint.base_url());
        let response = tokio::select! {
            () = cancel.cancelled() => return,
            res = active
                .client
                .get(&url)
                .header(AUTHORIZATION, format!("Bearer {}", active.endpoint.auth_token))
                .header(ACCEPT, "text/event-stream")
                .send() => res,
        };

        match response {
            Ok(resp) if resp.status().is_success() => {
                backoff = Duration::from_millis(200);
                // Fetch /v1/hub/info after connecting to /v1/hub/events so any seq_advance
                // emitted during startup or reconnect is captured without gaps (GW-G5).
                if let Some(info) = fetch_info_with_brief_retry(&active, &cancel).await {
                    if !info.hub_epoch.is_empty() {
                        let snap = ws_hub.snapshot();
                        if !snap.cds_ready || snap.hub_epoch != info.hub_epoch {
                            ws_hub.set_cds_state(true, Some((info.hub_epoch, info.latest_seq)));
                        } else {
                            ws_hub.emit_seq_advance(&info.hub_epoch, info.latest_seq);
                        }
                    }
                } else if cancel.is_cancelled() {
                    return;
                } else {
                    tracing::warn!(
                        instance_id = %active.endpoint.instance_id,
                        "CDS /v1/hub/info unavailable after /v1/hub/events connect; awaiting seq_advance or reconnect"
                    );
                }
                consume_events_stream(resp, &ws_hub, &cancel).await;
            }
            Ok(resp) => {
                tracing::warn!(
                    status = resp.status().as_u16(),
                    "CDS /v1/hub/events returned non-2xx; retrying"
                );
            }
            Err(error) => {
                tracing::warn!(error = %error, "CDS /v1/hub/events connection failed; retrying");
            }
        }

        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(Duration::from_secs(2));
    }
}

async fn fetch_info_with_brief_retry(
    active: &ActiveCds,
    cancel: &CancellationToken,
) -> Option<vcp_hub_contract::dto::HubInfoResponse> {
    for attempt in 0..INITIAL_INFO_RETRIES {
        if cancel.is_cancelled() {
            return None;
        }
        match fetch_info_once(active).await {
            Ok(info) => return Some(info),
            Err(error) => {
                tracing::warn!(
                    attempt,
                    instance_id = %active.endpoint.instance_id,
                    error = ?error,
                    "CDS /v1/hub/info fetch failed; retrying"
                );
                tokio::select! {
                    () = cancel.cancelled() => return None,
                    () = tokio::time::sleep(Duration::from_millis(120 * u64::from(attempt + 1))) => {}
                }
            }
        }
    }
    None
}

/// Leading-edge throttle with trailing max-`seq` coalescing:
/// - From idle (or on `cds_ready == false` / `hubEpoch` change): emits immediately (0ms latency)
///   and opens an 80ms cooldown window.
/// - Within the 80ms cooldown window: merges incoming pulses to the highest `seq` and emits
///   once when the cooldown window expires.
struct LeadingSeqThrottle {
    window: Duration,
    cooldown_until: Option<Instant>,
    trailing_pending: Option<(String, u64)>,
}

impl LeadingSeqThrottle {
    fn new(window: Duration) -> Self {
        Self {
            window,
            cooldown_until: None,
            trailing_pending: None,
        }
    }

    fn on_event(
        &mut self,
        now: Instant,
        current_ready: bool,
        current_epoch: &str,
        current_seq: u64,
        epoch: String,
        seq: u64,
    ) -> Option<(String, u64)> {
        if epoch.is_empty() {
            return None;
        }
        let in_cooldown = self.cooldown_until.is_some_and(|dl| now < dl);
        if !in_cooldown || !current_ready || current_epoch != epoch {
            self.trailing_pending = None;
            self.cooldown_until = Some(now + self.window);
            return Some((epoch, seq));
        }
        if seq <= current_seq && self.trailing_pending.is_none() {
            return None;
        }
        match &mut self.trailing_pending {
            Some((cur_epoch, cur_seq)) if *cur_epoch == epoch => {
                *cur_seq = (*cur_seq).max(seq);
            }
            slot => {
                *slot = Some((epoch, seq));
            }
        }
        None
    }

    fn on_cooldown_expired(&mut self, now: Instant) -> Option<(String, u64)> {
        if let Some(pending) = self.trailing_pending.take() {
            self.cooldown_until = Some(now + self.window);
            Some(pending)
        } else {
            self.cooldown_until = None;
            None
        }
    }

    fn take_pending(&mut self) -> Option<(String, u64)> {
        self.cooldown_until = None;
        self.trailing_pending.take()
    }
}

async fn consume_events_stream(
    resp: reqwest::Response,
    ws_hub: &WsHub,
    cancel: &CancellationToken,
) {
    let mut stream = resp.bytes_stream();
    let mut parser = SseParser::default();
    let mut events = Vec::new();
    let mut throttle = LeadingSeqThrottle::new(SSE_THROTTLE_WINDOW);
    let mut armed_deadline: Option<Instant> = None;
    let mut cooldown_sleep: Option<Pin<Box<Sleep>>> = None;

    loop {
        if throttle.cooldown_until != armed_deadline {
            armed_deadline = throttle.cooldown_until;
            cooldown_sleep = armed_deadline.map(|dl| Box::pin(tokio::time::sleep_until(dl)));
        }

        tokio::select! {
            () = cancel.cancelled() => break,
            () = async {
                match &mut cooldown_sleep {
                    Some(sleep) => sleep.as_mut().await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                if let Some((epoch, seq)) = throttle.on_cooldown_expired(Instant::now()) {
                    publish_seq(ws_hub, &epoch, seq);
                }
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        events.clear();
                        let outcome = parser.push_chunk(&bytes, &mut events);
                        let now = Instant::now();
                        for payload in events.drain(..) {
                            if let Some((epoch, seq)) = parse_seq_event(&payload, ws_hub) {
                                let snap = ws_hub.snapshot();
                                if let Some((emit_epoch, emit_seq)) = throttle.on_event(
                                    now,
                                    snap.cds_ready,
                                    &snap.hub_epoch,
                                    snap.latest_seq,
                                    epoch,
                                    seq,
                                ) {
                                    publish_seq(ws_hub, &emit_epoch, emit_seq);
                                }
                            }
                        }
                        if outcome.overflowed {
                            tracing::warn!(
                                max_bytes = SSE_MAX_LINE_BYTES,
                                "CDS /v1/hub/events SSE line exceeded limit; dropping corrupted frame and reconnecting for resync"
                            );
                            break;
                        }
                    }
                    Some(Err(error)) => {
                        tracing::warn!(error = %error, "CDS /v1/hub/events stream error");
                        break;
                    }
                    None => break,
                }
            }
        }
    }

    if let Some((epoch, seq)) = throttle.take_pending() {
        if !cancel.is_cancelled() {
            publish_seq(ws_hub, &epoch, seq);
        }
    }
}

fn publish_seq(ws_hub: &WsHub, epoch: &str, seq: u64) {
    if epoch.is_empty() {
        return;
    }
    if !ws_hub.snapshot().cds_ready {
        ws_hub.set_cds_state(true, Some((epoch.to_string(), seq)));
    } else {
        ws_hub.emit_seq_advance(epoch, seq);
    }
}

fn parse_seq_event(payload: &str, ws_hub: &WsHub) -> Option<(String, u64)> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<SseSeqPayload>(trimmed) {
        let epoch = parsed
            .hub_epoch
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ws_hub.snapshot().hub_epoch);
        return Some((epoch, parsed.latest_seq));
    }
    if let Ok(seq) = trimmed.parse::<u64>() {
        return Some((ws_hub.snapshot().hub_epoch, seq));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leading_seq_throttle_emits_immediately_coalesces_cooldown_and_resets_to_idle() {
        let mut throttle = LeadingSeqThrottle::new(Duration::from_millis(80));
        let t0 = Instant::now();

        // 1. Idle -> 0ms immediate leading emission.
        assert_eq!(
            throttle.on_event(t0, true, "epoch-1", 5, "epoch-1".to_string(), 10),
            Some(("epoch-1".to_string(), 10))
        );

        // 2. Pulses within 80ms cooldown coalesce to highest seq without immediate emit.
        assert_eq!(
            throttle.on_event(
                t0 + Duration::from_millis(15),
                true,
                "epoch-1",
                10,
                "epoch-1".to_string(),
                12
            ),
            None
        );
        assert_eq!(
            throttle.on_event(
                t0 + Duration::from_millis(40),
                true,
                "epoch-1",
                10,
                "epoch-1".to_string(),
                25
            ),
            None
        );
        assert_eq!(
            throttle.on_event(
                t0 + Duration::from_millis(60),
                true,
                "epoch-1",
                10,
                "epoch-1".to_string(),
                19
            ),
            None
        );

        // 3. Window end flushes coalesced max seq (25) and opens next cooldown window.
        let t1 = t0 + Duration::from_millis(80);
        assert_eq!(
            throttle.on_cooldown_expired(t1),
            Some(("epoch-1".to_string(), 25))
        );

        // 4. Quiet cooldown window expires -> returns to Idle (`cooldown_until == None`),
        //    so subsequent pulse emits immediately again.
        let t2 = t1 + Duration::from_millis(80);
        assert_eq!(throttle.on_cooldown_expired(t2), None);
        assert!(throttle.cooldown_until.is_none());
        assert_eq!(
            throttle.on_event(
                t2 + Duration::from_millis(5),
                true,
                "epoch-1",
                25,
                "epoch-1".to_string(),
                30
            ),
            Some(("epoch-1".to_string(), 30))
        );
    }
}
