use std::{
    io::Write,
    str::FromStr,
    time::{Duration, Instant},
};

use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{
        header::{CACHE_CONTROL, CONTENT_TYPE},
        HeaderName, HeaderValue, Response, StatusCode,
    },
    Json,
};
use futures::StreamExt;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vcp_hub_contract::dto::{
    HubBulkMessagesRequest, HubBulkMode, HubBulkTopicSelector, HubOwnerType,
};

use crate::config::{validate_segment, HubError, HubResult};

use super::AppState;

const BULK_OUT_CHUNK_BYTES: usize = 64 * 1024;
const BULK_FLUSH_MIN_BYTES: usize = 32 * 1024;
const BULK_FLUSH_MAX_AGE: Duration = Duration::from_millis(120);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExternalBulkRequest {
    mode: String,
    #[serde(default)]
    hub_epoch: Option<String>,
    #[serde(default)]
    topics: Option<Vec<ExternalBulkTopicSelector>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalBulkTopicSelector {
    owner_type: String,
    owner_id: String,
    topic_id: String,
    #[serde(default)]
    since_seq: Option<u64>,
}

struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub(super) async fn hub_bulk_messages(
    State(state): State<AppState>,
    Json(req): Json<ExternalBulkRequest>,
) -> HubResult<Response<Body>> {
    let mode = match req.mode.as_str() {
        "all" => HubBulkMode::All,
        "topics" => HubBulkMode::Topics,
        other => {
            return Err(HubError::BadRequest(format!(
                "unsupported bulk mode '{other}'; expected 'all' or 'topics'"
            )));
        }
    };

    let mut topics = Vec::new();
    if let Some(raw_topics) = req.topics {
        topics.reserve(raw_topics.len());
        for selector in raw_topics {
            let owner_type = HubOwnerType::from_str(&selector.owner_type).map_err(|_| {
                HubError::BadRequest(format!(
                    "unsupported ownerType '{}'; expected 'agent' or 'group'",
                    selector.owner_type
                ))
            })?;
            validate_segment("ownerId", &selector.owner_id)?;
            validate_segment("topicId", &selector.topic_id)?;
            topics.push(HubBulkTopicSelector {
                owner_type,
                owner_id: selector.owner_id,
                topic_id: selector.topic_id,
                since_seq: selector.since_seq,
            });
        }
    }

    let cds_req = HubBulkMessagesRequest {
        mode,
        hub_epoch: req.hub_epoch.filter(|s| !s.is_empty()),
        topics,
    };

    // Upstream non-2xx errors are mapped before returning HTTP 200.
    let upstream = state.cds.stream_bulk_messages(&cds_req).await?;

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
    let (raw_tx, raw_rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
    let zstd_level = state.bulk_zstd_level;
    let gateway_shutdown = state.shutdown.clone();
    let stream_cancel = gateway_shutdown.child_token();

    // CDS `/v1/hub/bulk/messages` already outputs final `HubBulkFrame` NDJSON bytes.
    // Feed raw byte chunks directly into the Zstd encoder on the blocking pool with
    // zero line parsing, zero JSON deserialization, and zero duplicate SHA-256.
    let worker_cancel = stream_cancel.clone();
    let worker_shutdown = gateway_shutdown.clone();
    let worker_tx = tx.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(error) = compress_bulk_blocking(
            raw_rx,
            &worker_tx,
            zstd_level,
            &worker_cancel,
            &worker_shutdown,
        ) {
            tracing::warn!(error = %error, "bulk message zstd streaming pipeline aborted");
            let _ = worker_tx.blocking_send(Err(error));
        }
    });

    let pump_cancel = stream_cancel.clone();
    let pump_shutdown = gateway_shutdown;
    tokio::spawn(async move {
        let mut byte_stream = upstream.bytes_stream();
        loop {
            let next_chunk = tokio::select! {
                () = pump_cancel.cancelled() => {
                    if pump_shutdown.is_cancelled() {
                        let _ = raw_tx
                            .send(Err(std::io::Error::new(
                                std::io::ErrorKind::Interrupted,
                                "gateway shutting down",
                            )))
                            .await;
                    }
                    break;
                }
                chunk = byte_stream.next() => chunk,
            };
            match next_chunk {
                Some(Ok(bytes)) => {
                    if raw_tx.send(Ok(bytes)).await.is_err() {
                        break;
                    }
                }
                Some(Err(error)) => {
                    let _ = raw_tx
                        .send(Err(std::io::Error::other(format!(
                            "CDS stream error: {error}"
                        ))))
                        .await;
                    break;
                }
                None => break,
            }
        }
    });

    let drop_guard = CancelOnDrop(stream_cancel);
    let stream = futures::stream::unfold((rx, drop_guard), |(mut rx, guard)| async move {
        rx.recv().await.map(|item| (item, (rx, guard)))
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(
            CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson+zstd"),
        )
        .header(CACHE_CONTROL, HeaderValue::from_static("no-store"))
        .header(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        )
        .body(Body::from_stream(stream))
        .map_err(|e| HubError::Internal(e.to_string()))
}

fn compress_bulk_blocking(
    mut raw_rx: mpsc::Receiver<Result<Bytes, std::io::Error>>,
    tx: &mpsc::Sender<Result<Bytes, std::io::Error>>,
    zstd_level: i32,
    cancel: &CancellationToken,
    gateway_shutdown: &CancellationToken,
) -> Result<(), std::io::Error> {
    let mut encoder =
        zstd::stream::write::Encoder::new(Vec::with_capacity(BULK_OUT_CHUNK_BYTES), zstd_level)?;
    encoder.include_checksum(true)?;

    let mut uncompressed_since_flush = 0usize;
    let mut last_flush_at = Instant::now();
    let mut ended_on_newline = false;

    while let Some(first_res) = raw_rx.blocking_recv() {
        if cancel.is_cancelled() {
            if gateway_shutdown.is_cancelled() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "gateway shutting down",
                ));
            }
            return Ok(());
        }

        let mut pending_chunk = Some(first_res);
        while let Some(chunk_res) = pending_chunk.take() {
            let chunk = chunk_res?;
            if !chunk.is_empty() {
                encoder.write_all(&chunk)?;
                uncompressed_since_flush = uncompressed_since_flush.saturating_add(chunk.len());
                ended_on_newline = chunk.last() == Some(&b'\n');
            }

            if encoder.get_ref().len() >= BULK_OUT_CHUNK_BYTES {
                let out =
                    std::mem::replace(encoder.get_mut(), Vec::with_capacity(BULK_OUT_CHUNK_BYTES));
                if tx.blocking_send(Ok(Bytes::from(out))).is_err() {
                    return Ok(());
                }
            }

            if uncompressed_since_flush < BULK_OUT_CHUNK_BYTES {
                if let Ok(next) = raw_rx.try_recv() {
                    pending_chunk = Some(next);
                }
            }
        }

        let should_flush = uncompressed_since_flush > 0
            && ((ended_on_newline && uncompressed_since_flush >= BULK_FLUSH_MIN_BYTES)
                || last_flush_at.elapsed() >= BULK_FLUSH_MAX_AGE);
        if should_flush {
            encoder.flush()?;
            uncompressed_since_flush = 0;
            last_flush_at = Instant::now();
        }

        if !encoder.get_ref().is_empty()
            && (should_flush || encoder.get_ref().len() >= BULK_OUT_CHUNK_BYTES)
        {
            let out =
                std::mem::replace(encoder.get_mut(), Vec::with_capacity(BULK_OUT_CHUNK_BYTES));
            if tx.blocking_send(Ok(Bytes::from(out))).is_err() {
                return Ok(());
            }
        }
    }

    let tail = encoder.finish()?;
    if !tail.is_empty() {
        let _ = tx.blocking_send(Ok(Bytes::from(tail)));
    }
    Ok(())
}
