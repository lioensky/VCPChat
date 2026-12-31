//! Dedicated non-pooled NDJSON bulk message export (`POST /v1/hub/bulk/messages`).

use std::collections::HashSet;

use anyhow::Result;
use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{header::CONTENT_TYPE, HeaderValue},
    response::Response,
    Json,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use tokio::sync::mpsc;
use vcp_hub_contract::{is_incremental_seq_valid, is_valid_hub_segment};

use super::dto::{
    parse_hub_owner_type, BulkTopicEndFrame, BulkTopicStartFrame, HubBulkMessagesRequest,
    HubBulkMode, HubOwnerType,
};
use crate::{
    domain::TopicKey,
    error::{ServiceError, ServiceResult},
    protocol::AppState,
    storage::{read_hub_meta, HUB_ALLOWED_OWNER_SQL},
};

const BULK_CHUNK_FLUSH_BYTES: usize = 64 * 1024;

pub(crate) async fn hub_bulk_messages(
    State(state): State<AppState>,
    Json(request): Json<HubBulkMessagesRequest>,
) -> ServiceResult<Response> {
    if request.mode == HubBulkMode::Topics {
        if request.topics.is_empty() {
            return Err(ServiceError::InvalidRequest(
                "bulk messages mode 'topics' requires at least one topic".to_string(),
            ));
        }
        let mut seen = HashSet::with_capacity(request.topics.len());
        for topic in &request.topics {
            if !is_valid_hub_segment(&topic.owner_id) || !is_valid_hub_segment(&topic.topic_id) {
                return Err(ServiceError::InvalidRequest(
                    "bulk topic selector requires valid ownerId and topicId".to_string(),
                ));
            }
            let key = TopicKey {
                owner_type: topic.owner_type.into(),
                owner_id: topic.owner_id.clone(),
                topic_id: topic.topic_id.clone(),
            };
            if !seen.insert(key) {
                return Err(ServiceError::InvalidRequest(
                    "bulk topic selectors contain a duplicate topic".to_string(),
                ));
            }
        }
    }

    let mut conn = state
        .reconciler
        .database()
        .acquire_bulk_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let (tx_chunks, rx_chunks) = mpsc::channel::<std::result::Result<Bytes, std::io::Error>>(16);

    tokio::task::spawn_blocking(move || {
        if let Err(error) = stream_bulk_messages(&mut conn, request, &tx_chunks) {
            tracing::warn!(error = ?error, "hub bulk messages stream stopped with error");
            let _ = tx_chunks.blocking_send(Err(std::io::Error::other(error.to_string())));
        }
    });

    let stream = futures::stream::unfold(rx_chunks, |mut rx| async move {
        let item = rx.recv().await?;
        Some((item, rx))
    });
    let mut response = Response::new(Body::from_stream(stream));
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    Ok(response)
}

