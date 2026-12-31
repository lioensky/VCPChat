//! Atomic topic message mutations (`POST /v1/hub/topics/.../mutate`) and offline turn replay
//! (`POST /v1/hub/topics/.../turns/append`) built on a unified CAS edit engine and strong `ConflictKind`.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
};

use axum::{
    extract::{Path as AxumPath, State},
    Json,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use vcp_hub_contract::{
    is_hub_visible_raw_message, is_hub_visible_raw_message_value, is_valid_hub_segment,
};

use super::dto::{
    AssignedOrdinalDto, HubTopicMutateRequest, HubTopicMutateResponse, HubTurnAppendMessage,
    HubTurnAppendRequest, HubTurnAppendResponse,
};
use crate::{
    core::{raw_message_id, Edit, EditMirrorOutcome, HistorySnapshot},
    domain::{OwnerType, TopicKey},
    error::{ConflictKind, ServiceError, ServiceResult},
    protocol::AppState,
    storage::{is_hub_allowed_group_mode, is_sidechat_topic, now_ms},
    util::{is_sha256_hex, normalize_sha256_hex, MAX_SAFE_JSON_INTEGER},
};

const MAX_CAS_RETRIES: usize = 5;

enum CasPlan<T> {
    NoOp(T),
    Commit { edit: Box<Edit>, context: T },
}

enum CasOutcome<T> {
    NoOp(T),
    Committed {
        outcome: EditMirrorOutcome,
        context: T,
    },
}

fn is_cas_retryable_conflict(error: &ServiceError) -> bool {
    matches!(
        error.conflict_kind(),
        Some(ConflictKind::StaleRevision | ConflictKind::PendingIntent)
    )
}

fn map_hub_commit_error(error: ServiceError) -> ServiceError {
    match error {
        ServiceError::NotFound(message) => ServiceError::CodedNotFound {
            code: "topic_not_found",
            message,
        },
        ServiceError::TypedConflict { kind, message } => {
            let code = match kind {
                ConflictKind::MessageStreaming => "message_streaming",
                ConflictKind::TopicArchived => "topic_archived",
                ConflictKind::TopicBusy
                | ConflictKind::StaleRevision
                | ConflictKind::PendingIntent => "topic_busy",
                ConflictKind::Generic => "conflict",
            };
            ServiceError::CodedConflict { code, message }
        }
        other => other,
    }
}

/// Unified CAS retry engine built on zero-DOM [`HistorySnapshot`] reuse so mutations read and
/// hash `history.json` once instead of twice.
async fn execute_history_cas_edit<T, F, Fut>(
    state: &AppState,
    topic: &TopicKey,
    mut build_plan: F,
) -> ServiceResult<CasOutcome<T>>
where
    F: FnMut(HistorySnapshot) -> Fut,
    Fut: Future<Output = ServiceResult<CasPlan<T>>>,
{
    for attempt in 0..MAX_CAS_RETRIES {
        let snapshot = state
            .chat
            .inspect_history_snapshot(topic)
            .await
            .map_err(map_hub_commit_error)?;

        match build_plan(snapshot).await.map_err(map_hub_commit_error)? {
            CasPlan::NoOp(context) => return Ok(CasOutcome::NoOp(context)),
            CasPlan::Commit { edit, context } => {
                match state.chat.edit_history_and_mirror(*edit).await {
                    Ok(outcome) => {
                        return Ok(CasOutcome::Committed { outcome, context });
                    }
                    Err(error)
                        if is_cas_retryable_conflict(&error) && attempt + 1 < MAX_CAS_RETRIES =>
                    {
                        continue;
                    }
                    Err(error) => return Err(map_hub_commit_error(error)),
                }
            }
        }
    }
    Err(ServiceError::CodedConflict {
        code: "topic_busy",
        message: "并发修改冲突，请稍后重试".to_string(),
    })
}

async fn ensure_hub_mutable_owner(state: &AppState, topic: &TopicKey) -> ServiceResult<()> {
    let history_path = state
        .reconciler
        .config()
        .user_data_dir
        .join(&topic.owner_id)
        .join("topics")
        .join(&topic.topic_id)
        .join("history.json");
    if is_sidechat_topic(&topic.topic_id, &history_path) {
        return Err(ServiceError::CodedNotFound {
            code: "topic_not_found",
            message: "topic not found".to_string(),
        });
    }
    if topic.owner_type == OwnerType::Group {
        let database = state.reconciler.database().clone();
        let owner_id = topic.owner_id.clone();
        let groups_dir = state.reconciler.config().groups_dir.clone();
        let allowed = tokio::task::spawn_blocking(move || -> ServiceResult<bool> {
            if let Some(allowed) = database
                .is_hub_allowed_group_id(&owner_id)
                .map_err(ServiceError::internal)?
            {
                return Ok(allowed);
            }
            let config_path = groups_dir.join(&owner_id).join("config.json");
            let Ok(bytes) = std::fs::read(&config_path) else {
                return Ok(false);
            };
            let Ok(root) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                return Ok(false);
            };
            let mode = vcp_hub_contract::normalize_group_mode(
                root.get("mode").and_then(serde_json::Value::as_str),
            );
            Ok(is_hub_allowed_group_mode(&mode))
        })
        .await
        .map_err(ServiceError::internal)??;
        if !allowed {
            return Err(ServiceError::CodedNotFound {
                code: "topic_not_found",
                message: "topic not found".to_string(),
            });
        }
    }
    Ok(())
}

