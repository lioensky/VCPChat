mod bulk_stream;
mod idempotency;
mod media_routes;
mod profile_routes;
mod read_routes;
mod realtime_routes;
mod write_routes;

use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    http::{
        header::{ACCEPT_RANGES, CONTENT_RANGE, CONTENT_TYPE},
        Response, StatusCode,
    },
    middleware,
    routing::{delete, get, patch, post},
    Router,
};
use tokio_util::sync::CancellationToken;
use tower_http::{
    compression::{
        predicate::{DefaultPredicate, SizeAbove},
        CompressionLayer, Predicate,
    },
    limit::RequestBodyLimitLayer,
    trace::TraceLayer,
};

use crate::{
    cds::CdsProxy,
    config::{bearer_auth, AuthState},
    host_pipe::HostPipeClient,
    live_hub::LiveHub,
    ws_hub::WsHub,
};

pub use idempotency::OpIdCache;
pub use profile_routes::{ProfileStore, MAX_LOGIN_BODY_BYTES, MAX_PROFILE_SNAPSHOT_BYTES};

const MAX_REQUEST_BODY_BYTES: usize = 4 * 1024 * 1024;
const COMPRESSION_MIN_BYTES: u16 = 512;

#[derive(Clone)]
pub struct AppState {
    pub cds: CdsProxy,
    pub ws_hub: WsHub,
    pub live_hub: LiveHub,
    pub host_pipe: HostPipeClient,
    pub op_id_cache: OpIdCache,
    pub shutdown: CancellationToken,
    pub bulk_zstd_level: i32,
    pub auth_token: Arc<str>,
    pub profile_store: ProfileStore,
}

#[derive(Clone)]
struct HubCompressPredicate {
    default: DefaultPredicate,
    size_above: SizeAbove,
}

impl Default for HubCompressPredicate {
    fn default() -> Self {
        Self {
            default: DefaultPredicate::new(),
            size_above: SizeAbove::new(COMPRESSION_MIN_BYTES),
        }
    }
}

impl Predicate for HubCompressPredicate {
    fn should_compress<B>(&self, response: &Response<B>) -> bool
    where
        B: axum::body::HttpBody,
    {
        if !self.default.should_compress(response) || !self.size_above.should_compress(response) {
            return false;
        }
        // Never re-compress ranged or range-capable CAS binary transfers: compression
        // would strip Content-Length, mutate ETag, and break byte-range semantics.
        if response.status() == StatusCode::PARTIAL_CONTENT
            || response.headers().contains_key(ACCEPT_RANGES)
            || response.headers().contains_key(CONTENT_RANGE)
        {
            return false;
        }
        if let Some(content_type) = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        {
            let lower = content_type.to_ascii_lowercase();
            if lower.starts_with("image/")
                || lower.starts_with("audio/")
                || lower.starts_with("video/")
                || lower.starts_with("application/octet-stream")
                || lower.starts_with("application/x-ndjson+zstd")
                || lower.starts_with("text/event-stream")
            {
                return false;
            }
        }
        true
    }
}

