use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::{
    sync::{mpsc, oneshot},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::config::{HostResultFrame, HubError, HubResult};

const DEFAULT_HOST_CALL_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_QUEUE_CAPACITY: usize = 64;

#[derive(Serialize)]
struct HostCallFrame<'a> {
    #[serde(rename = "type")]
    frame_type: &'static str,
    id: u64,
    op: &'a str,
    params: Value,
}

struct WriteJob {
    line: Vec<u8>,
    ack: oneshot::Sender<io::Result<()>>,
    cancelled: Arc<AtomicBool>,
}

struct WriteCancelGuard {
    cancelled: Arc<AtomicBool>,
    disarmed: bool,
}

impl Drop for WriteCancelGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            self.cancelled.store(true, Ordering::Release);
        }
    }
}

#[derive(Clone)]
pub struct HostPipeClient {
    write_tx: mpsc::Sender<WriteJob>,
    next_id: Arc<AtomicU64>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<HostResultFrame>>>>,
    shutdown: CancellationToken,
    timeout: Duration,
}

struct PendingGuard {
    id: u64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<HostResultFrame>>>>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

impl HostPipeClient {
    pub fn new_stdout(shutdown: CancellationToken) -> Self {
        Self::with_writer(Box::new(io::stdout()), shutdown, DEFAULT_HOST_CALL_TIMEOUT)
    }

    pub fn with_writer(
        mut writer: Box<dyn Write + Send>,
        shutdown: CancellationToken,
        timeout: Duration,
    ) -> Self {
        let (write_tx, mut write_rx) = mpsc::channel::<WriteJob>(WRITE_QUEUE_CAPACITY);
        std::thread::Builder::new()
            .name("hub-host-pipe-writer".to_string())
            .spawn(move || {
                while let Some(job) = write_rx.blocking_recv() {
                    if job.cancelled.load(Ordering::Acquire) {
                        continue;
                    }
                    let result = writer.write_all(&job.line).and_then(|()| writer.flush());
                    let _ = job.ack.send(result);
                }
            })
            .expect("failed to spawn host pipe writer thread");

        Self {
            write_tx,
            next_id: Arc::new(AtomicU64::new(1)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            shutdown,
            timeout,
        }
    }

    async fn enqueue_line(
        &self,
        line: Vec<u8>,
        deadline: Option<Instant>,
    ) -> Result<(), io::Error> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut cancel_guard = WriteCancelGuard {
            cancelled: cancelled.clone(),
            disarmed: false,
        };
        let (ack_tx, ack_rx) = oneshot::channel();
        let job = WriteJob {
            line,
            ack: ack_tx,
            cancelled,
        };

        let send_res = match deadline {
            Some(dl) => tokio::select! {
                res = self.write_tx.send(job) => res.map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "host pipe writer closed")),
                () = tokio::time::sleep_until(dl) => Err(io::Error::new(io::ErrorKind::TimedOut, "host pipe write queue timed out")),
                () = self.shutdown.cancelled() => Err(io::Error::new(io::ErrorKind::Interrupted, "gateway is shutting down")),
            },
            None => {
                self.write_tx.send(job).await.map_err(|_| {
                    io::Error::new(io::ErrorKind::BrokenPipe, "host pipe writer closed")
                })
            }
        };
        send_res?;