async fn find_target_message(
    state: &AppState,
    topic: &TopicKey,
    snapshot: &HistorySnapshot,
    msg_id: &str,
) -> ServiceResult<serde_json::Value> {
    if let Some(found) = snapshot
        .messages
        .iter()
        .rev()
        .find(|raw| raw_message_id(raw).as_deref() == Some(msg_id))
    {
        return serde_json::from_str::<serde_json::Value>(found.get())
            .map_err(ServiceError::internal);
    }
    let waiting = state.chat.waiting_messages(Some(topic)).await?;
    for raw in waiting {
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(raw.get()) else {
            continue;
        };
        if let Some(msg) = entry.get("message") {
            if msg.get("id").and_then(serde_json::Value::as_str) == Some(msg_id) {
                return Ok(msg.clone());
            }
        }
    }
    Err(ServiceError::CodedNotFound {
        code: "NOT_FOUND",
        message: format!("message {msg_id} not found"),
    })
}

/// Port of `modules/chat/hostedToolHistory.js:116-158` (`reconcileEditedAssistantSegments`).
pub(crate) fn reconcile_edited_assistant_segments(
    segments: &[serde_json::Value],
    text: &str,
) -> Vec<serde_json::Value> {
    let mut working = segments.to_vec();
    let concat = |segs: &[serde_json::Value]| -> String {
        segs.iter()
            .filter_map(|seg| seg.get("content").and_then(serde_json::Value::as_str))
            .collect()
    };
    let mut original = concat(&working);
    if text == original {
        return working;
    }

    if original.contains('\r') && !text.contains('\r') {
        let mut after_cr = false;
        for seg in &mut working {
            let Some(raw) = seg.get("content").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if raw.is_empty() {
                continue;
            }
            let raw_owned = raw.to_string();
            let trimmed = if after_cr && raw_owned.starts_with('\n') {
                &raw_owned[1..]
            } else {
                raw_owned.as_str()
            };
            let mut folded = String::with_capacity(trimmed.len());
            let mut chars = trimmed.chars().peekable();
            while let Some(c) = chars.next() {
                if c == '\r' {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    folded.push('\n');
                } else {
                    folded.push(c);
                }
            }
            after_cr = raw_owned.ends_with('\r');
            if folded != raw_owned {
                if let Some(obj) = seg.as_object_mut() {
                    obj.insert("content".to_string(), serde_json::Value::String(folded));
                }
            }
        }
        original = concat(&working);
        if text == original {
            return working;
        }
    }

    let orig_chars: Vec<char> = original.chars().collect();
    let text_chars: Vec<char> = text.chars().collect();
    let mut start = 0usize;
    while start < orig_chars.len()
        && start < text_chars.len()
        && orig_chars[start] == text_chars[start]
    {
        start += 1;
    }
    let mut end = orig_chars.len();
    let mut new_end = text_chars.len();
    while end > start && new_end > start && orig_chars[end - 1] == text_chars[new_end - 1] {
        end -= 1;
        new_end -= 1;
    }
    let inserted: String = text_chars[start..new_end].iter().collect();

    let mut offset = 0usize;
    let mut placed = false;
    for seg in &mut working {
        let Some(seg_str) = seg.get("content").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let seg_chars: Vec<char> = seg_str.chars().collect();
        let seg_len = seg_chars.len();
        let next = offset + seg_len;
        if (next > start && offset < end) || (!placed && start >= offset && start < next) {
            let from = start.saturating_sub(offset);
            let to = end.saturating_sub(offset).min(seg_len);
            let mut updated = String::new();
            updated.extend(&seg_chars[..from]);
            if !placed {
                updated.push_str(&inserted);
            }
            updated.extend(&seg_chars[to..]);
            if let Some(obj) = seg.as_object_mut() {
                obj.insert("content".to_string(), serde_json::Value::String(updated));
            }
            placed = true;
        }
        offset = next;
    }
    if !placed && !inserted.is_empty() {
        working.push(serde_json::json!({ "content": inserted }));
    }
    working
}