pub fn build_router(state: AppState, auth_token: Arc<str>) -> Router {
    let auth_state = AuthState::new(&auth_token);

    let protected_api = Router::new()
        .route("/hub/info", get(read_routes::hub_info))
        .route("/hub/bootstrap", get(read_routes::hub_bootstrap))
        .route("/hub/changes", get(read_routes::hub_changes))
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/messages",
            get(read_routes::hub_topic_messages).delete(write_routes::hub_delete_messages),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/messages/{msgId}",
            patch(write_routes::hub_patch_message),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/truncate-after",
            post(write_routes::hub_truncate_after),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/turns/append",
            post(write_routes::hub_append_topic_turn),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/messages/{msgId}/attachments/{hash}/visibility",
            patch(write_routes::hub_set_attachment_visibility),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/messages/{msgId}/attachments/{hash}",
            delete(write_routes::hub_delete_attachment),
        )
        .route("/hub/chat/submit", post(write_routes::hub_chat_submit))
        .route("/hub/chat/stop", post(write_routes::hub_chat_stop))
        .route("/hub/chat/withdraw", post(write_routes::hub_chat_withdraw))
        .route("/hub/chat/resume", post(write_routes::hub_chat_resume))
        .route("/hub/owners/{ownerType}", post(write_routes::hub_create_owner))
        .route(
            "/hub/owners/{ownerType}/{ownerId}",
            patch(write_routes::hub_patch_owner).delete(write_routes::hub_delete_owner),
        )
        .route(
            "/hub/topics/fork-append",
            post(write_routes::hub_fork_append),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}",
            post(write_routes::hub_create_topic),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}",
            patch(write_routes::hub_patch_topic).delete(write_routes::hub_delete_topic),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/branch",
            post(write_routes::hub_branch_topic),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/archive",
            post(write_routes::hub_archive_topic),
        )
        .route(
            "/hub/topics/{ownerType}/{ownerId}/{topicId}/unarchive",
            post(write_routes::hub_unarchive_topic),
        )
        .route("/hub/archived-topics", get(read_routes::hub_archived_topics))
        .route("/hub/search/messages", post(read_routes::hub_search_messages))
        .route("/hub/bulk/messages", post(bulk_stream::hub_bulk_messages))
        .route("/hub/live/stream", get(realtime_routes::hub_live_stream))
        .route("/ws-hub", get(realtime_routes::ws_hub_handler))
        .route_layer(middleware::from_fn_with_state(
            auth_state.clone(),
            bearer_auth,
        ))
        .layer(RequestBodyLimitLayer::new(MAX_REQUEST_BODY_BYTES));

    // Binary CAS attachment, avatar & mobile cloud profile blob proxy bypasses the 4 MiB JSON body limit.
    let protected_attachments = Router::new()
        .route(
            "/hub/attachments",
            post(media_routes::hub_upload_attachment),
        )
        .route(
            "/hub/attachments/{id}",
            get(media_routes::hub_download_attachment),
        )
        .route(
            "/hub/avatars/{ownerType}/{ownerId}",
            get(media_routes::hub_avatar).put(media_routes::hub_upload_avatar),
        )
        .route(
            "/hub/profile/blobs/{sha256}",
            get(profile_routes::hub_get_profile_blob).put(profile_routes::hub_put_profile_blob),
        )
        .route_layer(middleware::from_fn_with_state(
            auth_state.clone(),
            bearer_auth,
        ))
        .layer(DefaultBodyLimit::disable());

    // Mobile cloud profile JSON snapshot route allows up to 16 MiB opaque JSON envelopes.
    let protected_profile = Router::new()
        .route(
            "/hub/profile/snapshot",
            get(profile_routes::hub_get_profile_snapshot)
                .put(profile_routes::hub_put_profile_snapshot),
        )
        .route_layer(middleware::from_fn_with_state(auth_state, bearer_auth))
        .layer(DefaultBodyLimit::max(MAX_PROFILE_SNAPSHOT_BYTES))
        .layer(RequestBodyLimitLayer::new(MAX_PROFILE_SNAPSHOT_BYTES));

    // Public login endpoint (rate-limited inside ProfileStore, verified via desktop host_pipe).
    let public_auth = Router::new()
        .route("/hub/auth/login", post(profile_routes::hub_auth_login))
        .layer(DefaultBodyLimit::max(MAX_LOGIN_BODY_BYTES))
        .layer(RequestBodyLimitLayer::new(MAX_LOGIN_BODY_BYTES));

    let compression = CompressionLayer::new()
        .gzip(true)
        .zstd(true)
        .compress_when(HubCompressPredicate::default());

    Router::new()
        .route("/hub/health", get(read_routes::hub_health))
        .merge(public_auth)
        .merge(protected_api)
        .merge(protected_profile)
        .merge(protected_attachments)
        .layer(compression)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::atomic::{AtomicU64, Ordering},
        time::Duration,
    };

    use axum::{
        body::{to_bytes, Body, Bytes},
        extract::{Path, Query},
        http::{
            header::{
                ACCEPT_ENCODING, AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, ETAG,
                IF_NONE_MATCH, IF_RANGE, RANGE,
            },
            HeaderMap, Request,
        },
        response::IntoResponse,
        Json,
    };
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use tokio::{
        net::TcpListener,
        sync::{watch, Mutex},
    };
    use tower::ServiceExt;

    use crate::{
        config::{CdsEndpointConfig, HUB_CAPABILITIES},
        http::{
            idempotency::OP_ID_HEADER,
            media_routes::{ATTACHMENT_NAME_HEADER, MAX_ATTACHMENT_UPLOAD_BYTES},
        },
    };

    use super::*;

    async fn spawn_mock_cds() -> (u16, String, String, CancellationToken) {
        let cancel = CancellationToken::new();
        let mock_router = Router::new()
            .route(
                "/v1/hub/info",
                get(|| async {
                    Json(json!({
                        "hubEpoch": "epoch-test-1",
                        "latestSeq": 42
                    }))
                }),
            )
            .route(
                "/v1/hub/bootstrap",
                get(|| async {
                    Json(json!({
                        "hubEpoch": "epoch-test-1",
                        "latestSeq": 42,
                        "owners": [{
                            "ownerType": "agent",
                            "ownerId": "agent_1",
                            "displayName": "Nova",
                            "ownerMode": "",
                            "metadata": {
                                "model": "gemini-2.5-flash",
                                "systemPrompt": "You are Nova, a concise engineering assistant helping verify VCP Mobile Hub compression thresholds."
                            },
                            "updatedAt": 1700000000000_i64,
                            "changeSeq": 1
                        }],
                        "topics": [{
                            "ownerType": "agent",
                            "ownerId": "agent_1",
                            "topicId": "topic_1",
                            "displayName": "Main",
                            "createdAt": 1700000000000_i64,
                            "unread": true,
                            "metadata": { "unread": true },
                            "msgCount": 1,
                            "lastMessageAt": 1700000000500_i64,
                            "changeSeq": 42,
                            "messageChangeSeq": 42,
                            "historyResetSeq": 0,
                            "isArchived": false,
                            "updatedAt": 1700000000500_i64
                        }],
                        "avatars": []
                    }))
                }),
            )
            .route(
                "/v1/hub/topics/{ownerType}/{ownerId}/{topicId}/messages",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let echoed_epoch = q
                        .get("hub_epoch")
                        .cloned()
                        .unwrap_or_else(|| "epoch-test-1".to_string());
                    Json(json!({
                        "hubEpoch": echoed_epoch,
                        "historyResetSeq": 0,
                        "remoteMsgCount": 1,
                        "topicSeq": 42,
                        "rangeStart": 0,
                        "rangeEnd": 0,
                        "messages": [
                            {
                                "id": "m1",
                                "role": "user",
                                "isGroupMessage": false,
                                "content": "hello world",
                                "timestamp": 2000,
                                "updatedAt": 2000,
                                "remoteOrdinal": 0,
                                "contentHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                                "attachments": [],
                                "liveReferences": []
                            }
                        ],
                        "deletedIds": [],
                        "historyReset": false,
                        "tooManyChanges": false
                    }))
                }),
            )
            .route(
                "/v1/hub/archived-topics",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let limit = q
                        .get("limit")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(50);
                    Json(json!({
                        "items": [],
                        "total": limit
                    }))
                }),
            )
            .route(
                "/v1/hub/avatars/{ownerType}/{ownerId}",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag123\"")
                    {
                        return Response::builder()
                            .status(StatusCode::NOT_MODIFIED)
                            .header(ETAG, "\"etag123\"")
                            .body(Body::empty())
                            .unwrap();
                    }
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, "image/png")
                        .header(ETAG, "\"etag123\"")
                        .body(Body::from(vec![
                            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A,
                        ]))
                        .unwrap()
                }),
            )
            .route(
                "/v1/hub/bulk/messages",
                post(|Json(body): Json<Value>| async move {
                    let epoch = body
                        .get("hubEpoch")
                        .and_then(Value::as_str)
                        .unwrap_or("epoch-test-1");
                    let ndjson = format!(
                        "{{\"type\":\"topic_start\",\"ownerType\":\"agent\",\"ownerId\":\"agent_1\",\"topicId\":\"topic_1\",\"incremental\":false,\"hubEpoch\":\"{epoch}\",\"historyResetSeq\":0,\"remoteMsgCount\":1,\"topicSeq\":42}}\n\
                         {{\"type\":\"message\",\"id\":\"m1\",\"role\":\"assistant\",\"isGroupMessage\":false,\"content\":\"kept\",\"timestamp\":2000,\"updatedAt\":2000,\"remoteOrdinal\":0,\"contentHash\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"attachments\":[],\"liveReferences\":[]}}\n\
                         {{\"type\":\"topic_end\",\"ownerType\":\"agent\",\"ownerId\":\"agent_1\",\"topicId\":\"topic_1\",\"incremental\":false,\"count\":1,\"rangeStart\":0,\"rangeEnd\":0,\"hubEpoch\":\"{epoch}\",\"historyResetSeq\":0,\"remoteMsgCount\":1,\"topicSeq\":42}}\n"
                    );
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, "application/x-ndjson")
                        .body(Body::from(ndjson))
                        .unwrap()
                }),
            );

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let shutdown = cancel.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_router)
                .with_graceful_shutdown(shutdown.cancelled_owned())
                .await;
        });
        (port, "cds-auth".to_string(), "cds-view".to_string(), cancel)
    }

    #[tokio::test]
    async fn health_auth_projection_avatar_compression_and_bulk_zstd_end_to_end() {
        let (cds_port, cds_auth, cds_view, mock_cancel) = spawn_mock_cds().await;
        let shutdown = CancellationToken::new();
        let ws_hub = WsHub::new(shutdown.clone());
        let live_hub = LiveHub::new(shutdown.clone());
        let cds = CdsProxy::new(ws_hub.clone(), live_hub.clone());
        let (cds_tx, cds_rx) = watch::channel(Some(CdsEndpointConfig {
            host: "127.0.0.1".to_string(),
            port: cds_port,
            auth_token: Arc::from(cds_auth),
            view_token: Arc::from(cds_view),
            instance_id: "inst-1".to_string(),
        }));
        cds.spawn_supervisor(cds_rx, shutdown.clone());
        tokio::time::sleep(Duration::from_millis(80)).await;

        let router = build_router(
            AppState {
                cds,
                ws_hub,
                live_hub,
                host_pipe: HostPipeClient::with_writer(
                    Box::new(std::io::sink()),
                    shutdown.clone(),
                    Duration::from_secs(5),
                ),
                op_id_cache: OpIdCache::default(),
                shutdown: shutdown.clone(),
                bulk_zstd_level: 2,
                auth_token: Arc::from("hub-secret"),
                profile_store: ProfileStore::new(None),
            },
            Arc::from("hub-secret"),
        );

        // 1. /hub/health requires no auth
        let resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 2. Protected route rejects missing auth and ?token=
        let unauth = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/info")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let query_tok = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/info?token=hub-secret")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(query_tok.status(), StatusCode::UNAUTHORIZED);

        // 3. /hub/info omits dead retentionFloorSeq and returns streamlined watermark
        let info_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/info")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(info_resp.status(), StatusCode::OK);
        let info_json: Value =
            serde_json::from_slice(&to_bytes(info_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(info_json["hubEpoch"], "epoch-test-1");
        assert_eq!(info_json["latestSeq"], 42);
        assert!(info_json.get("retentionFloorSeq").is_none());

        // 4. /hub/bootstrap compresses JSON with zstd, derives unread, omits dead fields
        let boot_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/bootstrap?tailLimit=0")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(ACCEPT_ENCODING, "zstd")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(boot_resp.status(), StatusCode::OK);
        assert_eq!(
            boot_resp
                .headers()
                .get(CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok()),
            Some("zstd")
        );
        let compressed = to_bytes(boot_resp.into_body(), usize::MAX).await.unwrap();
        let decompressed = zstd::stream::decode_all(compressed.as_ref()).unwrap();
        let boot_json: Value = serde_json::from_slice(&decompressed).unwrap();
        assert_eq!(boot_json["topics"][0]["unread"], true);
        assert!(boot_json["topics"][0].get("contentRevision").is_none());
        assert!(boot_json["topics"][0].get("historyRevision").is_none());

        // 5. /hub/topics/.../messages forwards hub_epoch + since_seq and returns streamlined watermark
        let msg_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/topics/agent/agent_1/topic_1/messages?since_seq=10&hub_epoch=epoch-fwd-1")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(msg_resp.status(), StatusCode::OK);
        let msg_json: Value =
            serde_json::from_slice(&to_bytes(msg_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(msg_json["hubEpoch"], "epoch-fwd-1");
        assert_eq!(msg_json["historyResetSeq"], 0);
        assert!(msg_json.get("historyRevision").is_none());
        assert!(msg_json.get("tailContiguous").is_none());
        assert_eq!(msg_json["messages"][0]["id"], "m1");

        // 6. /hub/archived-topics aligns limit cap to 500
        let arch_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/archived-topics?limit=500")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(arch_resp.status(), StatusCode::OK);
        let arch_json: Value =
            serde_json::from_slice(&to_bytes(arch_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(arch_json["total"], 500);

        // 7. /hub/avatars skips compression & honors If-None-Match 304
        let av_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/avatars/agent/agent_1")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(ACCEPT_ENCODING, "zstd")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(av_resp.status(), StatusCode::OK);
        assert!(av_resp.headers().get(CONTENT_ENCODING).is_none());
        assert_eq!(av_resp.headers().get(ETAG).unwrap(), "\"etag123\"");

        let av_304 = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/hub/avatars/agent/agent_1")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(IF_NONE_MATCH, "\"etag123\"")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(av_304.status(), StatusCode::NOT_MODIFIED);

        // 8. /hub/bulk/messages forwards hubEpoch & streams zstd NDJSON with streamlined frames
        let bulk_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/bulk/messages")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/json")
                    .header(ACCEPT_ENCODING, "zstd, gzip")
                    .body(Body::from(r#"{"mode":"all","hubEpoch":"epoch-bulk-9"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bulk_resp.status(), StatusCode::OK);
        assert_eq!(
            bulk_resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/x-ndjson+zstd")
        );
        assert!(bulk_resp.headers().get(CONTENT_ENCODING).is_none());
        let bulk_zstd = to_bytes(bulk_resp.into_body(), usize::MAX).await.unwrap();
        let bulk_plain = zstd::stream::decode_all(bulk_zstd.as_ref()).unwrap();
        let lines: Vec<Value> = String::from_utf8(bulk_plain)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["type"], "topic_start");
        assert_eq!(lines[0]["hubEpoch"], "epoch-bulk-9");
        assert!(lines[0].get("historyRevision").is_none());
        assert_eq!(lines[1]["type"], "message");
        assert_eq!(lines[1]["id"], "m1");
        assert_eq!(lines[2]["type"], "topic_end");
        assert_eq!(lines[2]["hubEpoch"], "epoch-bulk-9");
        assert_eq!(lines[2]["count"], 1);
        assert!(lines[2].get("historyRevision").is_none());

        drop(cds_tx);
        shutdown.cancel();
        mock_cancel.cancel();
    }

    #[tokio::test]
    async fn attachments_proxy_upload_download_range_etag_thumb_and_errors() {
        type MockAttachmentStore = Arc<Mutex<HashMap<String, (String, Vec<u8>)>>>;
        let store: MockAttachmentStore = Arc::new(Mutex::new(HashMap::new()));
        let cancel = CancellationToken::new();

        let upload_store = store.clone();
        let download_store = store.clone();
        let mock_router = Router::new()
            .route(
                "/v1/hub/info",
                get(|| async {
                    Json(json!({
                        "hubEpoch": "epoch-att-1",
                        "latestSeq": 1
                    }))
                }),
            )
            .route(
                "/v1/chat/attachments",
                post(
                    move |Query(q): Query<HashMap<String, String>>,
                          headers: HeaderMap,
                          body: Body| {
                        let upload_store = upload_store.clone();
                        async move {
                            let name = q
                                .get("name")
                                .cloned()
                                .or_else(|| {
                                    headers
                                        .get(ATTACHMENT_NAME_HEADER)
                                        .and_then(|v| v.to_str().ok())
                                        .map(str::to_string)
                                })
                                .unwrap_or_default();
                            let kind = q
                                .get("type")
                                .cloned()
                                .or_else(|| {
                                    headers
                                        .get(CONTENT_TYPE)
                                        .and_then(|v| v.to_str().ok())
                                        .map(str::to_string)
                                })
                                .unwrap_or_else(|| "application/octet-stream".to_string());
                            let bytes = to_bytes(body, usize::MAX).await.unwrap().to_vec();
                            if kind == "image/png" && !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                                return (
                                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                                    Json(json!({
                                        "error": {
                                            "code": "TYPE_MISMATCH",
                                            "message": "declared image/png does not match magic",
                                            "retryable": false
                                        }
                                    })),
                                )
                                    .into_response();
                            }
                            let hash = hex::encode(Sha256::digest(&bytes));
                            let ext = name
                                .rfind('.')
                                .filter(|&i| i > 0)
                                .map(|i| &name[i..])
                                .unwrap_or("");
                            let internal_file_name = format!("{hash}{ext}");
                            let mut guard = upload_store.lock().await;
                            let existing = guard.contains_key(&hash);
                            guard.insert(hash.clone(), (kind.clone(), bytes.clone()));
                            let internal_path = format!(
                                "file://D:\\SecretDesktop\\UserData\\attachments\\{internal_file_name}"
                            );
                            (
                                StatusCode::OK,
                                Json(json!({
                                    "ok": true,
                                    "existing": existing,
                                    "textExtraction": if kind == "text/plain" { "notExtracted" } else { "notApplicable" },
                                    "attachment": {
                                        "type": kind,
                                        "src": internal_path,
                                        "name": name,
                                        "size": bytes.len(),
                                        "_fileManagerData": {
                                            "id": format!("attachment_{hash}"),
                                            "name": name,
                                            "internalFileName": internal_file_name,
                                            "internalPath": internal_path,
                                            "type": kind,
                                            "size": bytes.len(),
                                            "hash": hash,
                                            "createdAt": 1700000000000_u64
                                        }
                                    }
                                })),
                            )
                                .into_response()
                        }
                    },
                ),
            )
            .route(
                "/v1/chat/attachments/{id}",
                get(
                    move |Path(id): Path<String>,
                          Query(q): Query<HashMap<String, String>>,
                          headers: HeaderMap| {
                        let download_store = download_store.clone();
                        async move {
                            let hash = id.split('.').next().unwrap_or(&id);
                            let guard = download_store.lock().await;
                            let Some((mime, data)) = guard.get(hash) else {
                                return (
                                    StatusCode::NOT_FOUND,
                                    Json(json!({
                                        "error": { "code": "NOT_FOUND", "message": "missing", "retryable": false }
                                    })),
                                )
                                    .into_response();
                            };
                            if let Some(edge) = q.get("thumb") {
                                if !mime.starts_with("image/") {
                                    return (
                                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                                        Json(json!({
                                            "error": { "code": "NOT_AN_IMAGE", "message": "not image", "retryable": false }
                                        })),
                                    )
                                        .into_response();
                                }
                                if edge == "9999" {
                                    return (
                                        StatusCode::UNPROCESSABLE_ENTITY,
                                        Json(json!({
                                            "error": { "code": "IMAGE_TOO_LARGE", "message": "too many pixels", "retryable": false }
                                        })),
                                    )
                                        .into_response();
                                }
                                let thumb_bytes = b"\xff\xd8\xffTHUMB".to_vec();
                                return Response::builder()
                                    .status(StatusCode::OK)
                                    .header(CONTENT_TYPE, "image/jpeg")
                                    .header(CONTENT_LENGTH, thumb_bytes.len())
                                    .header(ETAG, format!("\"{hash}-t{edge}\""))
                                    .header(ACCEPT_RANGES, "bytes")
                                    .body(Body::from(thumb_bytes))
                                    .unwrap();
                            }
                            let etag = format!("\"{hash}\"");
                            if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                                == Some(etag.as_str())
                            {
                                return Response::builder()
                                    .status(StatusCode::NOT_MODIFIED)
                                    .header(ETAG, etag)
                                    .header(ACCEPT_RANGES, "bytes")
                                    .body(Body::empty())
                                    .unwrap();
                            }
                            if let Some(range) = headers.get(RANGE).and_then(|v| v.to_str().ok()) {
                                let if_range_matches = headers
                                    .get(IF_RANGE)
                                    .and_then(|v| v.to_str().ok())
                                    .is_none_or(|known| known == etag);
                                if if_range_matches {
                                    if range == "bytes=0-3" && data.len() >= 4 {
                                        return Response::builder()
                                            .status(StatusCode::PARTIAL_CONTENT)
                                            .header(CONTENT_TYPE, mime.as_str())
                                            .header(CONTENT_LENGTH, 4)
                                            .header(CONTENT_RANGE, format!("bytes 0-3/{}", data.len()))
                                            .header(ETAG, etag)
                                            .header(ACCEPT_RANGES, "bytes")
                                            .body(Body::from(data[..4].to_vec()))
                                            .unwrap();
                                    }
                                    return Response::builder()
                                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                                        .header(CONTENT_RANGE, format!("bytes */{}", data.len()))
                                        .header(ETAG, etag)
                                        .body(Body::empty())
                                        .unwrap();
                                }
                            }
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, mime.as_str())
                                .header(CONTENT_LENGTH, data.len())
                                .header(ETAG, etag)
                                .header(ACCEPT_RANGES, "bytes")
                                .body(Body::from(data.clone()))
                                .unwrap()
                        }
                    },
                ),
            );

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock_shutdown = cancel.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_router)
                .with_graceful_shutdown(mock_shutdown.cancelled_owned())
                .await;
        });

        let shutdown = CancellationToken::new();
        let ws_hub = WsHub::new(shutdown.clone());
        let live_hub = LiveHub::new(shutdown.clone());
        let cds = CdsProxy::new(ws_hub.clone(), live_hub.clone());
        let (cds_tx, cds_rx) = watch::channel(Some(CdsEndpointConfig {
            host: "127.0.0.1".to_string(),
            port,
            auth_token: Arc::from("cds-auth"),
            view_token: Arc::from("cds-view"),
            instance_id: "inst-att".to_string(),
        }));
        cds.spawn_supervisor(cds_rx, shutdown.clone());
        tokio::time::sleep(Duration::from_millis(80)).await;

        let router = build_router(
            AppState {
                cds,
                ws_hub,
                live_hub,
                host_pipe: HostPipeClient::with_writer(
                    Box::new(std::io::sink()),
                    shutdown.clone(),
                    Duration::from_secs(5),
                ),
                op_id_cache: OpIdCache::default(),
                shutdown: shutdown.clone(),
                bulk_zstd_level: 2,
                auth_token: Arc::from("hub-secret"),
                profile_store: ProfileStore::new(None),
            },
            Arc::from("hub-secret"),
        );

        let too_big = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/attachments?name=big.bin")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(
                        CONTENT_LENGTH,
                        (MAX_ATTACHMENT_UPLOAD_BYTES + 1).to_string(),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);

        let png_bytes = b"\x89PNG\r\n\x1a\nPAYLOAD_PNG_DATA".to_vec();
        let expected_hash = hex::encode(Sha256::digest(&png_bytes));
        let up1 = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/attachments?name=%E7%8C%AB.png")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "image/png")
                    .header(CONTENT_LENGTH, png_bytes.len().to_string())
                    .body(Body::from(png_bytes.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(up1.status(), StatusCode::OK);
        let up1_text = String::from_utf8(
            to_bytes(up1.into_body(), usize::MAX)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(!up1_text.contains("SecretDesktop"));
        assert!(!up1_text.contains("file://"));
        let up1_json: Value = serde_json::from_str(&up1_text).unwrap();
        assert_eq!(up1_json["attachment"]["hash"], expected_hash);

        let dl_206 = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/hub/attachments/{expected_hash}"))
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(RANGE, "bytes=0-3")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dl_206.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            to_bytes(dl_206.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            &png_bytes[..4]
        );

        let dl_304 = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/hub/attachments/{expected_hash}"))
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(IF_NONE_MATCH, format!("\"{expected_hash}\""))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dl_304.status(), StatusCode::NOT_MODIFIED);

        let dl_thumb = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/hub/attachments/{expected_hash}.png?thumb=256"))
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dl_thumb.status(), StatusCode::OK);

        // Chunked upload exceeding 64 MiB (without Content-Length) returns 413 cleanly.
        let chunk_1m = Bytes::from(vec![0xABu8; 1024 * 1024]);
        let over_stream = futures::stream::iter(
            (0..65).map(move |_| Ok::<Bytes, std::io::Error>(chunk_1m.clone())),
        );
        let up_overflow = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/attachments?name=overflow.bin")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/octet-stream")
                    .body(Body::from_stream(over_stream))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(up_overflow.status(), StatusCode::PAYLOAD_TOO_LARGE);

        drop(cds_tx);
        shutdown.cancel();
        cancel.cancel();
    }

    #[tokio::test]
    async fn turns_append_supports_op_id_replay_and_passes_through_422_and_409_subcodes() {
        let cds_hits = Arc::new(AtomicU64::new(0));
        let missing_hash = "a".repeat(64);
        let cancel = CancellationToken::new();

        let hits_clone = cds_hits.clone();
        let hash_clone = missing_hash.clone();
        let mock_router = Router::new()
            .route(
                "/v1/hub/info",
                get(|| async {
                    Json(json!({
                        "hubEpoch": "epoch-replay-1",
                        "latestSeq": 5
                    }))
                }),
            )
            .route(
                "/v1/hub/topics/{ownerType}/{ownerId}/{topicId}/turns/append",
                post(move |Json(payload): Json<Value>| {
                    let hits = hits_clone.clone();
                    let missing = hash_clone.clone();
                    async move {
                        let call_no = hits.fetch_add(1, Ordering::Relaxed) + 1;
                        let first_id = payload["messages"][0]["id"].as_str().unwrap_or("");
                        if first_id == "msg_missing_att" {
                            return (
                                StatusCode::UNPROCESSABLE_ENTITY,
                                Json(json!({
                                    "error": {
                                        "code": "attachment_missing",
                                        "message": "missing attachment on desktop CAS",
                                        "retryable": false,
                                        "missingHashes": [missing]
                                    }
                                })),
                            )
                                .into_response();
                        }
                        if first_id == "msg_streaming" {
                            return (
                                StatusCode::CONFLICT,
                                Json(json!({
                                    "error": {
                                        "code": "message_streaming",
                                        "message": "topic is currently streaming",
                                        "retryable": false
                                    }
                                })),
                            )
                                .into_response();
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "ok": true,
                                "mutated": true,
                                "replayed": false,
                                "revision": format!("rev-{call_no}"),
                                "hubEpoch": "epoch-replay-1",
                                "historyResetSeq": 0,
                                "remoteMsgCount": 2,
                                "topicSeq": 10,
                                "assignedOrdinals": [
                                    { "msgId": first_id, "ordinal": 0 }
                                ]
                            })),
                        )
                            .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock_shutdown = cancel.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_router)
                .with_graceful_shutdown(mock_shutdown.cancelled_owned())
                .await;
        });

        let shutdown = CancellationToken::new();
        let ws_hub = WsHub::new(shutdown.clone());
        let live_hub = LiveHub::new(shutdown.clone());
        let cds = CdsProxy::new(ws_hub.clone(), live_hub.clone());
        let (cds_tx, cds_rx) = watch::channel(Some(CdsEndpointConfig {
            host: "127.0.0.1".to_string(),
            port,
            auth_token: Arc::from("cds-auth"),
            view_token: Arc::from("cds-view"),
            instance_id: "inst-replay".to_string(),
        }));
        cds.spawn_supervisor(cds_rx, shutdown.clone());
        tokio::time::sleep(Duration::from_millis(80)).await;

        let router = build_router(
            AppState {
                cds,
                ws_hub,
                live_hub,
                host_pipe: HostPipeClient::with_writer(
                    Box::new(std::io::sink()),
                    shutdown.clone(),
                    Duration::from_secs(5),
                ),
                op_id_cache: OpIdCache::default(),
                shutdown: shutdown.clone(),
                bulk_zstd_level: 2,
                auth_token: Arc::from("hub-secret"),
                profile_store: ProfileStore::new(None),
            },
            Arc::from("hub-secret"),
        );

        assert!(HUB_CAPABILITIES.contains(&"hub.replay.v1"));

        let resp_422 = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/topics/agent/a1/t1/turns/append")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/json")
                    .header(OP_ID_HEADER, "op-replay-att")
                    .body(Body::from(
                        json!({ "messages": [{ "id": "msg_missing_att", "role": "user", "content": "hi", "timestamp": 1 }] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_422.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body_422: Value =
            serde_json::from_slice(&to_bytes(resp_422.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(body_422["error"]["code"], "attachment_missing");
        assert_eq!(body_422["error"]["missingHashes"], json!([missing_hash]));

        let resp_409 = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/topics/agent/a1/t1/turns/append")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/json")
                    .header(OP_ID_HEADER, "op-replay-busy")
                    .body(Body::from(
                        json!({ "messages": [{ "id": "msg_streaming", "role": "user", "content": "hi", "timestamp": 2 }] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_409.status(), StatusCode::CONFLICT);
        let body_409: Value =
            serde_json::from_slice(&to_bytes(resp_409.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(body_409["error"]["code"], "message_streaming");

        let hits_before = cds_hits.load(Ordering::Relaxed);
        let ok_body = json!({
            "baseMsgId": null,
            "messages": [{ "id": "msg_u1", "role": "user", "content": "offline", "timestamp": 3 }]
        })
        .to_string();
        let make_ok_req = || {
            Request::builder()
                .method("POST")
                .uri("/hub/topics/agent/a1/t1/turns/append")
                .header(AUTHORIZATION, "Bearer hub-secret")
                .header(CONTENT_TYPE, "application/json")
                .header(OP_ID_HEADER, "op-replay-ok")
                .body(Body::from(ok_body.clone()))
                .unwrap()
        };
        let first = router.clone().oneshot(make_ok_req()).await.unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let first_json: Value =
            serde_json::from_slice(&to_bytes(first.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(first_json["ok"], true);
        assert_eq!(first_json["hubEpoch"], "epoch-replay-1");
        assert_eq!(first_json["historyResetSeq"], 0);
        assert_eq!(first_json["assignedOrdinals"][0]["msgId"], "msg_u1");

        let replay = router.clone().oneshot(make_ok_req()).await.unwrap();
        assert_eq!(replay.status(), StatusCode::OK);
        let replay_json: Value =
            serde_json::from_slice(&to_bytes(replay.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(replay_json, first_json);
        assert_eq!(cds_hits.load(Ordering::Relaxed), hits_before + 1);

        drop(cds_tx);
        shutdown.cancel();
        cancel.cancel();
    }

    struct AutoHostPipeWriter {
        pipe: std::sync::Weak<std::sync::Mutex<Option<HostPipeClient>>>,
        ops_log: Arc<std::sync::Mutex<Vec<(String, Value)>>>,
        line_buf: Vec<u8>,
    }

    impl std::io::Write for AutoHostPipeWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.line_buf.extend_from_slice(buf);
            while let Some(nl) = self.line_buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.line_buf.drain(..=nl).collect();
                if let Ok(frame) = serde_json::from_slice::<Value>(&line) {
                    if frame["type"] == "host_call" {
                        let id = frame["id"].as_u64().unwrap();
                        let op = frame["op"].as_str().unwrap_or("").to_string();
                        let params = frame["params"].clone();
                        self.ops_log
                            .lock()
                            .unwrap()
                            .push((op.clone(), params.clone()));
                        let data = match op.as_str() {
                            "topic.create" => json!({
                                "ok": true,
                                "topicId": params["topicId"],
                                "created": true
                            }),
                            _ => json!({ "ok": true }),
                        };
                        if let Some(slot) = self.pipe.upgrade() {
                            if let Some(client) = slot.lock().unwrap().clone() {
                                client.resolve(crate::config::HostResultFrame {
                                    id,
                                    ok: true,
                                    data: Some(data),
                                    status: None,
                                    code: None,
                                    message: None,
                                });
                            }
                        }
                    }
                }
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn chat_submit_watermarks_reconcile_barrier_and_fork_append_rollback() {
        let reconcile_calls = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let missing_hash = "b".repeat(64);
        let cancel = CancellationToken::new();

        let rec_clone = reconcile_calls.clone();
        let missing_clone = missing_hash.clone();
        let mock_router = Router::new()
            .route(
                "/v1/hub/info",
                get(|| async {
                    Json(json!({
                        "hubEpoch": "epoch-fork-1",
                        "latestSeq": 20
                    }))
                }),
            )
            .route(
                "/v1/hub/reconcile-owner",
                post(move |Json(payload): Json<Value>| {
                    let rec = rec_clone.clone();
                    async move {
                        rec.lock().unwrap().push(payload);
                        Json(json!({ "ok": true, "latestSeq": 21 }))
                    }
                }),
            )
            .route(
                "/v1/chat/submit",
                post(|Json(payload): Json<Value>| async move {
                    let q_id = payload["message"]["id"]
                        .as_str()
                        .unwrap_or("q_1")
                        .to_string();
                    Json(json!({
                        "ok": true,
                        "id": "entry_1",
                        "messageId": q_id,
                        "replayed": false,
                        "queued": false,
                        "hubEpoch": "epoch-fork-1",
                        "historyResetSeq": 0,
                        "remoteMsgCount": 8,
                        "topicSeq": 33,
                        "questionOrdinal": 7
                    }))
                }),
            )
            .route(
                "/v1/hub/topics/{ownerType}/{ownerId}/{topicId}/turns/append",
                post(move |Json(payload): Json<Value>| {
                    let missing = missing_clone.clone();
                    async move {
                        let first_id = payload["messages"][0]["id"].as_str().unwrap_or("");
                        if first_id == "msg_need_att" {
                            return (
                                StatusCode::UNPROCESSABLE_ENTITY,
                                Json(json!({
                                    "error": {
                                        "code": "attachment_missing",
                                        "message": "missing CAS attachment",
                                        "retryable": false,
                                        "missingHashes": [missing]
                                    }
                                })),
                            )
                                .into_response();
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "ok": true,
                                "mutated": true,
                                "replayed": false,
                                "revision": "rev-fork-1",
                                "hubEpoch": "epoch-fork-1",
                                "historyResetSeq": 0,
                                "remoteMsgCount": 1,
                                "topicSeq": 22,
                                "assignedOrdinals": [
                                    { "msgId": first_id, "ordinal": 0 }
                                ]
                            })),
                        )
                            .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock_shutdown = cancel.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_router)
                .with_graceful_shutdown(mock_shutdown.cancelled_owned())
                .await;
        });

        let shutdown = CancellationToken::new();
        let ws_hub = WsHub::new(shutdown.clone());
        let live_hub = LiveHub::new(shutdown.clone());
        let cds = CdsProxy::new(ws_hub.clone(), live_hub.clone());
        let (cds_tx, cds_rx) = watch::channel(Some(CdsEndpointConfig {
            host: "127.0.0.1".to_string(),
            port,
            auth_token: Arc::from("cds-auth"),
            view_token: Arc::from("cds-view"),
            instance_id: "inst-fork".to_string(),
        }));
        cds.spawn_supervisor(cds_rx, shutdown.clone());
        tokio::time::sleep(Duration::from_millis(80)).await;

        let pipe_holder: Arc<std::sync::Mutex<Option<HostPipeClient>>> =
            Arc::new(std::sync::Mutex::new(None));
        let ops_log = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let host_pipe = HostPipeClient::with_writer(
            Box::new(AutoHostPipeWriter {
                pipe: Arc::downgrade(&pipe_holder),
                ops_log: ops_log.clone(),
                line_buf: Vec::new(),
            }),
            shutdown.clone(),
            Duration::from_secs(5),
        );
        *pipe_holder.lock().unwrap() = Some(host_pipe.clone());

        let router = build_router(
            AppState {
                cds,
                ws_hub,
                live_hub,
                host_pipe,
                op_id_cache: OpIdCache::default(),
                shutdown: shutdown.clone(),
                bulk_zstd_level: 2,
                auth_token: Arc::from("hub-secret"),
                profile_store: ProfileStore::new(None),
            },
            Arc::from("hub-secret"),
        );

        // 1. `/hub/chat/submit` passes through authoritative watermark receipt fields.
        let sub_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/chat/submit")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({
                            "topic": { "ownerType": "agent", "ownerId": "a1", "topicId": "t1" },
                            "message": { "id": "q_user_99", "role": "user", "content": "ping" }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sub_resp.status(), StatusCode::OK);
        let sub_json: Value =
            serde_json::from_slice(&to_bytes(sub_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(sub_json["hubEpoch"], "epoch-fork-1");
        assert_eq!(sub_json["historyResetSeq"], 0);
        assert_eq!(sub_json["remoteMsgCount"], 8);
        assert_eq!(sub_json["topicSeq"], 33);
        assert_eq!(sub_json["questionOrdinal"], 7);

        // 2. `/hub/topics/fork-append` rolls back empty topic (`topic.delete` + `reconcile-owner`) on 4xx error.
        let fail_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/hub/topics/fork-append")
                    .header(AUTHORIZATION, "Bearer hub-secret")
                    .header(CONTENT_TYPE, "application/json")
                    .header(OP_ID_HEADER, "op-fork-422")
                    .body(Body::from(
                        json!({
                            "ownerType": "agent",
                            "ownerId": "a1",
                            "title": "Main · 离线续聊",
                            "messages": [
                                { "id": "msg_need_att", "role": "user", "content": "file", "timestamp": 1700000000111_i64 }
                            ]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fail_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let logged_ops: Vec<String> = ops_log
            .lock()
            .unwrap()
            .iter()
            .map(|(op, _)| op.clone())
            .collect();
        assert_eq!(
            logged_ops,
            vec!["topic.create".to_string(), "topic.delete".to_string()]
        );
        assert_eq!(reconcile_calls.lock().unwrap().len(), 2);

        // 3. `/hub/topics/fork-append` happy path + `X-Hub-Op-Id` replay idempotency.
        ops_log.lock().unwrap().clear();
        reconcile_calls.lock().unwrap().clear();
        let fork_ok_body = json!({
            "ownerType": "agent",
            "ownerId": "a1",
            "title": "Main · 离线续聊",
            "messages": [
                { "id": "msg_fork_ok", "role": "user", "content": "continue", "timestamp": 1700000000222_i64 }
            ]
        })
        .to_string();
        let make_fork_req = || {
            Request::builder()
                .method("POST")
                .uri("/hub/topics/fork-append")
                .header(AUTHORIZATION, "Bearer hub-secret")
                .header(CONTENT_TYPE, "application/json")
                .header(OP_ID_HEADER, "op-fork-ok")
                .body(Body::from(fork_ok_body.clone()))
                .unwrap()
        };
        let fork_resp = router.clone().oneshot(make_fork_req()).await.unwrap();
        assert_eq!(fork_resp.status(), StatusCode::OK);
        let fork_json: Value =
            serde_json::from_slice(&to_bytes(fork_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(fork_json["ok"], true);
        assert_eq!(fork_json["created"], true);
        assert!(fork_json["topicId"]
            .as_str()
            .unwrap()
            .starts_with("topic_1700000000222_"));
        assert_eq!(fork_json["hubEpoch"], "epoch-fork-1");
        assert_eq!(fork_json["remoteMsgCount"], 1);
        assert_eq!(fork_json["assignedOrdinals"][0]["msgId"], "msg_fork_ok");

        let fork_replay = router.clone().oneshot(make_fork_req()).await.unwrap();
        assert_eq!(fork_replay.status(), StatusCode::OK);
        let fork_replay_json: Value =
            serde_json::from_slice(&to_bytes(fork_replay.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(fork_replay_json, fork_json);
        assert_eq!(ops_log.lock().unwrap().len(), 1);
        assert_eq!(reconcile_calls.lock().unwrap().len(), 1);

        drop(cds_tx);
        shutdown.cancel();
        cancel.cancel();
    }
}
