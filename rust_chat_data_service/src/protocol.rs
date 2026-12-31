use std::{sync::Arc, time::Duration};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tower_http::{limit::RequestBodyLimitLayer, timeout::TimeoutLayer, trace::TraceLayer};
use uuid::Uuid;

use crate::{
    config::{PROTOCOL_VERSION, SCHEMA_VERSION},
    core::{self, ChatCore},
    domain::MemoryWindow,
    error::{ServiceError, ServiceResult},
    hub_feed,
    identity::{IdentityResolver, OwnerSelector, ResolvedOwner},
    ingest::{clean_search_text, Reconciler},
    search::{MemorySearchRequest, SearchRuntime},
    storage::now_ms,
};

#[derive(Clone)]
pub struct AppState {
    pub chat: ChatCore,
    pub instance_id: Uuid,
    pub auth_token: Arc<str>,
    pub started_at: i64,
    pub reconciler: Reconciler,
    pub search: Option<SearchRuntime>,
    pub identity: IdentityResolver,
    pub cancellation: CancellationToken,
    pub reconcile_lock: Arc<Mutex<()>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyHandshake {
    #[serde(rename = "type")]
    pub message_type: &'static str,
    pub protocol_version: u32,
    pub schema_version: u32,
    pub port: u16,
    pub instance_id: Uuid,
    pub auth_token: String,
    pub view_token: String,
    pub topic_archive_v1: bool,
    /// 聊天核心会做的事，见 `core::CAPABILITIES`。
    pub capabilities: &'static [&'static str],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    status: &'static str,
    protocol_version: u32,
    schema_version: u32,
    instance_id: Uuid,
    uptime_ms: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryApiRequest {
    #[serde(flatten)]
    owner: OwnerSelector,
    #[serde(default)]
    query: String,
    #[serde(default)]
    current_topic_id: Option<String>,
    #[serde(default = "default_true")]
    exclude_current_topic: bool,
    #[serde(default = "default_window")]
    window_before: i64,
    #[serde(default = "default_window")]
    window_after: i64,
    #[serde(default = "default_candidate_limit")]
    candidate_limit: usize,
    #[serde(default = "default_result_limit")]
    result_limit: usize,
    #[serde(default = "default_max_chars")]
    max_chars: usize,
    /// Legacy DeepMemo alias for both before and after windows.
    #[serde(default)]
    window_size: Option<i64>,
    /// Legacy DeepMemo query alias.
    #[serde(default)]
    keyword: Option<String>,
}

fn default_true() -> bool {
    true
}
fn default_window() -> i64 {
    6
}
fn default_candidate_limit() -> usize {
    50
}
fn default_result_limit() -> usize {
    8
}
fn default_max_chars() -> usize {
    60_000
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemorySearchResponse {
    owner: ResolvedOwner,
    windows: Vec<MemoryWindow>,
    formatted_result: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OperationResponse {
    success: bool,
    affected: usize,
}

pub fn router(state: AppState) -> Router {
    let protected = Router::new()
        .route("/v1/search/memories", post(search_memories))
        .route("/v1/shutdown", post(shutdown))
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .layer(RequestBodyLimitLayer::new(16 * 1024 * 1024))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(270),
        ));

    let chat_routes = core::command_routes()
        .with_state(state.chat.clone())
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    let view_routes = core::view_routes(state.chat.clone()).with_state(state.chat.clone());

    let hub_json_routes = hub_feed::json_routes()
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .layer(RequestBodyLimitLayer::new(4 * 1024 * 1024))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(60),
        ));
    let hub_stream_routes = hub_feed::stream_routes()
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .layer(RequestBodyLimitLayer::new(4 * 1024 * 1024));

    Router::new()
        .route("/v1/health", get(health))
        .merge(chat_routes)
        .merge(view_routes)
        .merge(hub_json_routes)
        .merge(hub_stream_routes)
        .merge(protected)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn authenticate(
    State(state): State<AppState>,
    request: Request<Body>,
    next: Next,
) -> Result<Response, ServiceError> {
    let expected = format!("Bearer {}", state.auth_token);
    let supplied = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();

    let valid = supplied.len() == expected.len()
        && bool::from(supplied.as_bytes().ct_eq(expected.as_bytes()));
    if !valid {
        return Err(ServiceError::Unauthorized);
    }
    Ok(next.run(request).await)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ready",
        protocol_version: PROTOCOL_VERSION,
        schema_version: SCHEMA_VERSION,
        instance_id: state.instance_id,
        uptime_ms: now_ms() - state.started_at,
    })
}

async fn search_memories(
    State(state): State<AppState>,
    Json(mut request): Json<MemoryApiRequest>,
) -> ServiceResult<Json<MemorySearchResponse>> {
    let search = state
        .search
        .as_ref()
        .ok_or_else(|| ServiceError::SearchUnavailable("Tantivy is disabled".to_string()))?;
    let owner = state.identity.resolve(&request.owner)?;

    if request.query.trim().is_empty() {
        if let Some(keyword) = request.keyword.take() {
            request.query = keyword;
        }
    }
    if request.query.trim().is_empty() {
        return Err(ServiceError::InvalidRequest(
            "query or legacy keyword is required".to_string(),
        ));
    }

    let (window_before, window_after) = request
        .window_size
        .map(|window| (window, window))
        .unwrap_or((request.window_before, request.window_after));
    let windows = search
        .search_memories(&MemorySearchRequest {
            query: request.query,
            owner_type: owner.owner_type,
            owner_id: owner.owner_id.clone(),
            current_topic_id: request.current_topic_id,
            exclude_current_topic: request.exclude_current_topic,
            window_before,
            window_after,
            candidate_limit: request.candidate_limit,
            result_limit: request.result_limit,
            max_chars: request.max_chars,
        })
        .map_err(ServiceError::internal)?;
    let formatted_result = format_memory_windows(&windows);

    Ok(Json(MemorySearchResponse {
        owner,
        windows,
        formatted_result,
    }))
}

async fn shutdown(State(state): State<AppState>) -> Json<OperationResponse> {
    state.cancellation.cancel();
    Json(OperationResponse {
        success: true,
        affected: 0,
    })
}

fn format_memory_windows(windows: &[MemoryWindow]) -> String {
    windows
        .iter()
        .enumerate()
        .map(|(index, window)| {
            let messages =
                window
                    .messages
                    .iter()
                    .filter_map(|message| {
                        let cleaned = clean_search_text(&message.content);
                        if cleaned.is_empty() {
                            return None;
                        }
                        let name = message.speaker_name.as_deref().unwrap_or(
                            match message.role.as_str() {
                                "user" => "用户",
                                "assistant" => "Assistant",
                                _ => message.role.as_str(),
                            },
                        );
                        Some(format!("{name}: {cleaned}"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
            format!("[回忆片段{}]:\n{}", index + 1, messages)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}