fn apply_content_patch(
    message: &mut serde_json::Value,
    new_content: &str,
    updated_at: i64,
) -> ServiceResult<bool> {
    let obj = message
        .as_object_mut()
        .ok_or_else(|| ServiceError::InvalidRequest("message must be a JSON object".to_string()))?;

    let mut content_changed = false;
    match obj.get_mut("content") {
        Some(serde_json::Value::String(existing)) => {
            if existing != new_content {
                *existing = new_content.to_string();
                content_changed = true;
            }
        }
        Some(serde_json::Value::Object(map)) if map.contains_key("text") => {
            let existing = map
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            if existing != new_content {
                map.insert(
                    "text".to_string(),
                    serde_json::Value::String(new_content.to_string()),
                );
                content_changed = true;
            }
        }
        Some(serde_json::Value::Array(parts)) => {
            if let Some(part) = parts
                .iter_mut()
                .find(|p| p.get("type").and_then(serde_json::Value::as_str) == Some("text"))
            {
                let existing = part
                    .get("text")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default();
                if existing != new_content {
                    if let Some(part_obj) = part.as_object_mut() {
                        part_obj.insert(
                            "text".to_string(),
                            serde_json::Value::String(new_content.to_string()),
                        );
                    }
                    content_changed = true;
                }
            } else {
                parts.insert(
                    0,
                    serde_json::json!({ "type": "text", "text": new_content }),
                );
                content_changed = true;
            }
        }
        _ => {
            obj.insert(
                "content".to_string(),
                serde_json::Value::String(new_content.to_string()),
            );
            content_changed = true;
        }
    }

    let mut segments_changed = false;
    if let Some(serde_json::Value::Array(segs)) = obj.get("assistantSegments") {
        let reconciled = reconcile_edited_assistant_segments(segs, new_content);
        if reconciled != *segs {
            obj.insert(
                "assistantSegments".to_string(),
                serde_json::Value::Array(reconciled),
            );
            segments_changed = true;
        }
    }

    let changed = content_changed || segments_changed;
    if changed {
        obj.insert(
            "updatedAt".to_string(),
            serde_json::Value::Number(updated_at.into()),
        );
    }
    Ok(changed)
}

fn attachment_hash_opt(attachment: &serde_json::Value) -> Option<&str> {
    let data = attachment.get("_fileManagerData");
    data.and_then(|d| d.get("hash"))
        .and_then(serde_json::Value::as_str)
        .filter(|h| is_sha256_hex(h))
        .or_else(|| {
            attachment
                .get("hash")
                .and_then(serde_json::Value::as_str)
                .filter(|h| is_sha256_hex(h))
        })
}

fn is_live_ref_attachment(attachment: &serde_json::Value) -> bool {
    attachment.get("isLiveReference") == Some(&serde_json::Value::Bool(true))
        || attachment
            .get("_fileManagerData")
            .and_then(|d| d.get("isLiveReference"))
            == Some(&serde_json::Value::Bool(true))
}

fn find_non_live_attachment_index(
    attachments: &[serde_json::Value],
    hash: &str,
    attachment_order: Option<usize>,
) -> Option<usize> {
    let target = hash.trim();
    let mut projected_order = 0usize;
    let mut matches: Vec<(usize, usize)> = Vec::new();
    for (raw_idx, att) in attachments.iter().enumerate() {
        if is_live_ref_attachment(att) {
            continue;
        }
        let Some(att_hash) = attachment_hash_opt(att) else {
            continue;
        };
        if att_hash.trim().eq_ignore_ascii_case(target) {
            matches.push((raw_idx, projected_order));
        }
        projected_order += 1;
    }
    if matches.is_empty() {
        return None;
    }
    if let Some(order) = attachment_order {
        return matches
            .iter()
            .find(|(_, proj)| *proj == order)
            .map(|(raw_idx, _)| *raw_idx);
    }
    Some(matches[0].0)
}

fn make_upsert_edit(
    topic: &TopicKey,
    snapshot: HistorySnapshot,
    target: &serde_json::Value,
) -> ServiceResult<Edit> {
    let raw_msg =
        RawValue::from_string(serde_json::to_string(target).map_err(ServiceError::internal)?)
            .map_err(ServiceError::internal)?;
    Ok(Edit {
        topic: topic.clone(),
        expect: Some(snapshot.revision.clone()),
        replace: None,
        upsert: vec![raw_msg],
        after: None,
        insert: Vec::new(),
        remove: Vec::new(),
        require_idle: false,
        prefetched: Some(snapshot),
    })
}

