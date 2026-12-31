//! Mobile Hub read/write feed decomposed into a strict DAG:
//! - `dto`: wire DTO re-exports from `vcp_hub_contract` and SQL row mappers
//! - `catalog`: `/info`, `/bootstrap`, `/changes`, `/avatars`, `/archived-topics`, `/search/messages`
//! - `messages`: `/topics/.../messages` (window slice + incremental delta)
//! - `bulk`: `/bulk/messages` dedicated NDJSON streaming export
//! - `events`: `/events` monotonic SSE watermark stream with `Lagged` self-healing
//! - `mutations`: unified CAS engine (`mutate` & `turns/append`) with strong `ConflictKind`

mod bulk;
mod catalog;
mod dto;
mod events;
mod messages;
mod mutations;

use axum::{
    routing::{get, post},
    Router,
};

use crate::protocol::AppState;

pub fn json_routes() -> Router<AppState> {
    Router::new()
        .route("/v1/hub/info", get(catalog::hub_info))
        .route("/v1/hub/bootstrap", get(catalog::hub_bootstrap))
        .route("/v1/hub/changes", get(catalog::hub_changes))
        .route(
            "/v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages",
            get(messages::hub_topic_messages),
        )
        .route(
            "/v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/mutate",
            post(mutations::hub_topic_mutate),
        )
        .route(
            "/v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/turns/append",
            post(mutations::hub_topic_turns_append),
        )
        .route("/v1/hub/archived-topics", get(catalog::hub_archived_topics))
        .route(
            "/v1/hub/avatars/{owner_type}/{owner_id}",
            get(catalog::hub_avatar),
        )
        .route("/v1/hub/search/messages", post(catalog::hub_search))
        .route(
            "/v1/hub/reconcile-owner",
            post(catalog::hub_reconcile_owner),
        )
}

pub fn stream_routes() -> Router<AppState> {
    Router::new()
        .route("/v1/hub/events", get(events::hub_events))
        .route("/v1/hub/bulk/messages", post(bulk::hub_bulk_messages))
}

#[cfg(test)]
mod tests {
    use std::{fs, sync::Arc};