fn stream_bulk_messages(
    conn: &mut rusqlite::Connection,
    request: HubBulkMessagesRequest,
    tx_chunks: &mpsc::Sender<std::result::Result<Bytes, std::io::Error>>,
) -> Result<()> {
    struct BulkTopicMeta {
        topic_row_id: i64,
        owner_type: HubOwnerType,
        owner_id: String,
        topic_id: String,
        topic_seq: u64,
        history_reset_seq: u64,
        remote_msg_count: i64,
        since_seq: Option<u64>,
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let (hub_epoch, latest_seq) = read_hub_meta(&tx)?;
    let req_epoch = request.hub_epoch.as_deref();

    let topics: Vec<BulkTopicMeta> = match request.mode {
        HubBulkMode::All => {
            let sql = format!(
                "SELECT t.topic_row_id, t.owner_type, t.owner_id, t.topic_id, t.msg_change_seq,
                        t.history_reset_seq, t.hub_message_count
                 FROM topics t
                 INNER JOIN owners o
                   ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
                 WHERE t.deleted_at IS NULL
                   AND t.is_sidechat = 0
                   AND t.is_archived = 0
                   AND o.deleted_at IS NULL
                   AND {HUB_ALLOWED_OWNER_SQL}
                 ORDER BY t.owner_type, t.owner_id, t.topic_id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([], |row| {
                Ok(BulkTopicMeta {
                    topic_row_id: row.get(0)?,
                    owner_type: parse_hub_owner_type(&row.get::<_, String>(1)?),
                    owner_id: row.get(2)?,
                    topic_id: row.get(3)?,
                    topic_seq: row.get::<_, i64>(4)?.max(0) as u64,
                    history_reset_seq: row.get::<_, i64>(5)?.max(0) as u64,
                    remote_msg_count: row.get(6)?,
                    since_seq: None,
                })
            })?;
            rows.collect::<rusqlite::Result<_>>()?
        }
        HubBulkMode::Topics => {
            let sql = format!(
                "SELECT t.topic_row_id, t.msg_change_seq, t.history_reset_seq, t.hub_message_count
                 FROM topics t
                 INNER JOIN owners o
                   ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
                 WHERE t.owner_type = ?1 AND t.owner_id = ?2 AND t.topic_id = ?3
                   AND t.deleted_at IS NULL
                   AND t.is_sidechat = 0
                   AND t.is_archived = 0
                   AND o.deleted_at IS NULL
                   AND {HUB_ALLOWED_OWNER_SQL}"
            );
            let mut stmt = tx.prepare(&sql)?;
            let mut selected = Vec::with_capacity(request.topics.len());
            for selector in request.topics {
                let row: Option<(i64, i64, i64, i64)> = stmt
                    .query_row(
                        params![
                            selector.owner_type.as_str(),
                            selector.owner_id,
                            selector.topic_id
                        ],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .optional()?;
                let Some((topic_row_id, change_seq, reset_seq, message_count)) = row else {
                    continue;
                };
                // P0-8: Never silently skip a live topic! Invalid epoch / out-of-range since_seq
                // falls back to full stream (`incremental: false`) below; valid unchanged topics
                // emit an empty `incremental: true` topic_start/topic_end pair.
                selected.push(BulkTopicMeta {
                    topic_row_id,
                    owner_type: selector.owner_type,
                    owner_id: selector.owner_id,
                    topic_id: selector.topic_id,
                    topic_seq: change_seq.max(0) as u64,
                    history_reset_seq: reset_seq.max(0) as u64,
                    remote_msg_count: message_count,
                    since_seq: selector.since_seq,
                });
            }
            selected
        }
    };

    let mut full_msg_stmt = tx.prepare(
        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                content, timestamp, updated_at, finish_reason, content_hash, extra_json
         FROM messages
         WHERE topic_row_id=?1
           AND deleted_at IS NULL AND hub_visible = 1
         ORDER BY hub_ordinal ASC",
    )?;
    let mut delta_msg_stmt = tx.prepare(
        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                content, timestamp, updated_at, finish_reason, content_hash, extra_json
         FROM messages
         WHERE topic_row_id=?1
           AND deleted_at IS NULL AND hub_visible = 1 AND change_seq > ?2
         ORDER BY hub_ordinal ASC",
    )?;
    let mut delta_deleted_stmt = tx.prepare(
        "SELECT msg_id
         FROM messages
         WHERE topic_row_id=?1
           AND (deleted_at IS NOT NULL OR hub_visible = 0) AND change_seq > ?2",
    )?;

    let mut buffer = Vec::<u8>::with_capacity(BULK_CHUNK_FLUSH_BYTES);
    let mut msg_buf = Vec::<u8>::with_capacity(4096);
    for topic in topics {
        let delta_since = topic.since_seq.filter(|&since| {
            since > 0
                && is_incremental_seq_valid(
                    req_epoch,
                    &hub_epoch,
                    since,
                    topic.history_reset_seq,
                    latest_seq,
                )
        });
        let incremental = delta_since.is_some();

        serde_json::to_writer(
            &mut buffer,
            &BulkTopicStartFrame {
                frame_type: "topic_start",
                owner_type: topic.owner_type,
                owner_id: &topic.owner_id,
                topic_id: &topic.topic_id,
                incremental,
                hub_epoch: &hub_epoch,
                history_reset_seq: topic.history_reset_seq,
                remote_msg_count: topic.remote_msg_count,
                topic_seq: topic.topic_seq,
            },
        )?;
        buffer.push(b'\n');

        let mut count: usize = 0;
        let mut range_start: Option<i64> = None;
        let mut range_end: Option<i64> = None;
        {
            let mut rows = match delta_since {
                Some(since) => {
                    let since_i64 = i64::try_from(since).unwrap_or(i64::MAX);
                    delta_msg_stmt.query(params![topic.topic_row_id, since_i64])?
                }
                None => full_msg_stmt.query([topic.topic_row_id])?,
            };
            while let Some(row) = rows.next()? {
                let ordinal: i64 = row.get(0)?;
                if range_start.is_none() {
                    range_start = Some(ordinal);
                }
                range_end = Some(ordinal);
                count += 1;

                let msg_id = row.get_ref(1)?.as_str()?;
                let role = row.get_ref(2)?.as_str()?;
                let speaker_name = row.get_ref(3)?.as_str_or_null()?;
                let speaker_agent_id = row.get_ref(4)?.as_str_or_null()?;
                let content = row.get_ref(5)?.as_str()?;
                let timestamp: i64 = row.get(6)?;
                let updated_at: i64 = row.get(7)?;
                let finish_reason = row.get_ref(8)?.as_str_or_null()?;
                let content_hash = row.get_ref(9)?.as_blob_or_null()?;
                let extra_json = row.get_ref(10)?.as_str_or_null()?;

                msg_buf.clear();
                vcp_hub_contract::write_hub_message_bytes(
                    &mut msg_buf,
                    msg_id,
                    role,
                    speaker_name,
                    speaker_agent_id,
                    topic.owner_type.as_str(),
                    &topic.owner_id,
                    content,
                    timestamp,
                    updated_at,
                    finish_reason,
                    ordinal,
                    content_hash,
                    extra_json,
                )?;
                write_projected_bulk_message_bytes(&mut buffer, &msg_buf);

                if buffer.len() >= BULK_CHUNK_FLUSH_BYTES {
                    let chunk =
                        std::mem::replace(&mut buffer, Vec::with_capacity(BULK_CHUNK_FLUSH_BYTES));
                    if tx_chunks.blocking_send(Ok(Bytes::from(chunk))).is_err() {
                        return Ok(());
                    }
                }
            }
        }

        let deleted_ids: Vec<String> = match delta_since {
            Some(since) => {
                let since_i64 = i64::try_from(since).unwrap_or(i64::MAX);
                delta_deleted_stmt
                    .query_map(params![topic.topic_row_id, since_i64], |row| {
                        row.get::<_, String>(0)
                    })?
                    .collect::<rusqlite::Result<_>>()?
            }
            None => Vec::new(),
        };

        serde_json::to_writer(
            &mut buffer,
            &BulkTopicEndFrame {
                frame_type: "topic_end",
                owner_type: topic.owner_type,
                owner_id: &topic.owner_id,
                topic_id: &topic.topic_id,
                incremental,
                count,
                range_start,
                range_end,
                hub_epoch: &hub_epoch,
                history_reset_seq: topic.history_reset_seq,
                remote_msg_count: topic.remote_msg_count,
                topic_seq: topic.topic_seq,
                deleted_ids,
            },
        )?;
        buffer.push(b'\n');

        if buffer.len() >= BULK_CHUNK_FLUSH_BYTES {
            let chunk = std::mem::replace(&mut buffer, Vec::with_capacity(BULK_CHUNK_FLUSH_BYTES));
            if tx_chunks.blocking_send(Ok(Bytes::from(chunk))).is_err() {
                return Ok(());
            }
        }
    }

    if !buffer.is_empty() {
        let _ = tx_chunks.blocking_send(Ok(Bytes::from(buffer)));
    }
    drop(full_msg_stmt);
    drop(delta_msg_stmt);
    drop(delta_deleted_stmt);
    tx.commit()?;
    Ok(())
}

#[inline]
fn write_projected_bulk_message_bytes(buffer: &mut Vec<u8>, projected_json: &[u8]) {
    let inner = projected_json.strip_prefix(b"{").unwrap_or(projected_json);
    if inner.first() == Some(&b'}') {
        buffer.extend_from_slice(b"{\"type\":\"message\"}\n");
    } else {
        buffer.extend_from_slice(b"{\"type\":\"message\",");
        buffer.extend_from_slice(inner);
        buffer.push(b'\n');
    }
}