pub(crate) async fn hub_topic_mutate(
    State(state): State<AppState>,
    AxumPath((raw_owner_type, owner_id, topic_id)): AxumPath<(String, String, String)>,
    Json(request): Json<HubTopicMutateRequest>,
) -> ServiceResult<Json<HubTopicMutateResponse>> {
    let owner_type: OwnerType = raw_owner_type.parse()?;
    if !is_valid_hub_segment(&owner_id) || !is_valid_hub_segment(&topic_id) {
        return Err(ServiceError::InvalidRequest("无效的话题标识".to_string()));
    }
    let topic = TopicKey {
        owner_type,
        owner_id,
        topic_id,
    };
    ensure_hub_mutable_owner(&state, &topic).await?;

    let outcome = match request {
        HubTopicMutateRequest::PatchMessage {
            msg_id,
            content,
            updated_at,
        } => {
            if msg_id.is_empty() {
                return Err(ServiceError::InvalidRequest(
                    "msgId is required".to_string(),
                ));
            }
            execute_history_cas_edit(&state, &topic, |snapshot| {
                let state = state.clone();
                let topic = topic.clone();
                let msg_id = msg_id.clone();
                let content = content.clone();
                async move {
                    let mut target =
                        find_target_message(&state, &topic, &snapshot, &msg_id).await?;
                    let effective_updated_at = updated_at.unwrap_or_else(now_ms);
                    if !apply_content_patch(&mut target, &content, effective_updated_at)? {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    }
                    let prev_revision = snapshot.revision.clone();
                    let edit = make_upsert_edit(&topic, snapshot, &target)?;
                    Ok(CasPlan::Commit {
                        edit: Box::new(edit),
                        context: prev_revision,
                    })
                }
            })
            .await?
        }

        HubTopicMutateRequest::DeleteMessages { msg_ids } => {
            let msg_ids: Vec<String> = msg_ids.into_iter().filter(|id| !id.is_empty()).collect();
            execute_history_cas_edit(&state, &topic, |snapshot| {
                let topic = topic.clone();
                let msg_ids = msg_ids.clone();
                async move {
                    if msg_ids.is_empty() {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    }
                    let prev_revision = snapshot.revision.clone();
                    let edit = Edit {
                        topic,
                        expect: Some(prev_revision.clone()),
                        replace: None,
                        upsert: Vec::new(),
                        after: None,
                        insert: Vec::new(),
                        remove: msg_ids,
                        require_idle: false,
                        prefetched: Some(snapshot),
                    };
                    Ok(CasPlan::Commit {
                        edit: Box::new(edit),
                        context: prev_revision,
                    })
                }
            })
            .await?
        }

        HubTopicMutateRequest::TruncateAfter { anchor_msg_id } => {
            if anchor_msg_id.is_empty() {
                return Err(ServiceError::InvalidRequest(
                    "anchorMsgId is required".to_string(),
                ));
            }
            execute_history_cas_edit(&state, &topic, |snapshot| {
                let topic = topic.clone();
                let anchor_msg_id = anchor_msg_id.clone();
                async move {
                    let Some(anchor_idx) = snapshot.messages.iter().rposition(|raw| {
                        raw_message_id(raw).as_deref() == Some(anchor_msg_id.as_str())
                    }) else {
                        return Err(ServiceError::CodedNotFound {
                            code: "NOT_FOUND",
                            message: format!("anchor message {anchor_msg_id} not found"),
                        });
                    };
                    if anchor_idx + 1 >= snapshot.messages.len() {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    }
                    let trailing_ids: Option<Vec<String>> = snapshot.messages[anchor_idx + 1..]
                        .iter()
                        .map(|raw| raw_message_id(raw).filter(|id| !id.is_empty()))
                        .collect();
                    let prev_revision = snapshot.revision.clone();
                    let edit = match trailing_ids {
                        Some(remove) => Edit {
                            topic,
                            expect: Some(prev_revision.clone()),
                            replace: None,
                            upsert: Vec::new(),
                            after: None,
                            insert: Vec::new(),
                            remove,
                            require_idle: false,
                            prefetched: Some(snapshot),
                        },
                        None => {
                            let prefix: Vec<Box<RawValue>> =
                                snapshot.messages[..=anchor_idx].to_vec();
                            Edit {
                                topic,
                                expect: Some(prev_revision.clone()),
                                replace: Some(prefix),
                                upsert: Vec::new(),
                                after: None,
                                insert: Vec::new(),
                                remove: Vec::new(),
                                require_idle: false,
                                prefetched: Some(snapshot),
                            }
                        }
                    };
                    Ok(CasPlan::Commit {
                        edit: Box::new(edit),
                        context: prev_revision,
                    })
                }
            })
            .await?
        }

        HubTopicMutateRequest::SetAttachmentHidden {
            msg_id,
            hash,
            attachment_order,
            hidden,
        } => {
            if msg_id.is_empty() || !is_sha256_hex(&hash) {
                return Err(ServiceError::InvalidRequest(
                    "msgId and valid 64-hex hash are required".to_string(),
                ));
            }
            execute_history_cas_edit(&state, &topic, |snapshot| {
                let state = state.clone();
                let topic = topic.clone();
                let msg_id = msg_id.clone();
                let hash = hash.clone();
                async move {
                    let mut target =
                        find_target_message(&state, &topic, &snapshot, &msg_id).await?;
                    let Some(attachments) = target
                        .get_mut("attachments")
                        .and_then(serde_json::Value::as_array_mut)
                    else {
                        return Err(ServiceError::CodedNotFound {
                            code: "NOT_FOUND",
                            message: format!("attachment {hash} not found"),
                        });
                    };
                    let Some(idx) =
                        find_non_live_attachment_index(attachments, &hash, attachment_order)
                    else {
                        return Err(ServiceError::CodedNotFound {
                            code: "NOT_FOUND",
                            message: format!("attachment {hash} not found"),
                        });
                    };
                    let att = &mut attachments[idx];
                    let was_hidden = att.get("hiddenInContext")
                        == Some(&serde_json::Value::Bool(true))
                        || att
                            .get("_fileManagerData")
                            .and_then(|d| d.get("hiddenInContext"))
                            == Some(&serde_json::Value::Bool(true));
                    let has_explicit_false = att.get("hiddenInContext").is_some()
                        || att
                            .get("_fileManagerData")
                            .and_then(|d| d.get("hiddenInContext"))
                            .is_some();
                    if was_hidden == hidden && (hidden || !has_explicit_false) {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    }
                    if let Some(att_obj) = att.as_object_mut() {
                        if hidden {
                            att_obj.insert(
                                "hiddenInContext".to_string(),
                                serde_json::Value::Bool(true),
                            );
                        } else {
                            att_obj.remove("hiddenInContext");
                            if let Some(data_obj) = att_obj
                                .get_mut("_fileManagerData")
                                .and_then(serde_json::Value::as_object_mut)
                            {
                                data_obj.remove("hiddenInContext");
                            }
                        }
                    }
                    if let Some(msg_obj) = target.as_object_mut() {
                        msg_obj.insert(
                            "updatedAt".to_string(),
                            serde_json::Value::Number(now_ms().into()),
                        );
                    }
                    let prev_revision = snapshot.revision.clone();
                    let edit = make_upsert_edit(&topic, snapshot, &target)?;
                    Ok(CasPlan::Commit {
                        edit: Box::new(edit),
                        context: prev_revision,
                    })
                }
            })
            .await?
        }

        HubTopicMutateRequest::DeleteAttachment {
            msg_id,
            hash,
            attachment_order,
        } => {
            if msg_id.is_empty() || !is_sha256_hex(&hash) {
                return Err(ServiceError::InvalidRequest(
                    "msgId and valid 64-hex hash are required".to_string(),
                ));
            }
            execute_history_cas_edit(&state, &topic, |snapshot| {
                let state = state.clone();
                let topic = topic.clone();
                let msg_id = msg_id.clone();
                let hash = hash.clone();
                async move {
                    let mut target =
                        find_target_message(&state, &topic, &snapshot, &msg_id).await?;
                    let Some(attachments) = target
                        .get_mut("attachments")
                        .and_then(serde_json::Value::as_array_mut)
                    else {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    };
                    let Some(idx) =
                        find_non_live_attachment_index(attachments, &hash, attachment_order)
                    else {
                        return Ok(CasPlan::NoOp(snapshot.revision));
                    };
                    attachments.remove(idx);
                    if let Some(msg_obj) = target.as_object_mut() {
                        msg_obj.insert(
                            "updatedAt".to_string(),
                            serde_json::Value::Number(now_ms().into()),
                        );
                    }
                    let prev_revision = snapshot.revision.clone();
                    let edit = make_upsert_edit(&topic, snapshot, &target)?;
                    Ok(CasPlan::Commit {
                        edit: Box::new(edit),
                        context: prev_revision,
                    })
                }
            })
            .await?
        }
    };

    match outcome {
        CasOutcome::NoOp(revision) => Ok(Json(HubTopicMutateResponse {
            ok: true,
            revision,
            mutated: false,
        })),
        CasOutcome::Committed {
            outcome,
            context: prev_revision,
        } => {
            let mutated = outcome.history_written
                || outcome.waiting_updated
                || outcome.revision != prev_revision;
            Ok(Json(HubTopicMutateResponse {
                ok: true,
                revision: outcome.revision,
                mutated,
            }))
        }
    }
}

