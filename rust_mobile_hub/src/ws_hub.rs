use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{
        ws::{Message, Utf8Bytes, WebSocket},
        WebSocketUpgrade,
    },
    response::Response,
};
use futures::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const MAX_CONTROL_QUEUE: usize = 64;
const PING_INTERVAL: Duration = Duration::from_secs(25);
const PONG_TIMEOUT: Duration = Duration::from_secs(75);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HubLiveSnapshot {
    pub hub_epoch: String,
    pub latest_seq: u64,
    pub cds_ready: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsServerFrame<'a> {
    Hello {
        #[serde(rename = "hubEpoch")]
        hub_epoch: &'a str,
        #[serde(rename = "latestSeq")]
        latest_seq: u64,
        #[serde(rename = "cdsReady")]
        cds_ready: bool,
    },
    SeqAdvance {
        #[serde(rename = "hubEpoch")]
        hub_epoch: &'a str,
        #[serde(rename = "latestSeq")]
        latest_seq: u64,
    },
    CdsState {
        #[serde(rename = "cdsReady")]
        cds_ready: bool,
    },
}

#[derive(Default)]
struct ClientQueueState {
    control: VecDeque<Utf8Bytes>,
    pending_seq: Option<(String, u64)>,
}

struct ClientQueue {
    state: Mutex<ClientQueueState>,
    notify: Notify,
}

impl ClientQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(ClientQueueState::default()),
            notify: Notify::new(),
        }
    }

    fn push_control(&self, frame: Utf8Bytes) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.control.len() >= MAX_CONTROL_QUEUE {
            guard.control.pop_front();
        }
        guard.control.push_back(frame);
        drop(guard);
        self.notify.notify_one();
    }

    fn push_seq_advance(&self, hub_epoch: &str, latest_seq: u64) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &mut guard.pending_seq {
            Some((existing_epoch, existing_seq)) if existing_epoch == hub_epoch => {
                *existing_seq = (*existing_seq).max(latest_seq);
            }
            slot => {
                *slot = Some((hub_epoch.to_string(), latest_seq));
            }
        }
        drop(guard);
        self.notify.notify_one();
    }

    fn pop_next(&self) -> Option<Utf8Bytes> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(frame) = guard.control.pop_front() {
            return Some(frame);
        }
        if let Some((hub_epoch, latest_seq)) = guard.pending_seq.take() {
            let frame = WsServerFrame::SeqAdvance {
                hub_epoch: &hub_epoch,
                latest_seq,
            };
            return serde_json::to_string(&frame).ok().map(Utf8Bytes::from);
        }
        None
    }
}

#[derive(Default)]
struct WsHubInner {
    snapshot: HubLiveSnapshot,
    clients: HashMap<u64, Arc<ClientQueue>>,
}

#[derive(Clone)]
pub struct WsHub {
    inner: Arc<Mutex<WsHubInner>>,
    next_id: Arc<AtomicU64>,
    shutdown: CancellationToken,
}

impl WsHub {
    pub fn new(shutdown: CancellationToken) -> Self {
        Self {
            inner: Arc::new(Mutex::new(WsHubInner::default())),
            next_id: Arc::new(AtomicU64::new(1)),
            shutdown,
        }
    }

    pub fn snapshot(&self) -> HubLiveSnapshot {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot
            .clone()
    }

    pub fn set_cds_state(&self, ready: bool, info: Option<(String, u64)>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let seq_to_emit = if let Some((epoch, latest_seq)) = info {
            if !epoch.is_empty() {
                if inner.snapshot.hub_epoch == epoch {
                    inner.snapshot.latest_seq = inner.snapshot.latest_seq.max(latest_seq);
                } else {
                    inner.snapshot.hub_epoch = epoch.clone();
                    inner.snapshot.latest_seq = latest_seq;
                }
                Some((epoch, inner.snapshot.latest_seq))
            } else {
                None
            }
        } else {
            None
        };

        // Never advertise cdsReady=true until a valid non-empty hubEpoch is known (GW-G5).
        let effective_ready = ready && !inner.snapshot.hub_epoch.is_empty();
        let prev_ready = inner.snapshot.cds_ready;
        inner.snapshot.cds_ready = effective_ready;

        let cds_frame = (effective_ready != prev_ready)
            .then(|| {
                serde_json::to_string(&WsServerFrame::CdsState {
                    cds_ready: effective_ready,
                })
                .ok()
                .map(Utf8Bytes::from)
            })
            .flatten();

        if cds_frame.is_some() || (effective_ready && seq_to_emit.is_some()) {
            for queue in inner.clients.values() {
                if let Some(ref frame) = cds_frame {
                    queue.push_control(frame.clone());
                }
                if effective_ready {
                    if let Some((ref epoch, latest_seq)) = seq_to_emit {
                        queue.push_seq_advance(epoch, latest_seq);
                    }
                }
            }
        }
    }