        let ack_res = match deadline {
            Some(dl) => tokio::select! {
                res = ack_rx => res.map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "host pipe writer terminated"))?,
                () = tokio::time::sleep_until(dl) => Err(io::Error::new(io::ErrorKind::TimedOut, "host pipe flush timed out")),
                () = self.shutdown.cancelled() => Err(io::Error::new(io::ErrorKind::Interrupted, "gateway is shutting down")),
            },
            None => ack_rx.await.map_err(|_| {
                io::Error::new(io::ErrorKind::BrokenPipe, "host pipe writer terminated")
            })?,
        };
        ack_res?;
        cancel_guard.disarmed = true;
        Ok(())
    }

    /// Writes the initial one-time `ready` handshake line through the same dedicated
    /// writer thread used by `host_call` frames so NDJSON lines can never interleave.
    pub async fn emit_ready<T: Serialize>(&self, handshake: &T) -> io::Result<()> {
        let mut line = serde_json::to_vec(handshake)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push(b'\n');
        self.enqueue_line(line, None).await
    }

    pub async fn call(&self, op: &str, params: Value) -> HubResult<Value> {
        if self.shutdown.is_cancelled() {
            return Err(HubError::CdsUnavailable(
                "gateway is shutting down".to_string(),
            ));
        }

        let deadline = Instant::now() + self.timeout;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.insert(id, tx);
        }
        let _guard = PendingGuard {
            id,
            pending: self.pending.clone(),
        };

        let mut line = serde_json::to_vec(&HostCallFrame {
            frame_type: "host_call",
            id,
            op,
            params,
        })
        .map_err(|e| HubError::Internal(format!("failed to serialize host_call '{op}': {e}")))?;
        line.push(b'\n');

        if let Err(err) = self.enqueue_line(line, Some(deadline)).await {
            return Err(match err.kind() {
                io::ErrorKind::TimedOut => HubError::GatewayTimeout(format!(
                    "host call '{op}' timed out after {}s while writing to host pipe",
                    self.timeout.as_secs()
                )),
                io::ErrorKind::Interrupted => {
                    HubError::CdsUnavailable(format!("gateway shutting down while writing '{op}'"))
                }
                _ => HubError::BadGateway(format!("failed to write host_call '{op}': {err}")),
            });
        }

        let result = tokio::select! {
            res = rx => res.map_err(|_| HubError::CdsUnavailable(format!("host pipe closed while awaiting '{op}'")))?,
            () = tokio::time::sleep_until(deadline) => {
                return Err(HubError::GatewayTimeout(format!(
                    "host call '{op}' timed out after {}s",
                    self.timeout.as_secs()
                )));
            }
            () = self.shutdown.cancelled() => {
                return Err(HubError::CdsUnavailable(format!(
                    "gateway shutting down while awaiting '{op}'"
                )));
            }
        };

        if result.ok {
            let mut data = result.data.unwrap_or_else(|| json!({ "ok": true }));
            if let Some(obj) = data.as_object_mut() {
                obj.entry("ok".to_string()).or_insert(Value::Bool(true));
            }
            Ok(data)
        } else {
            let status = result
                .status
                .and_then(|code| StatusCode::from_u16(code).ok())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            let message = result
                .message
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| {
                    format!("host action '{op}' failed with HTTP {}", status.as_u16())
                });
            Err(HubError::from_upstream(
                status,
                result.code.as_deref(),
                message,
                None,
                None,
            ))
        }
    }

    pub fn resolve(&self, frame: HostResultFrame) {
        let sender = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&frame.id);
        if let Some(tx) = sender {
            let _ = tx.send(frame);
        } else {
            tracing::debug!(
                id = frame.id,
                "ignoring host_result for unknown or timed-out id"
            );
        }
    }

    pub fn cancel_all(&self) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.clear();
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;

    #[derive(Clone, Default)]
    struct SharedBuf(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedBuf {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn host_pipe_correlates_out_of_order_results_preserves_subcodes_and_cleans_timeouts() {
        let buf = SharedBuf::default();
        let shutdown = CancellationToken::new();
        let pipe = HostPipeClient::with_writer(
            Box::new(buf.clone()),
            shutdown.clone(),
            Duration::from_millis(60),
        );

        let p1 = pipe.clone();
        let c1 =
            tokio::spawn(async move { p1.call("topic.archive", json!({ "topicId": "t1" })).await });
        let p2 = pipe.clone();
        let c2 =
            tokio::spawn(
                async move { p2.call("topic.unarchive", json!({ "topicId": "t2" })).await },
            );

        // Wait until both calls are registered & flushed by the dedicated writer thread.
        for _ in 0..40 {
            let line_count = String::from_utf8_lossy(&buf.0.lock().unwrap())
                .lines()
                .count();
            if pipe.pending_count() == 2 && line_count == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(pipe.pending_count(), 2);

        let written = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
        let lines: Vec<Value> = written
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        let id_archive = lines.iter().find(|v| v["op"] == "topic.archive").unwrap()["id"]
            .as_u64()
            .unwrap();
        let id_unarchive = lines.iter().find(|v| v["op"] == "topic.unarchive").unwrap()["id"]
            .as_u64()
            .unwrap();

        // Resolve out of order: unarchive succeeds, archive fails with structured 409 topic_busy.
        pipe.resolve(HostResultFrame {
            id: id_unarchive,
            ok: true,
            data: Some(json!({ "ok": true })),
            status: None,
            code: None,
            message: None,
        });
        pipe.resolve(HostResultFrame {
            id: id_archive,
            ok: false,
            data: None,
            status: Some(409),
            code: Some("topic_busy".to_string()),
            message: Some("话题正在回复中".to_string()),
        });

        let r2 = c2.await.unwrap().unwrap();
        assert_eq!(r2["ok"], true);

        let err1 = c1.await.unwrap().unwrap_err();
        let resp1 = err1.into_response();
        assert_eq!(resp1.status(), StatusCode::CONFLICT);
        let body1 = axum::body::to_bytes(resp1.into_body(), usize::MAX)
            .await
            .unwrap();
        let body_json: Value = serde_json::from_slice(&body1).unwrap();
        assert_eq!(body_json["error"]["code"], "topic_busy");
        assert_eq!(body_json["error"]["retryable"], false);
        assert_eq!(pipe.pending_count(), 0);

        // Timeout cleans pending map cleanly.
        let timeout_err = pipe.call("owner.create", json!({})).await.unwrap_err();
        assert_eq!(
            timeout_err.into_response().status(),
            StatusCode::GATEWAY_TIMEOUT
        );
        assert_eq!(pipe.pending_count(), 0);

        shutdown.cancel();
    }

    struct BlockingFirstWrite {
        buf: Arc<Mutex<Vec<u8>>>,
        entered_tx: Option<std::sync::mpsc::Sender<()>>,
        release_rx: Option<std::sync::mpsc::Receiver<()>>,
    }

    impl Write for BlockingFirstWrite {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            if let Some(tx) = self.entered_tx.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release_rx.take() {
                let _ = rx.recv();
            }
            self.buf.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn writer_skips_queued_jobs_cancelled_by_timeout_or_caller_drop() {
        let out = Arc::new(Mutex::new(Vec::<u8>::new()));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let shutdown = CancellationToken::new();

        let pipe = HostPipeClient::with_writer(
            Box::new(BlockingFirstWrite {
                buf: out.clone(),
                entered_tx: Some(entered_tx),
                release_rx: Some(release_rx),
            }),
            shutdown.clone(),
            Duration::from_millis(20),
        );

        // First write enters the blocking writer and holds it while a second call enqueues & times out.
        let pipe_first = pipe.clone();
        let first_task = tokio::spawn(async move {
            let _ = pipe_first.emit_ready(&json!({ "type": "ready" })).await;
        });
        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();

        // Second call enqueues into `write_tx`, then times out waiting for flush ack -> sets `cancelled = true`.
        let err = pipe
            .call("topic.create", json!({ "topicId": "should_not_write" }))
            .await
            .unwrap_err();
        assert_eq!(err.into_response().status(), StatusCode::GATEWAY_TIMEOUT);

        // Third call after releasing the writer should still be written normally (before response timeout).
        let _ = release_tx.send(());
        first_task.await.unwrap();

        // Give writer thread a brief yield to drain the cancelled job from `write_rx`.
        let _ = pipe.emit_ready(&json!({ "type": "fence" })).await;

        let written = String::from_utf8(out.lock().unwrap().clone()).unwrap();
        assert!(written.contains("\"ready\""));
        assert!(written.contains("\"fence\""));
        assert!(
            !written.contains("should_not_write"),
            "cancelled WriteJob must never be flushed to stdout: {written}"
        );

        shutdown.cancel();
    }
}