// ---- Offline turn replay tail-append ----

#[derive(Default, Deserialize)]
struct RawTurnMetaProbe {
    #[serde(default)]
    id: Option<vcp_hub_contract::LooseString>,
    #[serde(default)]
    timestamp: Option<vcp_hub_contract::LooseI64>,
}

struct RawSnapshotScan {
    existing_all_ids: HashSet<String>,
    visible_ordinals: HashMap<String, usize>,
    next_ord: usize,
    max_ts: Option<i64>,
    last_id: Option<String>,
}

/// Scans raw `history.json` slices without building a DOM to collect existing IDs,
/// dense Hub-visible ordinals, max timestamp, and the tail message ID.
fn scan_raw_snapshot(messages: &[Box<RawValue>]) -> RawSnapshotScan {
    let mut existing_all_ids = HashSet::with_capacity(messages.len());
    let mut visible_ordinals = HashMap::with_capacity(messages.len());
    let mut next_ord = 0usize;
    let mut max_ts: Option<i64> = None;
    let mut last_id: Option<String> = None;

    for raw in messages {
        let json = raw.get();
        let probe = serde_json::from_str::<RawTurnMetaProbe>(json).unwrap_or_default();
        let id = probe.id.and_then(|v| v.0).filter(|s| !s.is_empty());
        if let Some(ts) = probe
            .timestamp
            .and_then(|v| v.0)
            .filter(|v| (0..=MAX_SAFE_JSON_INTEGER).contains(v))
        {
            max_ts = Some(max_ts.map_or(ts, |cur| cur.max(ts)));
        }
        if let Some(id_str) = &id {
            existing_all_ids.insert(id_str.clone());
        }
        if is_hub_visible_raw_message(json, "") {
            if let Some(id_str) = &id {
                visible_ordinals.insert(id_str.clone(), next_ord);
            }
            next_ord += 1;
        }
        last_id = id;
    }

    RawSnapshotScan {
        existing_all_ids,
        visible_ordinals,
        next_ord,
        max_ts,
        last_id,
    }
}