    pub fn emit_seq_advance(&self, hub_epoch: &str, latest_seq: u64) {
        if hub_epoch.is_empty() {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.snapshot.hub_epoch != hub_epoch {
            inner.snapshot.hub_epoch = hub_epoch.to_string();
            inner.snapshot.latest_seq = latest_seq;
        } else {
            inner.snapshot.latest_seq = inner.snapshot.latest_seq.max(latest_seq);
        }
        let effective_seq = inner.snapshot.latest_seq;

        for queue in inner.clients.values() {
            queue.push_seq_advance(hub_epoch, effective_seq);
        }
    }

    pub fn upgrade(&self, ws: WebSocketUpgrade) -> Response {
        let hub = self.clone();
        ws.on_upgrade(move |socket| async move {
            hub.serve_socket(socket).await;
        })
    }

    fn register_client(&self, id: u64, queue: Arc<ClientQueue>) {
        // Construct Hello and register client under the same mutex so zero
        // seq_advance/cds_state frames can slip through (GW-G5).
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(hello) = serde_json::to_string(&WsServerFrame::Hello {
            hub_epoch: &inner.snapshot.hub_epoch,
            latest_seq: inner.snapshot.latest_seq,
            cds_ready: inner.snapshot.cds_ready,
        }) {
            queue.push_control(Utf8Bytes::from(hello));
        }
        inner.clients.insert(id, queue);
    }

    async fn serve_socket(self, socket: WebSocket) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let queue = Arc::new(ClientQueue::new());
        self.register_client(id, queue.clone());

        let (mut sink, mut stream) = socket.split();
        let mut ping_timer = tokio::time::interval(PING_INTERVAL);
        ping_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ping_timer.tick().await;
        let mut last_seen = Instant::now();

        loop {
            let mut fed = false;
            while let Some(payload) = queue.pop_next() {
                if sink.feed(Message::Text(payload)).await.is_err() {
                    self.remove_client(id);
                    return;
                }
                fed = true;
            }
            if fed && sink.flush().await.is_err() {
                self.remove_client(id);
                return;
            }

            tokio::select! {
                () = self.shutdown.cancelled() => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
                () = queue.notify.notified() => {}
                _ = ping_timer.tick() => {
                    if last_seen.elapsed() > PONG_TIMEOUT {
                        let _ = sink.send(Message::Close(None)).await;
                        break;
                    }
                    if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                }
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Pong(_))) => {
                            last_seen = Instant::now();
                        }
                        Some(Ok(Message::Ping(data))) => {
                            last_seen = Instant::now();
                            if sink.send(Message::Pong(data)).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Text(_))) | Some(Ok(Message::Binary(_))) => {
                            last_seen = Instant::now();
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                            break;
                        }
                    }
                }
            }
        }

        self.remove_client(id);
    }

    fn remove_client(&self, id: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.clients.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn hello_blocks_cds_ready_without_epoch_and_coalesces_seq_advance() {
        let hub = WsHub::new(CancellationToken::new());
        // Empty hubEpoch must NEVER mark cdsReady=true (GW-G5).
        hub.set_cds_state(true, None);
        assert!(!hub.snapshot().cds_ready);

        hub.set_cds_state(true, Some(("epoch-1".to_string(), 7)));
        assert!(hub.snapshot().cds_ready);

        let id = hub.next_id.fetch_add(1, Ordering::Relaxed);
        let q = Arc::new(ClientQueue::new());
        hub.register_client(id, q.clone());

        hub.emit_seq_advance("epoch-1", 10);
        hub.emit_seq_advance("epoch-1", 25);
        hub.emit_seq_advance("epoch-2", 3);

        let hello: Value = serde_json::from_str(&q.pop_next().unwrap()).unwrap();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["cdsReady"], true);
        assert_eq!(hello["latestSeq"], 7);

        let seq: Value = serde_json::from_str(&q.pop_next().unwrap()).unwrap();
        assert_eq!(seq["type"], "seq_advance");
        assert_eq!(seq["hubEpoch"], "epoch-2");
        assert_eq!(seq["latestSeq"], 3);
        assert!(q.pop_next().is_none());

        hub.remove_client(id);
    }
}
