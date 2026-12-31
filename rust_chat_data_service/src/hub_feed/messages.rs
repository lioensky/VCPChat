//! Topic message window slicing (`latest` / `before_ordinal` / `after_ordinal` / `around_msg_id`)
//! and unified `(hub_epoch, since_seq)` incremental deltas.

use axum::{
    extract::{Path as AxumPath, Query, State},
    Json,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::value::RawValue;
use vcp_hub_contract::{is_incremental_seq_valid, is_valid_hub_segment, SINCE_SEQ_MAX_CHANGES};

use super::dto::{query_live_visible_messages, HubTopicMessagesQuery, HubTopicMessagesResponse};
use crate::{
    domain::OwnerType,
    error::{ServiceError, ServiceResult},
    protocol::AppState,
    storage::{is_hub_allowed_owner, read_hub_meta},
};

#[derive(Debug)]
enum TopicMessageMode {
    Latest {
        limit: usize,
    },
    BeforeOrdinal {
        ordinal: i64,
        limit: usize,
    },
    AfterOrdinal {
        ordinal: i64,
        limit: usize,
    },
    AroundMsgId {
        msg_id: String,
        before: usize,
        after: usize,
    },
    SinceSeq {
        since_seq: u64,
        hub_epoch: Option<String>,
    },
}

fn resolve_topic_message_mode(query: HubTopicMessagesQuery) -> ServiceResult<TopicMessageMode> {
    let selectors = usize::from(query.before_ordinal.is_some())
        + usize::from(query.after_ordinal.is_some())
        + usize::from(query.around_msg_id.is_some())
        + usize::from(query.since_seq.is_some());
    if selectors > 1 {
        return Err(ServiceError::InvalidRequest(
            "only one pagination mode selector may be provided".to_string(),
        ));
    }
    let limit = query.limit.unwrap_or(30).clamp(1, 100);
    if let Some(ordinal) = query.before_ordinal {
        if !matches!(query.mode.as_deref(), None | Some("before_ordinal")) {
            return Err(ServiceError::InvalidRequest(
                "mode conflicts with before_ordinal".to_string(),
            ));
        }
        return Ok(TopicMessageMode::BeforeOrdinal { ordinal, limit });
    }
    if let Some(ordinal) = query.after_ordinal {
        if !matches!(query.mode.as_deref(), None | Some("after_ordinal")) {
            return Err(ServiceError::InvalidRequest(
                "mode conflicts with after_ordinal".to_string(),
            ));
        }
        return Ok(TopicMessageMode::AfterOrdinal { ordinal, limit });
    }
    if let Some(msg_id) = query.around_msg_id {
        if !matches!(query.mode.as_deref(), None | Some("around_msg_id")) {
            return Err(ServiceError::InvalidRequest(
                "mode conflicts with around_msg_id".to_string(),
            ));
        }
        if msg_id.is_empty() {
            return Err(ServiceError::InvalidRequest(
                "around_msg_id must be non-empty".to_string(),
            ));
        }
        let before = query.before.unwrap_or(limit / 2).min(100);
        let after = query.after.unwrap_or(limit.saturating_sub(before)).min(100);
        return Ok(TopicMessageMode::AroundMsgId {
            msg_id,
            before,
            after,
        });
    }
    if let Some(since_seq) = query.since_seq {
        if !matches!(query.mode.as_deref(), None | Some("since_seq")) {
            return Err(ServiceError::InvalidRequest(
                "mode conflicts with since_seq".to_string(),
            ));
        }
        return Ok(TopicMessageMode::SinceSeq {
            since_seq,
            hub_epoch: query.hub_epoch,
        });
    }
    if !matches!(query.mode.as_deref(), None | Some("latest")) {
        return Err(ServiceError::InvalidRequest(format!(
            "unsupported topic message mode: {}",
            query.mode.as_deref().unwrap_or_default()
        )));
    }
    Ok(TopicMessageMode::Latest { limit })
}

pub(crate) async fn hub_topic_messages(
    State(state): State<AppState>,
    AxumPath((raw_owner_type, owner_id, topic_id)): AxumPath<(String, String, String)>,
    Query(query): Query<HubTopicMessagesQuery>,
) -> ServiceResult<Json<HubTopicMessagesResponse>> {
    let owner_type: OwnerType = raw_owner_type.parse()?;
    if !is_valid_hub_segment(&owner_id) || !is_valid_hub_segment(&topic_id) {
        return Err(ServiceError::InvalidRequest(
            "invalid ownerId or topicId".to_string(),
        ));
    }
    let mode = resolve_topic_message_mode(query)?;

    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let response =
        tokio::task::spawn_blocking(move || -> ServiceResult<HubTopicMessagesResponse> {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Deferred)
                .map_err(ServiceError::internal)?;
            let (hub_epoch, latest_seq) = read_hub_meta(&tx).map_err(ServiceError::internal)?;

            struct TopicRowMeta {
                topic_row_id: i64,
                raw_topic_seq: i64,
                raw_reset_seq: i64,
                remote_msg_count: i64,
                is_sidechat: i64,
                is_archived: i64,
                topic_deleted: Option<i64>,
                owner_mode: String,
                owner_deleted: Option<i64>,
            }

            let topic_row: Option<TopicRowMeta> = tx
                .query_row(
                    "SELECT t.topic_row_id, t.msg_change_seq, t.history_reset_seq,
                            t.hub_message_count, t.is_sidechat, t.is_archived,
                            t.deleted_at, o.owner_mode, o.deleted_at
                     FROM topics t
                     INNER JOIN owners o
                       ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
                     WHERE t.owner_type = ?1 AND t.owner_id = ?2 AND t.topic_id = ?3",
                    params![owner_type.as_str(), owner_id, topic_id],
                    |row| {
                        Ok(TopicRowMeta {
                            topic_row_id: row.get(0)?,
                            raw_topic_seq: row.get(1)?,
                            raw_reset_seq: row.get(2)?,
                            remote_msg_count: row.get(3)?,
                            is_sidechat: row.get(4)?,
                            is_archived: row.get(5)?,
                            topic_deleted: row.get(6)?,
                            owner_mode: row.get(7)?,
                            owner_deleted: row.get(8)?,
                        })
                    },
                )
                .optional()
                .map_err(ServiceError::internal)?;

            let Some(TopicRowMeta {
                topic_row_id,
                raw_topic_seq,
                raw_reset_seq,
                remote_msg_count,
                is_sidechat,
                is_archived,
                topic_deleted,
                owner_mode,
                owner_deleted,
            }) = topic_row
            else {
                return Err(ServiceError::NotFound("topic not found".to_string()));
            };
            if topic_deleted.is_some()
                || owner_deleted.is_some()
                || is_sidechat != 0
                || is_archived != 0
                || !is_hub_allowed_owner(owner_type, &owner_mode)
            {
                return Err(ServiceError::NotFound("topic not found".to_string()));
            }

            let topic_seq = raw_topic_seq.max(0) as u64;
            let history_reset_seq = raw_reset_seq.max(0) as u64;
            let owner_type_str = owner_type.as_str();

            let result = match mode {
                TopicMessageMode::Latest { limit } => {
                    let mut rows = query_live_visible_messages(
                        &tx,
                        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                                content, timestamp, updated_at, finish_reason,
                                content_hash, extra_json
                         FROM messages
                         WHERE topic_row_id=?1
                           AND deleted_at IS NULL AND hub_visible = 1
                         ORDER BY hub_ordinal DESC
                         LIMIT ?2",
                        params![topic_row_id, limit as i64],
                        owner_type_str,
                        &owner_id,
                    )
                    .map_err(ServiceError::internal)?;
                    rows.reverse();
                    let range_start = rows.first().map(|(ord, _)| *ord);
                    let range_end = rows.last().map(|(ord, _)| *ord);
                    HubTopicMessagesResponse {
                        hub_epoch,
                        history_reset_seq,
                        remote_msg_count,
                        topic_seq,
                        range_start,
                        range_end,
                        messages: rows.into_iter().map(|(_, raw)| raw).collect(),
                        deleted_ids: Vec::new(),
                        history_reset: false,
                        too_many_changes: false,
                    }
                }
                TopicMessageMode::BeforeOrdinal { ordinal, limit } => {
                    let mut rows = query_live_visible_messages(
                        &tx,
                        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                                content, timestamp, updated_at, finish_reason,
                                content_hash, extra_json
                         FROM messages
                         WHERE topic_row_id=?1
                           AND deleted_at IS NULL AND hub_visible = 1 AND hub_ordinal < ?2
                         ORDER BY hub_ordinal DESC
                         LIMIT ?3",
                        params![topic_row_id, ordinal, limit as i64],
                        owner_type_str,
                        &owner_id,
                    )
                    .map_err(ServiceError::internal)?;
                    rows.reverse();
                    let range_start = rows.first().map(|(ord, _)| *ord);
                    let range_end = rows.last().map(|(ord, _)| *ord);
                    HubTopicMessagesResponse {
                        hub_epoch,
                        history_reset_seq,
                        remote_msg_count,
                        topic_seq,
                        range_start,
                        range_end,
                        messages: rows.into_iter().map(|(_, raw)| raw).collect(),
                        deleted_ids: Vec::new(),
                        history_reset: false,
                        too_many_changes: false,
                    }
                }
                TopicMessageMode::AfterOrdinal { ordinal, limit } => {
                    let rows = query_live_visible_messages(
                        &tx,
                        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                                content, timestamp, updated_at, finish_reason,
                                content_hash, extra_json
                         FROM messages
                         WHERE topic_row_id=?1
                           AND deleted_at IS NULL AND hub_visible = 1 AND hub_ordinal > ?2
                         ORDER BY hub_ordinal ASC
                         LIMIT ?3",
                        params![topic_row_id, ordinal, limit as i64],
                        owner_type_str,
                        &owner_id,
                    )
                    .map_err(ServiceError::internal)?;
                    let range_start = rows.first().map(|(ord, _)| *ord);
                    let range_end = rows.last().map(|(ord, _)| *ord);
                    HubTopicMessagesResponse {
                        hub_epoch,
                        history_reset_seq,
                        remote_msg_count,
                        topic_seq,
                        range_start,
                        range_end,
                        messages: rows.into_iter().map(|(_, raw)| raw).collect(),
                        deleted_ids: Vec::new(),
                        history_reset: false,
                        too_many_changes: false,
                    }
                }
                TopicMessageMode::AroundMsgId {
                    msg_id,
                    before,
                    after,
                } => {
                    let anchor_ordinal: Option<i64> = tx
                        .query_row(
                            "SELECT hub_ordinal FROM messages
                             WHERE topic_row_id=?1 AND msg_id=?2
                               AND deleted_at IS NULL AND hub_visible = 1",
                            params![topic_row_id, msg_id],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(ServiceError::internal)?
                        .flatten();
                    let Some(anchor_ordinal) = anchor_ordinal else {
                        return Err(ServiceError::NotFound(
                            "anchor message not found".to_string(),
                        ));
                    };
                    let mut rows = if before > 0 {
                        let mut before_rows = query_live_visible_messages(
                            &tx,
                            "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                                    content, timestamp, updated_at, finish_reason,
                                    content_hash, extra_json
                             FROM messages
                             WHERE topic_row_id=?1
                               AND deleted_at IS NULL AND hub_visible = 1 AND hub_ordinal < ?2
                             ORDER BY hub_ordinal DESC
                             LIMIT ?3",
                            params![topic_row_id, anchor_ordinal, before as i64],
                            owner_type_str,
                            &owner_id,
                        )
                        .map_err(ServiceError::internal)?;
                        before_rows.reverse();
                        before_rows
                    } else {
                        Vec::new()
                    };
                    let after_rows = query_live_visible_messages(
                        &tx,
                        "SELECT hub_ordinal, msg_id, role, speaker_name, speaker_agent_id,
                                content, timestamp, updated_at, finish_reason,
                                content_hash, extra_json
                         FROM messages
                         WHERE topic_row_id=?1
                           AND deleted_at IS NULL AND hub_visible = 1 AND hub_ordinal >= ?2
                         ORDER BY hub_ordinal ASC
                         LIMIT ?3",
                        params![topic_row_id, anchor_ordinal, (after + 1) as i64],
                        owner_type_str,
                        &owner_id,
                    )
                    .map_err(ServiceError::internal)?;
                    rows.extend(after_rows);
                    let range_start = rows.first().map(|(ord, _)| *ord);
                    let range_end = rows.last().map(|(ord, _)| *ord);
                    HubTopicMessagesResponse {
                        hub_epoch,
                        history_reset_seq,
                        remote_msg_count,
                        topic_seq,
                        range_start,
                        range_end,
                        messages: rows.into_iter().map(|(_, raw)| raw).collect(),
                        deleted_ids: Vec::new(),
                        history_reset: false,
                        too_many_changes: false,
                    }
                }
                TopicMessageMode::SinceSeq {
                    since_seq,
                    hub_epoch: req_epoch,
                } => {
                    // P0-8: Require exact epoch match and `history_reset_seq <= since_seq <= latest_seq`.
                    if !is_incremental_seq_valid(
                        req_epoch.as_deref(),
                        &hub_epoch,
                        since_seq,
                        history_reset_seq,
                        latest_seq,
                    ) {
                        HubTopicMessagesResponse {
                            hub_epoch,
                            history_reset_seq,
                            remote_msg_count,
                            topic_seq,
                            range_start: None,
                            range_end: None,
                            messages: Vec::new(),
                            deleted_ids: Vec::new(),
                            history_reset: true,
                            too_many_changes: false,
                        }
                    } else {
                        let since_seq_i64 = i64::try_from(since_seq).unwrap_or(i64::MAX);
                        enum DeltaRow {
                            Deleted(String),
                            Visible {
                                ordinal: i64,
                                projected: Box<RawValue>,
                            },
                        }
                        let mut stmt = tx
                            .prepare(
                                "SELECT COALESCE(hub_ordinal, -1), msg_id, role, speaker_name,
                                        speaker_agent_id, content, timestamp, updated_at,
                                        finish_reason, content_hash, extra_json,
                                        deleted_at, hub_visible
                                 FROM messages
                                 WHERE topic_row_id=?1 AND change_seq > ?2
                                 ORDER BY change_seq ASC
                                 LIMIT ?3",
                            )
                            .map_err(ServiceError::internal)?;
                        let changed_rows: Vec<DeltaRow> = stmt
                            .query_map(
                                params![
                                    topic_row_id,
                                    since_seq_i64,
                                    (SINCE_SEQ_MAX_CHANGES + 1) as i64
                                ],
                                |row| {
                                    let deleted_at: Option<i64> = row.get(11)?;
                                    let hub_visible = row.get::<_, i64>(12)? != 0;
                                    if deleted_at.is_some() || !hub_visible {
                                        let msg_id: String = row.get(1)?;
                                        return Ok(DeltaRow::Deleted(msg_id));
                                    }
                                    let (ordinal, projected) =
                                        super::dto::serialize_visible_message_row(
                                            row,
                                            owner_type_str,
                                            &owner_id,
                                        )?;
                                    Ok(DeltaRow::Visible { ordinal, projected })
                                },
                            )
                            .map_err(ServiceError::internal)?
                            .collect::<rusqlite::Result<_>>()
                            .map_err(ServiceError::internal)?;
                        drop(stmt);

                        if changed_rows.len() > SINCE_SEQ_MAX_CHANGES {
                            HubTopicMessagesResponse {
                                hub_epoch,
                                history_reset_seq,
                                remote_msg_count,
                                topic_seq,
                                range_start: None,
                                range_end: None,
                                messages: Vec::new(),
                                deleted_ids: Vec::new(),
                                history_reset: false,
                                too_many_changes: true,
                            }
                        } else {
                            let mut visible_rows: Vec<(i64, Box<RawValue>)> = Vec::new();
                            let mut deleted_ids = Vec::new();
                            for item in changed_rows {
                                match item {
                                    DeltaRow::Deleted(msg_id) => deleted_ids.push(msg_id),
                                    DeltaRow::Visible { ordinal, projected } => {
                                        visible_rows.push((ordinal, projected));
                                    }
                                }
                            }
                            visible_rows.sort_unstable_by_key(|(ord, _)| *ord);
                            let range_start = visible_rows.first().map(|(ord, _)| *ord);
                            let range_end = visible_rows.last().map(|(ord, _)| *ord);
                            HubTopicMessagesResponse {
                                hub_epoch,
                                history_reset_seq,
                                remote_msg_count,
                                topic_seq,
                                range_start,
                                range_end,
                                messages: visible_rows.into_iter().map(|(_, raw)| raw).collect(),
                                deleted_ids,
                                history_reset: false,
                                too_many_changes: false,
                            }
                        }
                    }
                }
            };

            tx.commit().map_err(ServiceError::internal)?;
            Ok(result)
        })
        .await
        .map_err(ServiceError::internal)??;
    Ok(Json(response))
}