fn build_canonical_turn_message(
    topic: &TopicKey,
    msg: &HubTurnAppendMessage,
    timestamp: i64,
) -> serde_json::Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), serde_json::Value::String(msg.id.clone()));
    obj.insert(
        "role".to_string(),
        serde_json::Value::String(msg.role.clone()),
    );
    if let Some(name) = msg.name.as_deref().filter(|s| !s.is_empty()) {
        obj.insert(
            "name".to_string(),
            serde_json::Value::String(name.to_string()),
        );
    }
    let is_assistant = msg.role.eq_ignore_ascii_case("assistant");
    match topic.owner_type {
        OwnerType::Group => {
            obj.insert("isGroupMessage".to_string(), serde_json::Value::Bool(true));
            obj.insert(
                "groupId".to_string(),
                serde_json::Value::String(topic.owner_id.clone()),
            );
            obj.insert(
                "topicId".to_string(),
                serde_json::Value::String(topic.topic_id.clone()),
            );
            if let Some(agent_id) = msg.agent_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert(
                    "agentId".to_string(),
                    serde_json::Value::String(agent_id.to_string()),
                );
            }
        }
        OwnerType::Agent => {
            obj.insert(
                "topicId".to_string(),
                serde_json::Value::String(topic.topic_id.clone()),
            );
            if is_assistant {
                let effective_agent_id = msg
                    .agent_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(topic.owner_id.as_str());
                obj.insert(
                    "agentId".to_string(),
                    serde_json::Value::String(effective_agent_id.to_string()),
                );
            } else if let Some(agent_id) = msg.agent_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert(
                    "agentId".to_string(),
                    serde_json::Value::String(agent_id.to_string()),
                );
            }
        }
    }
    obj.insert(
        "content".to_string(),
        serde_json::Value::String(msg.content.clone()),
    );
    obj.insert(
        "timestamp".to_string(),
        serde_json::Value::Number(timestamp.into()),
    );
    if is_assistant {
        obj.insert("isThinking".to_string(), serde_json::Value::Bool(false));
    }
    if let Some(finish_reason) = msg.finish_reason.as_deref().filter(|s| !s.is_empty()) {
        obj.insert(
            "finishReason".to_string(),
            serde_json::Value::String(finish_reason.to_string()),
        );
    }
    if let Some(attachments) = msg.attachments.as_ref().filter(|list| !list.is_empty()) {
        let mut normalized_atts = Vec::with_capacity(attachments.len());
        for att in attachments {
            let mut att_clone = att.clone();
            if let Some(att_obj) = att_clone.as_object_mut() {
                if let Some(raw_hash) = att_obj.get("hash").and_then(serde_json::Value::as_str) {
                    if let Some(lowered) = normalize_sha256_hex(raw_hash) {
                        att_obj.insert("hash".to_string(), serde_json::Value::String(lowered));
                    }
                }
                if let Some(data_obj) = att_obj
                    .get_mut("_fileManagerData")
                    .and_then(serde_json::Value::as_object_mut)
                {
                    if let Some(raw_hash) = data_obj.get("hash").and_then(serde_json::Value::as_str)
                    {
                        if let Some(lowered) = normalize_sha256_hex(raw_hash) {
                            data_obj.insert("hash".to_string(), serde_json::Value::String(lowered));
                        }
                    }
                }
            }
            normalized_atts.push(att_clone);
        }
        obj.insert(
            "attachments".to_string(),
            serde_json::Value::Array(normalized_atts),
        );
    }
    serde_json::Value::Object(obj)
}

