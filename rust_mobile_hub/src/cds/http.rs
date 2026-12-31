use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock,
    },
    time::Duration,
};

use axum::body::Bytes;
use reqwest::{
    header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, IF_NONE_MATCH, IF_RANGE, RANGE},
    Client, RequestBuilder, StatusCode,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use vcp_hub_contract::dto::{
    HubBulkMessagesRequest, HubInfoResponse, HubOwnerType, HubReconcileOwnerRequest,
    HubReconcileOwnerResponse, HubSearchRequest, HubTopicMutateRequest, HubTopicMutateResponse,
    HubTurnAppendResponse,
};

use crate::{
    config::{encode_path_segment, CdsEndpointConfig, HubError, HubResult},
    live_hub::LiveHub,
    ws_hub::WsHub,
};

use super::{
    events_loop::run_events_loop,
    view_loop::run_view_stream_supervisor,
    wire::{CdsAttachmentUploadResponse, CdsChatStopResponse, CdsChatSubmitResponse},
};

const INFO_TIMEOUT: Duration = Duration::from_secs(10);
const UNARY_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(45);
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub(super) struct ActiveCds {
    pub endpoint: CdsEndpointConfig,
    pub client: Client,
}

impl ActiveCds {
    fn auth_header(&self) -> String {
        format!("Bearer {}", self.endpoint.auth_token)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.endpoint.base_url(), path)
    }
}

#[derive(Clone)]
pub struct CdsProxy {
    active: Arc<RwLock<Option<ActiveCds>>>,
    ws_hub: WsHub,
    live_hub: LiveHub,
}

impl CdsProxy {
    pub fn new(ws_hub: WsHub, live_hub: LiveHub) -> Self {
        Self {
            active: Arc::new(RwLock::new(None)),
            ws_hub,
            live_hub,
        }
    }

    /// Spawns the supervisor task reacting to `cds_state` updates from stdin.
    /// `WsHub` readiness and watermarks are driven solely by `events_loop` while active
    /// and cleared here on `cds_state(ready=false)` or client init failure.
    pub fn spawn_supervisor(
        &self,
        mut cds_rx: watch::Receiver<Option<CdsEndpointConfig>>,
        shutdown: CancellationToken,
    ) {
        let proxy = self.clone();
        tokio::spawn(async move {
            let mut instance_cancel: Option<CancellationToken> = None;
            let mut current_endpoint: Option<CdsEndpointConfig> = None;

            loop {
                let desired = cds_rx.borrow_and_update().clone();
                match desired {
                    None => {
                        if let Some(cancel) = instance_cancel.take() {
                            cancel.cancel();
                        }
                        current_endpoint = None;
                        *proxy.active.write().unwrap_or_else(|e| e.into_inner()) = None;
                        proxy.ws_hub.set_cds_state(false, None);
                        proxy.live_hub.on_cds_unavailable();
                    }
                    Some(endpoint) => {
                        let endpoint_changed = current_endpoint.as_ref() != Some(&endpoint);
                        if endpoint_changed {
                            if let Some(cancel) = instance_cancel.take() {
                                cancel.cancel();
                            }
                            match build_loopback_client() {
                                Ok(client) => {
                                    let active = ActiveCds {
                                        endpoint: endpoint.clone(),
                                        client,
                                    };
                                    *proxy.active.write().unwrap_or_else(|e| e.into_inner()) =
                                        Some(active.clone());
                                    current_endpoint = Some(endpoint);
                                    proxy.live_hub.set_cds_available(true);

                                    let child_cancel = shutdown.child_token();
                                    instance_cancel = Some(child_cancel.clone());

                                    tokio::spawn(run_events_loop(
                                        active.clone(),
                                        proxy.ws_hub.clone(),
                                        child_cancel.clone(),
                                    ));

                                    tokio::spawn(run_view_stream_supervisor(
                                        active,
                                        proxy.ws_hub.clone(),
                                        proxy.live_hub.clone(),
                                        child_cancel,
                                    ));
                                }
                                Err(error) => {
                                    tracing::error!(
                                        error = %error,
                                        "failed to build loopback HTTP client for CDS"
                                    );
                                    current_endpoint = None;
                                    *proxy.active.write().unwrap_or_else(|e| e.into_inner()) = None;
                                    proxy.ws_hub.set_cds_state(false, None);
                                    proxy.live_hub.on_cds_unavailable();
                                }
                            }
                        }
                    }
                }

                tokio::select! {
                    () = shutdown.cancelled() => {
                        if let Some(cancel) = instance_cancel.take() {
                            cancel.cancel();
                        }
                        break;
                    }
                    changed = cds_rx.changed() => {
                        if changed.is_err() {
                            if let Some(cancel) = instance_cancel.take() {
                                cancel.cancel();
                            }
                            break;
                        }
                    }
                }
            }
        });
    }

