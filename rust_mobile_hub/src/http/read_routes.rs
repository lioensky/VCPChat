use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header::CONTENT_TYPE, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use vcp_hub_contract::{
    dto::{
        HubArchivedTopicsQuery, HubChangesQuery, HubSearchRequest, HubTopicKey,
        HubTopicMessagesQuery,
    },
    rules::is_sidechat_topic_id,
};

use crate::config::{
    validate_owner_type, validate_segment, HubError, HubResult, HUB_CAPABILITIES,
    HUB_PROTOCOL_VERSION,
};

use super::AppState;

const ARCHIVED_TOPICS_MAX_LIMIT: usize = 500;

/// Zero-reparse UTF-8 JSON passthrough response from CDS (preserves exact body length
/// so `CompressionLayer` applies zstd/gzip identically to `axum::Json` with 0 struct/DOM work).
pub(super) struct RawJson(pub Bytes);

impl IntoResponse for RawJson {
    fn into_response(self) -> Response {
        (
            [(CONTENT_TYPE, HeaderValue::from_static("application/json"))],
            self.0,
        )
            .into_response()
    }
}

pub(super) fn validate_hub_topic_parts(
    owner_type: &str,
    owner_id: &str,
    topic_id: &str,
) -> HubResult<()> {
    validate_owner_type(owner_type)?;
    validate_segment("ownerId", owner_id)?;
    validate_segment("topicId", topic_id)?;
    if is_sidechat_topic_id(topic_id) {
        return Err(HubError::BadRequest(
            "sidechat topics are not accessible via mobile hub".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn validate_hub_topic_key(topic: &HubTopicKey) -> HubResult<()> {
    validate_hub_topic_parts(topic.owner_type.as_str(), &topic.owner_id, &topic.topic_id)
}

// ---------- Gateway-Local Metadata DTOs ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HealthResponse {
    ok: bool,
    protocol_version: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InfoResponse {
    hub_epoch: String,
    protocol_version: u32,
    latest_seq: u64,
    cds_ready: bool,
    capabilities: &'static [&'static str],
}

// ---------- Handlers ----------

pub(super) async fn hub_health() -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        protocol_version: HUB_PROTOCOL_VERSION,
    })
}

pub(super) async fn hub_info(State(state): State<AppState>) -> Json<InfoResponse> {
    if state.cds.is_ready() {
        if let Ok(info) = state.cds.fetch_info().await {
            if !info.hub_epoch.is_empty() {
                return Json(InfoResponse {
                    hub_epoch: info.hub_epoch,
                    protocol_version: HUB_PROTOCOL_VERSION,
                    latest_seq: info.latest_seq,
                    cds_ready: true,
                    capabilities: HUB_CAPABILITIES,
                });
            }
        }
    }
    let snap = state.ws_hub.snapshot();
    Json(InfoResponse {
        hub_epoch: snap.hub_epoch,
        protocol_version: HUB_PROTOCOL_VERSION,
        latest_seq: snap.latest_seq,
        cds_ready: false,
        capabilities: HUB_CAPABILITIES,
    })
}

pub(super) async fn hub_bootstrap(State(state): State<AppState>) -> HubResult<RawJson> {
    let bytes = state.cds.fetch_bootstrap().await?;
    Ok(RawJson(bytes))
}

pub(super) async fn hub_changes(
    State(state): State<AppState>,
    Query(query): Query<HubChangesQuery>,
) -> HubResult<RawJson> {
    let bytes = state
        .cds
        .fetch_changes(query.after_seq, query.hub_epoch.as_deref())
        .await?;
    Ok(RawJson(bytes))
}

pub(super) async fn hub_topic_messages(
    State(state): State<AppState>,
    Path((owner_type, owner_id, topic_id)): Path<(String, String, String)>,
    Query(query): Query<HubTopicMessagesQuery>,
) -> HubResult<RawJson> {
    validate_hub_topic_parts(&owner_type, &owner_id, &topic_id)?;

    let mut params: Vec<(String, String)> = Vec::new();
    if let Some(limit) = query.limit {
        params.push(("limit".to_string(), limit.clamp(1, 100).to_string()));
    }
    if let Some(mode) = query.mode {
        params.push(("mode".to_string(), mode));
    }
    if let Some(before_ordinal) = query.before_ordinal {
        params.push(("before_ordinal".to_string(), before_ordinal.to_string()));
    }
    if let Some(after_ordinal) = query.after_ordinal {
        params.push(("after_ordinal".to_string(), after_ordinal.to_string()));
    }
    if let Some(around_msg_id) = query.around_msg_id {
        params.push(("around_msg_id".to_string(), around_msg_id));
    }
    if let Some(before) = query.before {
        params.push(("before".to_string(), before.min(100).to_string()));
    }
    if let Some(after) = query.after {
        params.push(("after".to_string(), after.min(100).to_string()));
    }
    if let Some(since_seq) = query.since_seq {
        params.push(("since_seq".to_string(), since_seq.to_string()));
    }
    if let Some(hub_epoch) = query.hub_epoch.filter(|s| !s.is_empty()) {
        params.push(("hub_epoch".to_string(), hub_epoch));
    }

    let bytes = state
        .cds
        .fetch_topic_messages(&owner_type, &owner_id, &topic_id, &params)
        .await?;
    Ok(RawJson(bytes))
}

pub(super) async fn hub_search_messages(
    State(state): State<AppState>,
    Json(mut req): Json<HubSearchRequest>,
) -> HubResult<RawJson> {
    if let Some(ref owner_id) = req.owner_id {
        validate_segment("ownerId", owner_id)?;
    }
    if let Some(ref topic_id) = req.topic_id {
        validate_segment("topicId", topic_id)?;
        if is_sidechat_topic_id(topic_id) {
            return Err(HubError::BadRequest(
                "sidechat topics are not accessible via mobile hub".to_string(),
            ));
        }
    }
    let start_time = req
        .start_time
        .or_else(|| req.time_range.as_ref().and_then(|r| r.start));
    let end_time = req
        .end_time
        .or_else(|| req.time_range.as_ref().and_then(|r| r.end));

    req.start_time = start_time;
    req.end_time = end_time;
    req.time_range = None;
    req.limit = req.limit.map(|l| l.clamp(1, 200));

    let bytes = state.cds.search_messages(&req).await?;
    Ok(RawJson(bytes))
}

pub(super) async fn hub_archived_topics(
    State(state): State<AppState>,
    Query(query): Query<HubArchivedTopicsQuery>,
) -> HubResult<RawJson> {
    let mut params: Vec<(String, String)> = Vec::new();
    if let Some(owner_type) = query.owner_type.as_deref().filter(|s| !s.is_empty()) {
        validate_owner_type(owner_type)?;
        params.push(("ownerType".to_string(), owner_type.to_string()));
    }
    if let Some(owner_id) = query.owner_id.as_deref().filter(|s| !s.is_empty()) {
        validate_segment("ownerId", owner_id)?;
        params.push(("ownerId".to_string(), owner_id.to_string()));
    }
    if let Some(limit) = query.limit {
        params.push((
            "limit".to_string(),
            limit.clamp(1, ARCHIVED_TOPICS_MAX_LIMIT).to_string(),
        ));
    }
    if let Some(offset) = query.offset {
        params.push(("offset".to_string(), offset.to_string()));
    }

    let bytes = state.cds.fetch_archived_topics(&params).await?;
    Ok(RawJson(bytes))
}