pub(crate) async fn hub_topic_turns_append(
    State(state): State<AppState>,
    AxumPath((raw_owner_type, owner_id, topic_id)): AxumPath<(String, String, String)>,
    Json(request): Json<HubTurnAppendRequest>,
) -> ServiceResult<Json<HubTurnAppendResponse>> {
    let owner_type: OwnerType = raw_owner_type.parse()?;
    if !is_valid_hub_segment(&owner_id) || !is_valid_hub_segment(&topic_id) {
        return Err(ServiceError::InvalidRequest("无效的话题标识".to_string()));
    }
    let topic = TopicKey {
        owner_type,
        owner_id,
        topic_id,
    };
    ensure_hub_mutable_owner(&state, &topic)
        .await
        .map_err(map_hub_commit_error)?;

    if request.messages.is_empty() {
        return Err(ServiceError::InvalidRequest(
            "messages must not be empty".to_string(),
        ));
    }
    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(request.messages.len());
    for msg in &request.messages {
        if msg.id.trim().is_empty() {
            return Err(ServiceError::InvalidRequest(
                "message id is required".to_string(),
            ));
        }
        if !seen_ids.insert(msg.id.as_str()) {
            return Err(ServiceError::InvalidRequest(format!(
                "duplicate message id '{}'",
                msg.id
            )));
        }
        if msg.role.trim().is_empty() {
            return Err(ServiceError::InvalidRequest(format!(
                "message '{}' role is required",
                msg.id
            )));
        }
        if !(0..=MAX_SAFE_JSON_INTEGER).contains(&msg.timestamp) {
            return Err(ServiceError::InvalidRequest(format!(
                "message '{}' timestamp out of range",
                msg.id
            )));
        }
    }

    struct AppendPlanContext {
        revision: String,
        assigned_ordinals: Vec<AssignedOrdinalDto>,
        expected_remote_count: usize,
    }

    let resolved_cache = std::sync::Arc::new(tokio::sync::Mutex::new(vec![
        None::<serde_json::Value>;
        request.messages.len()
    ]));
    let messages_ref = &request.messages;
    let base_msg_id = request.base_msg_id.as_deref();

    let cas_result = execute_history_cas_edit(&state, &topic, |snapshot| {
        let state = state.clone();
        let topic = topic.clone();
        let resolved_cache = resolved_cache.clone();
        async move {
            let RawSnapshotScan {
                existing_all_ids,
                visible_ordinals: existing_visible_ordinals,
                next_ord: base_visible_count,
                max_ts: mut floor_ts,
                last_id: last_desktop_id,
            } = scan_raw_snapshot(&snapshot.messages);

            let new_indices: Vec<usize> = messages_ref
                .iter()
                .enumerate()
                .filter(|(_, msg)| !existing_all_ids.contains(&msg.id))
                .map(|(idx, _)| idx)
                .collect();

            if new_indices.is_empty() {
                let assigned_ordinals = messages_ref
                    .iter()
                    .filter_map(|msg| {
                        existing_visible_ordinals
                            .get(&msg.id)
                            .map(|&ordinal| AssignedOrdinalDto {
                                msg_id: msg.id.clone(),
                                ordinal,
                            })
                    })
                    .collect();
                return Ok(CasPlan::NoOp(AppendPlanContext {
                    revision: snapshot.revision,
                    assigned_ordinals,
                    expected_remote_count: base_visible_count,
                }));
            }

            let mut cache = resolved_cache.lock().await;
            let mut missing_hashes: Vec<String> = Vec::new();
            for &idx in &new_indices {
                if cache[idx].is_some() {
                    continue;
                }
                let msg = &messages_ref[idx];
                let canonical = build_canonical_turn_message(&topic, msg, msg.timestamp);
                let has_attachments = msg
                    .attachments
                    .as_ref()
                    .is_some_and(|list| !list.is_empty());
                if has_attachments {
                    let raw = serde_json::to_string(&canonical).map_err(ServiceError::internal)?;
                    match state.chat.resolve_attachments(raw, true).await {
                        Ok(Some(updated)) => {
                            let parsed: serde_json::Value =
                                serde_json::from_str(&updated).map_err(ServiceError::internal)?;
                            cache[idx] = Some(parsed);
                        }
                        Ok(None) => {
                            cache[idx] = Some(canonical);
                        }
                        Err(ServiceError::AttachmentMissing {
                            missing_hashes: missing,
                        }) => {
                            for hash in missing {
                                if !missing_hashes.contains(&hash) {
                                    missing_hashes.push(hash);
                                }
                            }
                        }
                        Err(other) => return Err(other),
                    }
                } else {
                    cache[idx] = Some(canonical);
                }
            }
            if !missing_hashes.is_empty() {
                return Err(ServiceError::AttachmentMissing { missing_hashes });
            }

            if base_msg_id != last_desktop_id.as_deref() {
                tracing::debug!(
                    owner_id = %topic.owner_id,
                    topic_id = %topic.topic_id,
                    base_msg_id = ?base_msg_id,
                    desktop_tail_id = ?last_desktop_id,
                    "offline turn append tail-merging after concurrent desktop activity"
                );
            }

            let mut upsert: Vec<Box<RawValue>> = Vec::with_capacity(new_indices.len());
            let mut next_visible_ord = base_visible_count;
            let mut new_visible_ordinals: HashMap<String, usize> =
                HashMap::with_capacity(new_indices.len());
            for &idx in &new_indices {
                let raw_ts = messages_ref[idx].timestamp;
                let clamped_ts = match floor_ts {
                    Some(prev) => raw_ts.max(prev.saturating_add(1).min(MAX_SAFE_JSON_INTEGER)),
                    None => raw_ts,
                };
                floor_ts = Some(clamped_ts);
                let mut value = cache[idx]
                    .as_ref()
                    .expect("resolved turn message cached")
                    .clone();
                if let Some(obj) = value.as_object_mut() {
                    obj.insert(
                        "timestamp".to_string(),
                        serde_json::Value::Number(clamped_ts.into()),
                    );
                    if is_hub_visible_raw_message_value(obj, &messages_ref[idx].role) {
                        new_visible_ordinals.insert(messages_ref[idx].id.clone(), next_visible_ord);
                        next_visible_ord += 1;
                    }
                }
                let raw = RawValue::from_string(
                    serde_json::to_string(&value).map_err(ServiceError::internal)?,
                )
                .map_err(ServiceError::internal)?;
                upsert.push(raw);
            }
            drop(cache);

            let assigned_ordinals = messages_ref
                .iter()
                .filter_map(|msg| {
                    existing_visible_ordinals
                        .get(&msg.id)
                        .or_else(|| new_visible_ordinals.get(&msg.id))
                        .map(|&ordinal| AssignedOrdinalDto {
                            msg_id: msg.id.clone(),
                            ordinal,
                        })
                })
                .collect();

            let prev_revision = snapshot.revision.clone();
            let edit = Edit {
                topic,
                expect: Some(prev_revision.clone()),
                replace: None,
                upsert,
                after: None,
                insert: Vec::new(),
                remove: Vec::new(),
                require_idle: true,
                prefetched: Some(snapshot),
            };
            Ok(CasPlan::Commit {
                edit: Box::new(edit),
                context: AppendPlanContext {
                    revision: prev_revision,
                    assigned_ordinals,
                    expected_remote_count: next_visible_ord,
                },
            })
        }
    })
    .await?;

    let hub_epoch = state.reconciler.database().hub_epoch().to_string();

    match cas_result {
        CasOutcome::NoOp(ctx) => {
            // P1-5b: Ensure SQLite has mirrored disk before returning replayed watermarks
            // (handles crash-after-disk-write recovery without stale topic_seq = 0).
            let mirrored = state
                .reconciler
                .mirror_topic_now(&topic)
                .await
                .map_err(ServiceError::internal)?;
            let (topic_seq, history_reset_seq, remote_msg_count) = match mirrored {
                Some(commit) => (
                    commit.msg_change_seq,
                    commit.history_reset_seq,
                    commit.hub_message_count,
                ),
                None => {
                    let wm = state
                        .reconciler
                        .database()
                        .topic_watermark_state(&topic)
                        .map_err(ServiceError::internal)?
                        .ok_or_else(|| ServiceError::CodedNotFound {
                            code: "topic_not_found",
                            message: "topic not found".to_string(),
                        })?;
                    (
                        wm.msg_change_seq,
                        wm.history_reset_seq,
                        wm.hub_message_count.max(ctx.expected_remote_count),
                    )
                }
            };
            Ok(Json(HubTurnAppendResponse {
                ok: true,
                mutated: false,
                replayed: true,
                revision: ctx.revision,
                hub_epoch,
                history_reset_seq,
                remote_msg_count,
                topic_seq,
                assigned_ordinals: ctx.assigned_ordinals,
            }))
        }
        CasOutcome::Committed { outcome, context } => {
            // P1-5b: Read authoritative `(msg_change_seq, history_reset_seq, hub_message_count)`
            // directly from the atomic mirror commit returned by `edit_history_and_mirror`.
            let commit = match outcome.commit {
                Some(commit) => commit,
                None => state
                    .reconciler
                    .mirror_topic_now(&topic)
                    .await
                    .map_err(ServiceError::internal)?
                    .ok_or_else(|| {
                        ServiceError::internal(anyhow::anyhow!(
                            "failed to mirror appended turns into SQLite"
                        ))
                    })?,
            };
            Ok(Json(HubTurnAppendResponse {
                ok: true,
                mutated: true,
                replayed: false,
                revision: outcome.revision,
                hub_epoch,
                history_reset_seq: commit.history_reset_seq,
                remote_msg_count: commit.hub_message_count.max(context.expected_remote_count),
                topic_seq: commit.msg_change_seq,
                assigned_ordinals: context.assigned_ordinals,
            }))
        }
    }
}
