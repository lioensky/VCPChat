use std::{
    str::FromStr,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use vcp_hub_contract::dto::{
    AssignedOrdinalDto, HubOwnerType, HubTopicKey, HubTopicMutateRequest, HubTurnAppendMessage,
    HubTurnAppendRequest,
};

use crate::{
    cds::CdsChatStopResponse,
    config::{validate_owner_type, validate_segment, validate_sha256_hex, HubError, HubResult},
};

use super::{
    idempotency::{extract_op_id, idempotent_write},
    read_routes::{validate_hub_topic_key, validate_hub_topic_parts},
    AppState,
};

static FORK_TOPIC_SEQ: AtomicU64 = AtomicU64::new(1);

fn parse_hub_owner_type(value: &str) -> HubResult<HubOwnerType> {
    validate_owner_type(value)?;
    HubOwnerType::from_str(value).map_err(HubError::BadRequest)
}

// ---------- Shared Idempotent Helpers ----------

async fn idempotent_topic_mutate(
    state: &AppState,
    headers: &HeaderMap,
    route_key: &str,
    owner_type: String,
    owner_id: String,
    topic_id: String,
    mutate_req: HubTopicMutateRequest,
) -> HubResult<Json<Value>> {
    let cds = state.cds.clone();
    idempotent_write(
        &state.op_id_cache,
        headers,
        route_key,
        mutate_req,
        move |req| async move {
            let resp = cds
                .mutate_topic_message(&owner_type, &owner_id, &topic_id, &req)
                .await?;
            serde_json::to_value(resp).map_err(|e| HubError::Internal(e.to_string()))
        },
    )
    .await
}

async fn idempotent_host_call(
    state: &AppState,
    headers: &HeaderMap,
    route_key: &str,
    op: &'static str,
    reconcile_owner_type: HubOwnerType,
    reconcile_owner_id: String,
    params: Value,
) -> HubResult<Json<Value>> {
    let pipe = state.host_pipe.clone();
    let cds = state.cds.clone();
    idempotent_write(
        &state.op_id_cache,
        headers,
        route_key,
        params,
        move |params| async move {
            let res = pipe.call(op, params).await?;
            cds.reconcile_owner(Some(reconcile_owner_type), Some(&reconcile_owner_id))
                .await?;
            Ok(res)
        },
    )
    .await
}

// ---------- Bucket A: Chat Control (Direct CDS) ----------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubChatSubmitRequest {
    topic: HubTopicKey,
    #[serde(default)]
    message: Option<Value>,
    #[serde(default)]
    remove_from: Option<String>,
    #[serde(default)]
    trigger: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    immediate: Option<bool>,
    #[serde(default)]
    options: Option<Value>,
    #[serde(default)]
    surface: Option<Value>,
    #[serde(default)]
    receipt: Option<Value>,
    #[serde(default)]
    speakers: Option<Vec<String>>,
    #[serde(default)]
    remove: Option<String>,
    #[serde(default)]
    opening: Option<String>,
    #[serde(default)]
    unless_sent: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubChatSubmitResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<String>,
    replayed: bool,
    queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hub_epoch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_reset_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_msg_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    topic_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    question_ordinal: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubChatStopRequest {
    topic: HubTopicKey,
    #[serde(default)]
    retract_within_ms: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    reply: Option<String>,
    #[serde(default)]
    round: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubChatWithdrawRequest {
    topic: HubTopicKey,
    #[serde(alias = "id")]
    entry_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubChatResumeRequest {
    topic: HubTopicKey,
}

pub(super) async fn hub_chat_submit(
    State(state): State<AppState>,
    Json(req): Json<HubChatSubmitRequest>,
) -> HubResult<Json<HubChatSubmitResponse>> {
    validate_hub_topic_key(&req.topic)?;

    if req.topic.owner_type == HubOwnerType::Group && req.remove_from.is_some() {
        return Err(HubError::BadRequest(
            "removeFrom is not supported for group topics".to_string(),
        ));
    }
    if req.topic.owner_type == HubOwnerType::Agent
        && (req.speakers.is_some() || req.remove.is_some() || req.opening.is_some())
    {
        return Err(HubError::BadRequest(
            "speakers, remove, and opening are only supported for group topics".to_string(),
        ));
    }
    if let Some(ref trigger) = req.trigger {
        if trigger != "none" && trigger != "reply" {
            return Err(HubError::BadRequest(format!(
                "unsupported trigger '{trigger}'; expected 'none' or 'reply'"
            )));
        }
    }
    if let Some(ref opening) = req.opening {
        if opening != "random" && opening != "continue" {
            return Err(HubError::BadRequest(format!(
                "unsupported opening '{opening}'; expected 'random' or 'continue'"
            )));
        }
    }

    // Merge optional top-level `surface` into `options.surface` so CDS `Submit`
    // (`deny_unknown_fields`) receives the canonical wire shape.
    let merged_options = match (req.options, req.surface) {
        (None, None) => None,
        (None, Some(surface)) | (Some(Value::Null), Some(surface)) => {
            Some(json!({ "surface": surface }))
        }
        (Some(Value::Object(mut map)), Some(surface)) => {
            map.insert("surface".to_string(), surface);
            Some(Value::Object(map))
        }
        (Some(other), Some(_)) => {
            return Err(HubError::BadRequest(format!(
                "options must be a JSON object when surface is provided (got {other})"
            )));
        }
        (Some(options), None) => Some(options),
    };

    let mut payload = serde_json::Map::new();
    payload.insert(
        "topic".to_string(),
        serde_json::to_value(&req.topic).map_err(|e| HubError::Internal(e.to_string()))?,
    );
    if let Some(message) = req.message {
        payload.insert("message".to_string(), message);
    }
    if let Some(remove_from) = req.remove_from {
        payload.insert("removeFrom".to_string(), Value::String(remove_from));
    }
    if let Some(trigger) = req.trigger {
        payload.insert("trigger".to_string(), Value::String(trigger));
    }
    if let Some(prompt) = req.prompt {
        payload.insert("prompt".to_string(), Value::String(prompt));
    }
    if let Some(immediate) = req.immediate {
        payload.insert("immediate".to_string(), Value::Bool(immediate));
    }
    if let Some(options) = merged_options {
        payload.insert("options".to_string(), options);
    }
    if let Some(receipt) = req.receipt {
        payload.insert("receipt".to_string(), receipt);
    }
    if let Some(speakers) = req.speakers {
        payload.insert("speakers".to_string(), json!(speakers));
    }
    if let Some(remove) = req.remove {
        payload.insert("remove".to_string(), Value::String(remove));
    }
    if let Some(opening) = req.opening {
        payload.insert("opening".to_string(), Value::String(opening));
    }
    if let Some(unless_sent) = req.unless_sent {
        payload.insert("unlessSent".to_string(), Value::Bool(unless_sent));
    }

    let resp = state.cds.chat_submit(&Value::Object(payload)).await?;
    Ok(Json(HubChatSubmitResponse {
        ok: resp.ok,
        entry_id: resp.id,
        message_id: resp.message_id,
        replayed: resp.replayed,
        queued: resp.queued,
        hub_epoch: resp.hub_epoch,
        history_reset_seq: resp.history_reset_seq,
        remote_msg_count: resp.remote_msg_count,
        topic_seq: resp.topic_seq,
        question_ordinal: resp.question_ordinal,
    }))
}

pub(super) async fn hub_chat_stop(
    State(state): State<AppState>,
    Json(req): Json<HubChatStopRequest>,
) -> HubResult<Json<CdsChatStopResponse>> {
    validate_hub_topic_key(&req.topic)?;
    if let Some(ref scope) = req.scope {
        if !matches!(scope.as_str(), "all" | "round" | "reply") {
            return Err(HubError::BadRequest(format!(
                "unsupported stop scope '{scope}'; expected 'all', 'round', or 'reply'"
            )));
        }
    }
    let mut payload = serde_json::Map::new();
    payload.insert(
        "topic".to_string(),
        serde_json::to_value(&req.topic).map_err(|e| HubError::Internal(e.to_string()))?,
    );
    if let Some(ms) = req.retract_within_ms {
        payload.insert("retractWithinMs".to_string(), json!(ms));
    }
    if let Some(scope) = req.scope {
        payload.insert("scope".to_string(), Value::String(scope));
    }
    if let Some(reply) = req.reply {
        payload.insert("reply".to_string(), Value::String(reply));
    }
    if let Some(round) = req.round {
        payload.insert("round".to_string(), Value::String(round));
    }
    let resp = state.cds.chat_stop(&Value::Object(payload)).await?;
    Ok(Json(resp))
}

pub(super) async fn hub_chat_withdraw(
    State(state): State<AppState>,
    Json(req): Json<HubChatWithdrawRequest>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_key(&req.topic)?;
    let entry_id = req.entry_id.trim();
    if entry_id.is_empty() {
        return Err(HubError::BadRequest(
            "entryId must not be empty".to_string(),
        ));
    }
    let payload = json!({
        "topic": req.topic,
        "id": entry_id,
    });
    state.cds.chat_withdraw(&payload).await?;
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn hub_chat_resume(
    State(state): State<AppState>,
    Json(req): Json<HubChatResumeRequest>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_key(&req.topic)?;
    let payload = json!({ "topic": req.topic });
    state.cds.chat_resume(&payload).await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------- Bucket B: Atomic Message Mutations & Turn Replay (Direct CDS + OpIdCache) ----------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PatchMessageBody {
    content: String,
    #[serde(default)]
    updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteMessagesBody {
    msg_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TruncateAfterBody {
    anchor_msg_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AttachmentVisibilityBody {
    hidden: bool,
    #[serde(default)]
    attachment_order: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteAttachmentInput {
    #[serde(default)]
    attachment_order: Option<usize>,
}

pub(super) async fn hub_patch_message(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id, msg_id)): Path<(String, String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<PatchMessageBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    validate_segment("msgId", &msg_id)?;
    let route_key =
        format!("PATCH:/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages/{msg_id}");
    let mutate_req = HubTopicMutateRequest::PatchMessage {
        msg_id,
        content: body.content,
        updated_at: body.updated_at,
    };
    idempotent_topic_mutate(
        &state, &headers, &route_key, owner_type, owner_id, topic_id, mutate_req,
    )
    .await
}

pub(super) async fn hub_delete_messages(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<DeleteMessagesBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    if body.msg_ids.is_empty() || body.msg_ids.iter().any(|id| id.trim().is_empty()) {
        return Err(HubError::BadRequest(
            "msgIds must be a non-empty array of message IDs".to_string(),
        ));
    }
    let route_key = format!("DELETE:/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages");
    let mutate_req = HubTopicMutateRequest::DeleteMessages {
        msg_ids: body.msg_ids,
    };
    idempotent_topic_mutate(
        &state, &headers, &route_key, owner_type, owner_id, topic_id, mutate_req,
    )
    .await
}

pub(super) async fn hub_truncate_after(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<TruncateAfterBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    if body.anchor_msg_id.trim().is_empty() {
        return Err(HubError::BadRequest(
            "anchorMsgId must not be empty".to_string(),
        ));
    }
    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}/{topic_id}/truncate-after");
    let mutate_req = HubTopicMutateRequest::TruncateAfter {
        anchor_msg_id: body.anchor_msg_id,
    };
    idempotent_topic_mutate(
        &state, &headers, &route_key, owner_type, owner_id, topic_id, mutate_req,
    )
    .await
}

pub(super) async fn hub_set_attachment_visibility(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id, msg_id, hash)): Path<(
        String,
        String,
        String,
        String,
        String,
    )>,
    headers: HeaderMap,
    Json(body): Json<AttachmentVisibilityBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    validate_segment("msgId", &msg_id)?;
    let hash = validate_sha256_hex(&hash)?;
    let route_key = format!(
        "PATCH:/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages/{msg_id}/attachments/{hash}/visibility"
    );
    let mutate_req = HubTopicMutateRequest::SetAttachmentHidden {
        msg_id,
        hash,
        attachment_order: body.attachment_order,
        hidden: body.hidden,
    };
    idempotent_topic_mutate(
        &state, &headers, &route_key, owner_type, owner_id, topic_id, mutate_req,
    )
    .await
}

pub(super) async fn hub_delete_attachment(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id, msg_id, hash)): Path<(
        String,
        String,
        String,
        String,
        String,
    )>,
    Query(query): Query<DeleteAttachmentInput>,
    headers: HeaderMap,
    body_bytes: Bytes,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    validate_segment("msgId", &msg_id)?;
    let hash = validate_sha256_hex(&hash)?;

    let body_order = if body_bytes.iter().all(u8::is_ascii_whitespace) {
        None
    } else {
        let parsed: DeleteAttachmentInput = serde_json::from_slice(&body_bytes)
            .map_err(|e| HubError::BadRequest(format!("invalid delete attachment JSON: {e}")))?;
        parsed.attachment_order
    };
    let attachment_order = body_order.or(query.attachment_order);

    let route_key = format!(
        "DELETE:/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages/{msg_id}/attachments/{hash}"
    );
    let mutate_req = HubTopicMutateRequest::DeleteAttachment {
        msg_id,
        hash,
        attachment_order,
    };
    idempotent_topic_mutate(
        &state, &headers, &route_key, owner_type, owner_id, topic_id, mutate_req,
    )
    .await
}

pub(super) async fn hub_append_topic_turn(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    let has_messages = body
        .get("messages")
        .and_then(Value::as_array)
        .is_some_and(|msgs| !msgs.is_empty());
    if !body.is_object() || !has_messages {
        return Err(HubError::BadRequest(
            "turns/append body must be a JSON object with a non-empty 'messages' array".to_string(),
        ));
    }

    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}/{topic_id}/turns/append");
    let cds = state.cds.clone();
    idempotent_write(
        &state.op_id_cache,
        &headers,
        &route_key,
        body,
        move |body| async move {
            let resp = cds
                .topic_turns_append(&owner_type, &owner_id, &topic_id, &body)
                .await?;
            serde_json::to_value(resp).map_err(|e| HubError::Internal(e.to_string()))
        },
    )
    .await
}

// ---------- Atomic Continuation Fork + Turn Append (`POST /hub/topics/fork-append`) ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubForkAppendRequest {
    owner_type: String,
    owner_id: String,
    title: String,
    messages: Vec<HubTurnAppendMessage>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubForkAppendResponse {
    ok: bool,
    topic_id: String,
    created: bool,
    revision: String,
    hub_epoch: String,
    history_reset_seq: u64,
    remote_msg_count: usize,
    topic_seq: u64,
    assigned_ordinals: Vec<AssignedOrdinalDto>,
}

pub(super) async fn hub_fork_append(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<HubForkAppendRequest>,
) -> HubResult<Json<Value>> {
    let parsed_owner_type = parse_hub_owner_type(&req.owner_type)?;
    validate_segment("ownerId", &req.owner_id)?;
    let clean_title = req.title.trim().to_string();
    if clean_title.is_empty() {
        return Err(HubError::BadRequest("title must not be empty".to_string()));
    }
    if req.messages.is_empty() || req.messages.iter().any(|m| m.id.trim().is_empty()) {
        return Err(HubError::BadRequest(
            "messages must be a non-empty array with non-empty message IDs".to_string(),
        ));
    }
    let op_id_hint = extract_op_id(&headers)?;

    let pipe = state.host_pipe.clone();
    let cds = state.cds.clone();
    idempotent_write(
        &state.op_id_cache,
        &headers,
        "POST:/hub/topics/fork-append",
        req,
        move |req| async move {
            let prefix = match parsed_owner_type {
                HubOwnerType::Group => "group_topic",
                HubOwnerType::Agent => "topic",
            };
            let requested_topic_id = if let Some(ref op_id) = op_id_hint {
                let ts = req
                    .messages
                    .first()
                    .map(|m| m.timestamp.max(0))
                    .unwrap_or(0);
                let digest = hex::encode(Sha256::digest(op_id.as_bytes()));
                format!("{prefix}_{ts}_{}", &digest[..12])
            } else {
                let now_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                let seq = FORK_TOPIC_SEQ.fetch_add(1, Ordering::Relaxed);
                format!("{prefix}_{now_ms}_{seq:04x}")
            };

            let create_data = pipe
                .call(
                    "topic.create",
                    json!({
                        "ownerType": req.owner_type,
                        "ownerId": req.owner_id,
                        "topicId": requested_topic_id,
                        "title": clean_title,
                    }),
                )
                .await?;
            let actual_topic_id = create_data
                .get("topicId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&requested_topic_id)
                .to_string();
            let created = create_data
                .get("created")
                .and_then(Value::as_bool)
                .unwrap_or(true);

            cds.reconcile_owner(Some(parsed_owner_type), Some(&req.owner_id))
                .await?;

            let append_payload = HubTurnAppendRequest {
                base_msg_id: None,
                messages: req.messages,
            };
            let append_resp = match cds
                .topic_turns_append(
                    &req.owner_type,
                    &req.owner_id,
                    &actual_topic_id,
                    &append_payload,
                )
                .await
            {
                Ok(resp) => resp,
                Err(err) => {
                    if created && err.is_client_error() {
                        if let Err(rb_err) = pipe
                            .call(
                                "topic.delete",
                                json!({
                                    "ownerType": req.owner_type,
                                    "ownerId": req.owner_id,
                                    "topicId": actual_topic_id,
                                }),
                            )
                            .await
                        {
                            tracing::warn!(
                                owner_type = %req.owner_type,
                                owner_id = %req.owner_id,
                                topic_id = %actual_topic_id,
                                error = ?rb_err,
                                "best-effort rollback topic.delete failed after fork-append client error"
                            );
                        }
                        let _ = cds
                            .reconcile_owner(Some(parsed_owner_type), Some(&req.owner_id))
                            .await;
                    }
                    return Err(err);
                }
            };

            let out = HubForkAppendResponse {
                ok: true,
                topic_id: actual_topic_id,
                created,
                revision: append_resp.revision,
                hub_epoch: append_resp.hub_epoch,
                history_reset_seq: append_resp.history_reset_seq,
                remote_msg_count: append_resp.remote_msg_count,
                topic_seq: append_resp.topic_seq,
                assigned_ordinals: append_resp.assigned_ordinals,
            };
            serde_json::to_value(out).map_err(|e| HubError::Internal(e.to_string()))
        },
    )
    .await
}

// ---------- Bucket B: Entities / Topics / Branch / Archive (HostPipeClient + Reconcile Barrier + OpIdCache) ----------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateOwnerBody {
    owner_id: String,
    name: String,
    #[serde(default)]
    config: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateTopicBody {
    topic_id: String,
    title: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PatchTopicBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    unread: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BranchTopicBody {
    up_to_msg_id: String,
    new_topic_id: String,
    title: String,
}

pub(super) async fn hub_create_owner(
    State(state): State<AppState>,
    Path(owner_type): Path<String>,
    headers: HeaderMap,
    Json(body): Json<CreateOwnerBody>,
) -> HubResult<Json<Value>> {
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    validate_segment("ownerId", &body.owner_id)?;
    if body.name.trim().is_empty() {
        return Err(HubError::BadRequest(
            "owner name must not be empty".to_string(),
        ));
    }
    let route_key = format!("POST:/hub/owners/{owner_type}");
    let reconcile_owner_id = body.owner_id.clone();
    let mut params = json!({
        "ownerType": owner_type,
        "ownerId": body.owner_id,
        "name": body.name,
    });
    if let Some(config) = body.config {
        params["config"] = config;
    }
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "owner.create",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_patch_owner(
    State(state): State<AppState>,
    Path((owner_type, owner_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(patch_body): Json<Value>,
) -> HubResult<Json<Value>> {
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    validate_segment("ownerId", &owner_id)?;
    if !patch_body.is_object() {
        return Err(HubError::BadRequest(
            "owner patch body must be a JSON object".to_string(),
        ));
    }
    let route_key = format!("PATCH:/hub/owners/{owner_type}/{owner_id}");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "patch": patch_body,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "owner.patch",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_delete_owner(
    State(state): State<AppState>,
    Path((owner_type, owner_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> HubResult<Json<Value>> {
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    validate_segment("ownerId", &owner_id)?;
    let route_key = format!("DELETE:/hub/owners/{owner_type}/{owner_id}");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "owner.delete",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_create_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateTopicBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &body.topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "topicId": body.topic_id,
        "title": body.title,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.create",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_patch_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<PatchTopicBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    let route_key = format!("PATCH:/hub/topics/{owner_type}/{owner_id}/{topic_id}");
    let reconcile_owner_id = owner_id.clone();
    let mut params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "topicId": topic_id,
    });
    if let Some(title) = body.title {
        params["title"] = Value::String(title);
    }
    if let Some(unread) = body.unread {
        params["unread"] = Value::Bool(unread);
    }
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.patch",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_delete_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    let route_key = format!("DELETE:/hub/topics/{owner_type}/{owner_id}/{topic_id}");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "topicId": topic_id,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.delete",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_branch_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id, source_topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<BranchTopicBody>,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &source_topic_id)?;
    validate_hub_topic_parts(&owner_type, &owner_id, &body.new_topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    if body.up_to_msg_id.trim().is_empty() {
        return Err(HubError::BadRequest(
            "upToMsgId must not be empty".to_string(),
        ));
    }
    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}/{source_topic_id}/branch");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "sourceTopicId": source_topic_id,
        "upToMsgId": body.up_to_msg_id,
        "newTopicId": body.new_topic_id,
        "title": body.title,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.branch",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_archive_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}/{topic_id}/archive");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "topicId": topic_id,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.archive",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}

pub(super) async fn hub_unarchive_topic(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HubResult<Json<Value>> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;
    let parsed_owner_type = parse_hub_owner_type(&owner_type)?;
    let route_key = format!("POST:/hub/topics/{owner_type}/{owner_id}/{topic_id}/unarchive");
    let reconcile_owner_id = owner_id.clone();
    let params = json!({
        "ownerType": owner_type,
        "ownerId": owner_id,
        "topicId": topic_id,
    });
    idempotent_host_call(
        &state,
        &headers,
        &route_key,
        "topic.unarchive",
        parsed_owner_type,
        reconcile_owner_id,
        params,
    )
    .await
}