    fn require_active(&self) -> HubResult<ActiveCds> {
        self.active
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| HubError::CdsUnavailable("VCP-CDS is not ready".to_string()))
    }

    pub fn is_ready(&self) -> bool {
        self.active
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    // ---------- Unified Request Primitives ----------

    async fn get_raw_json(
        &self,
        path: &str,
        query: &[(String, String)],
        timeout: Duration,
        label: &str,
    ) -> HubResult<Bytes> {
        let active = self.require_active()?;
        let mut req = active
            .client
            .get(active.url(path))
            .header(AUTHORIZATION, active.auth_header())
            .timeout(timeout);
        if !query.is_empty() {
            req = req.query(query);
        }
        let resp = req.send().await.map_err(map_reqwest_error)?;
        let resp = check_cds_status(resp).await?;
        let bytes = resp.bytes().await.map_err(|e| {
            HubError::BadGateway(format!("failed to read CDS {label} payload: {e}"))
        })?;
        std::str::from_utf8(&bytes)
            .map_err(|e| HubError::BadGateway(format!("invalid UTF-8 in CDS {label} JSON: {e}")))?;
        Ok(bytes)
    }

    async fn post_raw_json<B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
        timeout: Duration,
        label: &str,
    ) -> HubResult<Bytes> {
        let active = self.require_active()?;
        let resp = active
            .client
            .post(active.url(path))
            .header(AUTHORIZATION, active.auth_header())
            .timeout(timeout)
            .json(body)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let resp = check_cds_status(resp).await?;
        let bytes = resp.bytes().await.map_err(|e| {
            HubError::BadGateway(format!("failed to read CDS {label} payload: {e}"))
        })?;
        std::str::from_utf8(&bytes)
            .map_err(|e| HubError::BadGateway(format!("invalid UTF-8 in CDS {label} JSON: {e}")))?;
        Ok(bytes)
    }

    async fn post_json<B: Serialize + ?Sized, T: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        timeout: Duration,
        label: &str,
    ) -> HubResult<T> {
        let active = self.require_active()?;
        let resp = active
            .client
            .post(active.url(path))
            .header(AUTHORIZATION, active.auth_header())
            .timeout(timeout)
            .json(body)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let resp = check_cds_status(resp).await?;
        resp.json::<T>()
            .await
            .map_err(|e| HubError::BadGateway(format!("invalid CDS {label} JSON: {e}")))
    }

    async fn post_empty<B: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &B,
        timeout: Duration,
    ) -> HubResult<()> {
        let active = self.require_active()?;
        let resp = active
            .client
            .post(active.url(path))
            .header(AUTHORIZATION, active.auth_header())
            .timeout(timeout)
            .json(body)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let _ = check_cds_status(resp).await?;
        Ok(())
    }

    async fn send_stream(
        &self,
        build: impl FnOnce(&ActiveCds) -> RequestBuilder,
        accept_status: impl Fn(StatusCode) -> bool,
    ) -> HubResult<reqwest::Response> {
        let active = self.require_active()?;
        let resp = build(&active)
            .header(AUTHORIZATION, active.auth_header())
            .send()
            .await
            .map_err(map_reqwest_error)?;
        if accept_status(resp.status()) {
            Ok(resp)
        } else {
            Err(map_cds_error_response(resp).await)
        }
    }

    // ---------- Hub Read / Search / Bulk Endpoints ----------

    pub async fn fetch_info(&self) -> HubResult<HubInfoResponse> {
        let active = self.require_active()?;
        fetch_info_once(&active).await
    }

    pub async fn fetch_bootstrap(&self) -> HubResult<Bytes> {
        self.get_raw_json("/v1/hub/bootstrap", &[], BOOTSTRAP_TIMEOUT, "bootstrap")
            .await
    }

    pub async fn fetch_changes(&self, after_seq: u64, hub_epoch: Option<&str>) -> HubResult<Bytes> {
        let mut query = vec![("after_seq".to_string(), after_seq.to_string())];
        if let Some(epoch) = hub_epoch.filter(|s| !s.is_empty()) {
            query.push(("hub_epoch".to_string(), epoch.to_string()));
        }
        self.get_raw_json("/v1/hub/changes", &query, UNARY_TIMEOUT, "changes")
            .await
    }

    pub async fn fetch_topic_messages(
        &self,
        owner_type: &str,
        owner_id: &str,
        topic_id: &str,
        query_pairs: &[(String, String)],
    ) -> HubResult<Bytes> {
        let path = format!(
            "/v1/hub/topics/{}/{}/{}/messages",
            encode_path_segment(owner_type),
            encode_path_segment(owner_id),
            encode_path_segment(topic_id),
        );
        self.get_raw_json(&path, query_pairs, UNARY_TIMEOUT, "topic messages")
            .await
    }

    pub async fn fetch_avatar(
        &self,
        owner_type: &str,
        owner_id: &str,
        if_none_match: Option<&str>,
    ) -> HubResult<reqwest::Response> {
        let path = format!(
            "/v1/hub/avatars/{}/{}",
            encode_path_segment(owner_type),
            encode_path_segment(owner_id),
        );
        self.send_stream(
            |active| {
                let mut req = active
                    .client
                    .get(active.url(&path))
                    .timeout(BOOTSTRAP_TIMEOUT);
                if let Some(etag) = if_none_match {
                    req = req.header(IF_NONE_MATCH, etag);
                }
                req
            },
            |status| status.is_success() || status == StatusCode::NOT_MODIFIED,
        )
        .await
    }

    pub async fn search_messages(&self, body: &HubSearchRequest) -> HubResult<Bytes> {
        self.post_raw_json("/v1/hub/search/messages", body, UNARY_TIMEOUT, "search")
            .await
    }

    pub async fn stream_bulk_messages(
        &self,
        body: &HubBulkMessagesRequest,
    ) -> HubResult<reqwest::Response> {
        // Intentionally NO overall request timeout on streaming bulk export.
        self.send_stream(
            |active| {
                active
                    .client
                    .post(active.url("/v1/hub/bulk/messages"))
                    .json(body)
            },
            |status| status.is_success(),
        )
        .await
    }

    // ---------- Attachment Proxy Endpoints ----------

    #[allow(clippy::too_many_arguments)]
    pub async fn upload_attachment(
        &self,
        query_pairs: &[(String, String)],
        x_attachment_name: Option<&str>,
        content_type: Option<&str>,
        content_length: Option<u64>,
        body: reqwest::Body,
        exceeded_limit: Arc<AtomicBool>,
        max_bytes: u64,
    ) -> HubResult<CdsAttachmentUploadResponse> {
        let active = self.require_active()?;
        // Intentionally NO overall request timeout on streaming binary upload (up to 64 MiB).
        let mut req = active
            .client
            .post(active.url("/v1/chat/attachments"))
            .header(AUTHORIZATION, active.auth_header())
            .body(body);
        if !query_pairs.is_empty() {
            req = req.query(query_pairs);
        }
        if let Some(name_hdr) = x_attachment_name {
            req = req.header("x-attachment-name", name_hdr);
        }
        if let Some(ct) = content_type {
            req = req.header(CONTENT_TYPE, ct);
        }
        if let Some(len) = content_length {
            req = req.header(CONTENT_LENGTH, len);
        }
        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(error) => {
                if exceeded_limit.load(Ordering::Acquire) {
                    return Err(HubError::PayloadTooLarge(format!(
                        "attachment exceeds maximum allowed size of {max_bytes} bytes"
                    )));
                }
                return Err(map_reqwest_error(error));
            }
        };
        if exceeded_limit.load(Ordering::Acquire) {
            return Err(HubError::PayloadTooLarge(format!(
                "attachment exceeds maximum allowed size of {max_bytes} bytes"
            )));
        }
        let resp = check_cds_status(resp).await?;
        resp.json::<CdsAttachmentUploadResponse>()
            .await
            .map_err(|e| HubError::BadGateway(format!("invalid CDS attachment upload JSON: {e}")))
    }

    pub async fn download_attachment(
        &self,
        id: &str,
        thumb: Option<u32>,
        if_none_match: Option<&str>,
        range: Option<&str>,
        if_range: Option<&str>,
    ) -> HubResult<reqwest::Response> {
        let path = format!("/v1/chat/attachments/{}", encode_path_segment(id));
        // Intentionally NO overall request timeout on streaming binary download.
        self.send_stream(
            |active| {
                let mut req = active.client.get(active.url(&path));
                if let Some(edge) = thumb {
                    req = req.query(&[("thumb", edge.to_string())]);
                }
                if let Some(etag) = if_none_match {
                    req = req.header(IF_NONE_MATCH, etag);
                }
                if let Some(range) = range {
                    req = req.header(RANGE, range);
                }
                if let Some(if_range) = if_range {
                    req = req.header(IF_RANGE, if_range);
                }
                req
            },
            |status| {
                status.is_success()
                    || status == StatusCode::NOT_MODIFIED
                    || status == StatusCode::RANGE_NOT_SATISFIABLE
            },
        )
        .await
    }

    // ---------- Chat Control & Topic Mutation Endpoints ----------

    pub async fn chat_submit(&self, body: &Value) -> HubResult<CdsChatSubmitResponse> {
        self.post_json("/v1/chat/submit", body, WRITE_TIMEOUT, "chat submit")
            .await
    }

    pub async fn chat_stop(&self, body: &Value) -> HubResult<CdsChatStopResponse> {
        self.post_json("/v1/chat/stop", body, WRITE_TIMEOUT, "chat stop")
            .await
    }

    pub async fn chat_withdraw(&self, body: &Value) -> HubResult<()> {
        self.post_empty("/v1/chat/withdraw", body, WRITE_TIMEOUT)
            .await
    }

    pub async fn chat_resume(&self, body: &Value) -> HubResult<()> {
        self.post_empty("/v1/chat/resume", body, WRITE_TIMEOUT)
            .await
    }

    pub async fn mutate_topic_message(
        &self,
        owner_type: &str,
        owner_id: &str,
        topic_id: &str,
        body: &HubTopicMutateRequest,
    ) -> HubResult<HubTopicMutateResponse> {
        let path = format!(
            "/v1/hub/topics/{}/{}/{}/mutate",
            encode_path_segment(owner_type),
            encode_path_segment(owner_id),
            encode_path_segment(topic_id),
        );
        self.post_json(&path, body, WRITE_TIMEOUT, "topic mutate")
            .await
    }

    pub async fn topic_turns_append<B: Serialize + ?Sized>(
        &self,
        owner_type: &str,
        owner_id: &str,
        topic_id: &str,
        payload: &B,
    ) -> HubResult<HubTurnAppendResponse> {
        let path = format!(
            "/v1/hub/topics/{}/{}/{}/turns/append",
            encode_path_segment(owner_type),
            encode_path_segment(owner_id),
            encode_path_segment(topic_id),
        );
        self.post_json(&path, payload, WRITE_TIMEOUT, "turn append")
            .await
    }

    /// Synchronously reconciles a single owner (or the full catalog + avatars when `None`)
    /// in CDS SQLite after a `host_pipe` mutation completes, guaranteeing Read-Your-Own-Writes.
    pub async fn reconcile_owner(
        &self,
        owner_type: Option<HubOwnerType>,
        owner_id: Option<&str>,
    ) -> HubResult<()> {
        let req = HubReconcileOwnerRequest {
            owner_type,
            owner_id: owner_id.map(str::to_string),
        };
        let _resp: HubReconcileOwnerResponse = self
            .post_json(
                "/v1/hub/reconcile-owner",
                &req,
                WRITE_TIMEOUT,
                "reconcile owner",
            )
            .await?;
        Ok(())
    }

    // ---------- Archived Topics Endpoints ----------

    pub async fn fetch_archived_topics(
        &self,
        query_pairs: &[(String, String)],
    ) -> HubResult<Bytes> {
        self.get_raw_json(
            "/v1/hub/archived-topics",
            query_pairs,
            UNARY_TIMEOUT,
            "archived topics",
        )
        .await
    }
}