    use axum::{
        body::{to_bytes, Body},
        http::{
            header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH},
            Method, Request, StatusCode,
        },
        Router,
    };
    use serde_json::{json, Value};
    use tempfile::TempDir;
    use tokio::sync::Mutex;
    use tokio_util::sync::CancellationToken;
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::{
        config::{Cli, ServiceConfig},
        core::ChatCore,
        domain::OwnerType,
        identity::IdentityResolver,
        ingest::Reconciler,
        protocol::{self, AppState},
        search::SearchRuntime,
        storage::{now_ms, Database},
    };

    const TEST_TOKEN: &str = "test-hub-secret";
    const PNG_BYTES: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    ];

    fn test_app() -> (TempDir, Arc<ServiceConfig>, Database, Reconciler, Router) {
        let temp = TempDir::new().expect("create temp dir");
        let app_data = temp.path().join("AppData");
        fs::create_dir_all(app_data.join("Agents")).expect("create Agents");
        fs::create_dir_all(app_data.join("AgentGroups")).expect("create AgentGroups");
        fs::create_dir_all(app_data.join("UserData")).expect("create UserData");

        let config = Arc::new(
            ServiceConfig::from_cli(Cli {
                app_data,
                require_topic_archive_v1: false,
                host: "127.0.0.1".to_string(),
                port: 0,
                notify_enabled: false,
                tantivy_enabled: true,
                raw_event_capacity: 64,
                coalesced_path_capacity: 64,
                ingest_capacity: 16,
            })
            .expect("create config"),
        );
        let database = Database::open(&config.database_path).expect("open db");
        let reconciler = Reconciler::new(config.clone(), database.clone());
        let search = Some(SearchRuntime::new(
            config.index_dir.clone(),
            database.clone(),
        ));
        let reconcile_lock = Arc::new(Mutex::new(()));
        let cancellation = CancellationToken::new();
        let chat = ChatCore::new(
            reconciler.clone(),
            search.clone(),
            reconcile_lock.clone(),
            "view-token".to_string(),
            cancellation.clone(),
        )
        .expect("create chat core");
        let state = AppState {
            chat,
            instance_id: Uuid::new_v4(),
            auth_token: Arc::from(TEST_TOKEN),
            started_at: now_ms(),
            reconciler: reconciler.clone(),
            search,
            identity: IdentityResolver::new(database.clone()),
            cancellation,
            reconcile_lock,
        };
        let app = protocol::router(state);
        (temp, config, database, reconciler, app)
    }

    async fn send_json(
        app: &Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
        extra_headers: &[(&str, &str)],
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(AUTHORIZATION, format!("Bearer {TEST_TOKEN}"));
        for (k, v) in extra_headers {
            builder = builder.header(*k, *v);
        }
        let req = match body {
            Some(value) => builder
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&value).expect("encode body")))
                .expect("build request"),
            None => builder.body(Body::empty()).expect("build request"),
        };
        let resp = app.clone().oneshot(req).await.expect("oneshot request");
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = to_bytes(resp.into_body(), 10 * 1024 * 1024)
            .await
            .expect("read body")
            .to_vec();
        (status, headers, bytes)
    }

    fn write_owner(
        config: &ServiceConfig,
        owner_type: OwnerType,
        owner_id: &str,
        extra: Value,
        topic_ids: &[&str],
    ) {
        let base = match owner_type {
            OwnerType::Agent => &config.agents_dir,
            OwnerType::Group => &config.groups_dir,
        };
        let dir = base.join(owner_id);
        fs::create_dir_all(&dir).expect("create owner dir");
        let mut obj = extra.as_object().cloned().unwrap_or_default();
        obj.entry("name".to_string())
            .or_insert_with(|| Value::String(owner_id.to_string()));
        obj.insert(
            "topics".to_string(),
            Value::Array(
                topic_ids
                    .iter()
                    .enumerate()
                    .map(|(i, id)| json!({"id": id, "name": format!("Topic {id}"), "createdAt": 1000 + i}))
                    .collect(),
            ),
        );
        fs::write(
            dir.join("config.json"),
            serde_json::to_vec_pretty(&Value::Object(obj)).expect("serialize config"),
        )
        .expect("write config");
    }

    fn write_history(config: &ServiceConfig, owner_id: &str, topic_id: &str, msgs: Value) {
        let dir = config
            .user_data_dir
            .join(owner_id)
            .join("topics")
            .join(topic_id);
        fs::create_dir_all(&dir).expect("create topic dir");
        fs::write(
            dir.join("history.json"),
            serde_json::to_vec_pretty(&msgs).expect("serialize history"),
        )
        .expect("write history");
    }

    #[tokio::test]
    async fn hub_feed_watermark_contract_visibility_epoch_guards_and_tombstone_isolation() {
        let (_temp, config, _database, reconciler, app) = test_app();

        // 1. Auth guard check.
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/hub/info")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 2. Seed agent (with hidden checkpoint), empty-mode group, and disallowed game group.
        write_owner(
            &config,
            OwnerType::Agent,
            "agent-1",
            json!({"systemPrompt": "hi", "model": "m"}),
            &["topic-1"],
        );
        write_history(
            &config,
            "agent-1",
            "topic-1",
            json!([
                {"id": "m0", "role": "user", "content": "msg zero [闲聊]", "timestamp": 10},
                {"id": "cp0", "role": "user", "content": "checkpoint", "timestamp": 15, "contextCompaction": {"kind": "vchat-context-checkpoint"}},
                {"id": "m1", "role": "assistant", "content": "msg one", "timestamp": 20},
                {"id": "m2", "role": "user", "content": "msg two", "timestamp": 30},
                {"id": "m3", "role": "assistant", "content": "msg three", "timestamp": 40}
            ]),
        );
        write_history(
            &config,
            "agent-1",
            "sidechat_1700000000_deadbeef",
            json!([{"id": "ms0", "role": "user", "content": "secret sidechat", "timestamp": 50}]),
        );
        fs::write(config.agents_dir.join("agent-1/avatar.png"), PNG_BYTES).unwrap();

        write_owner(
            &config,
            OwnerType::Group,
            "group-empty-mode",
            json!({"mode": "", "members": ["agent-1"]}),
            &["tg-0"],
        );
        write_history(
            &config,
            "group-empty-mode",
            "tg-0",
            json!([{"id": "g0", "role": "user", "content": "group hello", "timestamp": 15}]),
        );
        write_owner(
            &config,
            OwnerType::Group,
            "group-game",
            json!({"mode": "game", "members": ["agent-1"]}),
            &["tg-game"],
        );
        write_history(
            &config,
            "group-game",
            "tg-game",
            json!([{"id": "gg0", "role": "user", "content": "game secret", "timestamp": 25}]),
        );
        fs::write(config.groups_dir.join("group-game/avatar.png"), PNG_BYTES).unwrap();

        reconciler.reconcile().await.expect("reconcile");

        // 3. /v1/hub/info & /v1/hub/bootstrap: dead fields absent, hub_visible counts dense.
        let (status, _, bytes) = send_json(&app, Method::GET, "/v1/hub/info", None, &[]).await;
        assert_eq!(status, StatusCode::OK);
        let info: Value = serde_json::from_slice(&bytes).unwrap();
        let hub_epoch = info["hubEpoch"].as_str().unwrap().to_string();
        assert!(!hub_epoch.is_empty());
        assert!(info.get("retentionFloorSeq").is_none());

        let (status, _, bytes) = send_json(&app, Method::GET, "/v1/hub/bootstrap", None, &[]).await;
        assert_eq!(status, StatusCode::OK);
        let boot: Value = serde_json::from_slice(&bytes).unwrap();
        let owner_ids: Vec<&str> = boot["owners"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["ownerId"].as_str().unwrap())
            .collect();
        assert_eq!(owner_ids, vec!["agent-1", "group-empty-mode"]);
        let t0 = &boot["topics"][0];
        assert_eq!(
            t0["msgCount"], 4,
            "hidden checkpoint excluded from hub msgCount"
        );
        assert_eq!(t0["unread"], false);
        assert!(t0.get("contentRevision").is_none());
        assert!(t0.get("historyRevision").is_none());

        // 4. Window slices (latest, before_ordinal, after_ordinal, around_msg_id) use dense hub_ordinal [0..3].
        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            "/v1/hub/topics/agent/agent-1/topic-1/messages?mode=latest&limit=2",
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let latest: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(latest["hubEpoch"], hub_epoch);
        assert_eq!(latest["rangeStart"], 2);
        assert_eq!(latest["rangeEnd"], 3);
        assert_eq!(latest["remoteMsgCount"], 4);
        assert!(latest.get("historyRevision").is_none());
        assert!(latest.get("tailContiguous").is_none());
        let topic_seq_before = latest["topicSeq"].as_u64().unwrap();

        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            "/v1/hub/topics/agent/agent-1/topic-1/messages?after_ordinal=1&limit=2",
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let after: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(after["rangeStart"], 2);
        assert_eq!(after["rangeEnd"], 3);

        // 5. P0-8: since_seq requires matching hub_epoch and since_seq <= latest_seq.
        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            &format!("/v1/hub/topics/agent/agent-1/topic-1/messages?since_seq={topic_seq_before}&hub_epoch=wrong-epoch"),
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["historyReset"],
            true
        );

        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            &format!("/v1/hub/topics/agent/agent-1/topic-1/messages?since_seq=999999&hub_epoch={hub_epoch}"),
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["historyReset"],
            true
        );

        // 6. Hide tail m3 (hub_visible 1 -> 0) and append m4: since_seq surfaces m3 in deletedIds and m4 in messages!
        write_history(
            &config,
            "agent-1",
            "topic-1",
            json!([
                {"id": "m0", "role": "user", "content": "msg zero [闲聊]", "timestamp": 10},
                {"id": "cp0", "role": "user", "content": "checkpoint", "timestamp": 15, "contextCompaction": {"kind": "vchat-context-checkpoint"}},
                {"id": "m1", "role": "assistant", "content": "msg one", "timestamp": 20},
                {"id": "m2", "role": "user", "content": "msg two", "timestamp": 30},
                {"id": "m3", "role": "assistant", "content": "msg three", "timestamp": 40, "status": "removed"},
                {"id": "m4", "role": "user", "content": "msg four", "timestamp": 50}
            ]),
        );
        reconciler
            .reconcile()
            .await
            .expect("reconcile visibility change");
        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            &format!("/v1/hub/topics/agent/agent-1/topic-1/messages?since_seq={topic_seq_before}&hub_epoch={hub_epoch}"),
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let delta: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(delta["historyReset"], false);
        assert_eq!(delta["deletedIds"], json!(["m3"]));
        assert_eq!(delta["messages"].as_array().unwrap().len(), 1);
        assert_eq!(delta["messages"][0]["id"], "m4");
        assert_eq!(delta["messages"][0]["remoteOrdinal"], 3);
        let seq_after_delta = delta["topicSeq"].as_u64().unwrap();

        // 7. P0-9: Deleting a topic & avatar in disallowed 'game' group must NOT leak tombstones in /changes!
        let (_, _, info_bytes) = send_json(&app, Method::GET, "/v1/hub/info", None, &[]).await;
        let seq_before_game_del = serde_json::from_slice::<Value>(&info_bytes).unwrap()
            ["latestSeq"]
            .as_u64()
            .unwrap();
        write_owner(
            &config,
            OwnerType::Group,
            "group-game",
            json!({"mode": "game", "members": ["agent-1"]}),
            &[],
        );
        let _ = fs::remove_dir_all(config.user_data_dir.join("group-game/topics/tg-game"));
        let _ = fs::remove_file(config.groups_dir.join("group-game/avatar.png"));
        reconciler.reconcile().await.expect("reconcile game delete");

        let (status, _, bytes) = send_json(
            &app,
            Method::GET,
            &format!("/v1/hub/changes?after_seq={seq_before_game_del}&hub_epoch={hub_epoch}"),
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let changes: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            !changes["topics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["topicId"] == "tg-game"),
            "disallowed game group topic tombstone must not leak"
        );
        assert!(
            !changes["avatars"]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a["ownerId"] == "group-game"),
            "disallowed game group avatar tombstone must not leak"
        );

        // 8. P0-8 Bulk: mismatched hubEpoch or out-of-range sinceSeq falls back to incremental:false (never skipped).
        let (status, headers, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/bulk/messages",
            Some(json!({
                "mode": "topics",
                "hubEpoch": "stale-epoch",
                "topics": [{
                    "ownerType": "agent",
                    "ownerId": "agent-1",
                    "topicId": "topic-1",
                    "sinceSeq": 999999
                }]
            })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers
            .get(CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("application/x-ndjson"));
        let lines: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let start = lines
            .iter()
            .find(|f| f["type"] == "topic_start")
            .expect("must not skip topic");
        assert_eq!(start["incremental"], false);
        assert_eq!(start["hubEpoch"], hub_epoch);
        assert!(start.get("historyRevision").is_none());
        let first_msg = lines
            .iter()
            .find(|f| f["type"] == "message")
            .expect("projected message frame");
        assert_eq!(first_msg["id"], "m0");
        assert_eq!(first_msg["remoteOrdinal"], 0);
        let end = lines.iter().find(|f| f["type"] == "topic_end").unwrap();
        assert_eq!(end["count"], 4);
        assert_eq!(end["remoteMsgCount"], 4);

        // Matching epoch with up-to-date sinceSeq emits empty incremental pair (never skipped).
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/bulk/messages",
            Some(json!({
                "mode": "topics",
                "hubEpoch": hub_epoch,
                "topics": [{
                    "ownerType": "agent",
                    "ownerId": "agent-1",
                    "topicId": "topic-1",
                    "sinceSeq": seq_after_delta
                }]
            })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let inc_lines: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(inc_lines.len(), 2);
        assert_eq!(inc_lines[0]["type"], "topic_start");
        assert_eq!(inc_lines[0]["incremental"], true);
        assert_eq!(inc_lines[1]["type"], "topic_end");
        assert_eq!(inc_lines[1]["count"], 0);

        // 9. Avatar ETag 200 -> 304 + Hub search excludes hidden checkpoint.
        let (status, headers, bytes) = send_json(
            &app,
            Method::GET,
            "/v1/hub/avatars/agent/agent-1",
            None,
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers.get(CACHE_CONTROL).unwrap(), "private, no-cache");
        assert_eq!(bytes, PNG_BYTES);
        let etag = headers.get(ETAG).unwrap().to_str().unwrap().to_string();
        let (status, _, _) = send_json(
            &app,
            Method::GET,
            "/v1/hub/avatars/agent/agent-1",
            None,
            &[(IF_NONE_MATCH.as_str(), etag.as_str())],
        )
        .await;
        assert_eq!(status, StatusCode::NOT_MODIFIED);

        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/search/messages",
            Some(json!({"query": "checkpoint", "sort": "time", "limit": 10})),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(serde_json::from_slice::<Value>(&bytes).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn hub_mutate_and_turns_append_atomic_watermarks_and_typed_conflicts() {
        let (_temp, config, _database, reconciler, app) = test_app();
        write_owner(
            &config,
            OwnerType::Agent,
            "agent-m",
            json!({"systemPrompt": "hi", "model": "m"}),
            &["topic-m"],
        );
        write_history(
            &config,
            "agent-m",
            "topic-m",
            json!([
                {"id": "d0", "role": "user", "content": "desktop base", "timestamp": 5000},
                {"id": "d1", "role": "assistant", "content": "desktop newer", "timestamp": 9000}
            ]),
        );
        reconciler.reconcile().await.expect("reconcile");

        // 1. patch_message works cleanly via unified CAS engine.
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/topics/agent/agent-m/topic-m/mutate",
            Some(json!({ "op": "patch_message", "msgId": "d1", "content": "edited", "updatedAt": 9500 })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["mutated"],
            true
        );

        // 1b. DeleteAttachment is idempotent (missing attachment hash returns 200 mutated:false).
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/topics/agent/agent-m/topic-m/mutate",
            Some(json!({
                "op": "delete_attachment",
                "msgId": "d1",
                "hash": "a".repeat(64)
            })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let idemp: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(idemp["ok"], true);
        assert_eq!(idemp["mutated"], false);

        // 1c. /v1/hub/reconcile-owner reconciles owner barrier and returns latestSeq.
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/reconcile-owner",
            Some(json!({ "ownerType": "agent", "ownerId": "agent-m" })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rec: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(rec["ok"], true);
        assert!(rec["latestSeq"].as_u64().unwrap() > 0);

        // 2. turns/append returns atomic (hubEpoch, historyResetSeq, topicSeq, remoteMsgCount, assignedOrdinals).
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/topics/agent/agent-m/topic-m/turns/append",
            Some(json!({
                "baseMsgId": "d0",
                "messages": [
                    {"id": "off-u1", "role": "user", "content": "offline q", "timestamp": 6000},
                    {"id": "off-a1", "role": "assistant", "content": "offline a", "timestamp": 6100, "finishReason": "completed"}
                ]
            })),
            &[],
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&bytes)
        );
        let appended: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(appended["mutated"], true);
        assert_eq!(appended["replayed"], false);
        assert!(!appended["hubEpoch"].as_str().unwrap().is_empty());
        assert_eq!(appended["remoteMsgCount"], 4);
        assert!(appended["topicSeq"].as_u64().unwrap() > 0);
        assert_eq!(
            appended["assignedOrdinals"],
            json!([{"msgId": "off-u1", "ordinal": 2}, {"msgId": "off-a1", "ordinal": 3}])
        );

        // 3. Idempotent replay preserves topicSeq & ordinals without re-mutating.
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/topics/agent/agent-m/topic-m/turns/append",
            Some(json!({
                "baseMsgId": "d0",
                "messages": [
                    {"id": "off-u1", "role": "user", "content": "stale", "timestamp": 6000},
                    {"id": "off-a1", "role": "assistant", "content": "stale", "timestamp": 6100}
                ]
            })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let replayed: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(replayed["replayed"], true);
        assert_eq!(replayed["mutated"], false);
        assert_eq!(replayed["topicSeq"], appended["topicSeq"]);

        // 4. Archived topic returns strong ConflictKind -> 409 topic_archived.
        fs::create_dir_all(config.user_data_dir.join("agent-m/archived-topics/topic-m")).unwrap();
        let (status, _, bytes) = send_json(
            &app,
            Method::POST,
            "/v1/hub/topics/agent/agent-m/topic-m/mutate",
            Some(json!({ "op": "patch_message", "msgId": "d1", "content": "blocked" })),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"]["code"],
            "topic_archived"
        );
    }
}