fn build_loopback_client() -> Result<Client, reqwest::Error> {
    Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(3))
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .build()
}

pub(super) async fn fetch_info_once(active: &ActiveCds) -> HubResult<HubInfoResponse> {
    let resp = active
        .client
        .get(active.url("/v1/hub/info"))
        .header(AUTHORIZATION, active.auth_header())
        .timeout(INFO_TIMEOUT)
        .send()
        .await
        .map_err(map_reqwest_error)?;
    let resp = check_cds_status(resp).await?;
    resp.json::<HubInfoResponse>()
        .await
        .map_err(|e| HubError::BadGateway(format!("invalid CDS info JSON: {e}")))
}

fn map_reqwest_error(error: reqwest::Error) -> HubError {
    if error.is_timeout() {
        HubError::GatewayTimeout(format!("CDS loopback request timed out: {error}"))
    } else if error.is_connect() {
        HubError::CdsUnavailable(format!("unable to connect to VCP-CDS: {error}"))
    } else {
        HubError::BadGateway(format!("CDS loopback request failed: {error}"))
    }
}

async fn check_cds_status(resp: reqwest::Response) -> HubResult<reqwest::Response> {
    if resp.status().is_success() {
        Ok(resp)
    } else {
        Err(map_cds_error_response(resp).await)
    }
}

async fn map_cds_error_response(resp: reqwest::Response) -> HubError {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let parsed_json = serde_json::from_str::<Value>(&body).ok();
    let err_obj = parsed_json.as_ref().and_then(|v| v.get("error"));

    let code = err_obj
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let retryable = err_obj
        .and_then(|e| e.get("retryable"))
        .and_then(Value::as_bool);
    let missing_hashes = err_obj
        .and_then(|e| e.get("missingHashes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<String>>()
        });
    let extracted_message = err_obj
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if body.trim().is_empty() {
                format!("CDS responded with HTTP {}", status.as_u16())
            } else {
                body.chars().take(240).collect()
            }
        });

    HubError::from_upstream(
        status,
        code.as_deref(),
        extracted_message,
        retryable,
        missing_hashes,
    )
}
