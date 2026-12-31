use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
    sync::Arc,
};

use anyhow::{bail, Context, Result};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subtle::ConstantTimeEq;
pub use vcp_hub_contract::rules::HUB_PROTOCOL_VERSION;
use vcp_hub_contract::rules::{
    is_sha256_hex_lower, is_valid_avatar_owner_type, is_valid_hub_segment, is_valid_owner_type,
    normalize_sha256_hex,
};

pub const HUB_CAPABILITIES: &[&str] = &[
    "hub.readonly.v1",
    "hub.search.v1",
    "hub.bulk.v1",
    "hub.attachments.v1",
    "hub.chat.v1",
    "hub.outbox.v1",
    "hub.group.v1",
    "hub.entities.v1",
    "hub.archive.v1",
    "hub.replay.v1",
    "hub.live.stream.v1",
    "hub.auth.v1",
    "hub.profile.v1",
];

#[derive(Debug, Parser)]
#[command(name = "vcp_mobile_hub", about = "VCP Mobile Stateless Gateway Hub")]
pub struct Cli {
    /// Interface IP or hostname to bind (default 0.0.0.0)
    #[arg(long, env = "VCP_MOBILE_HUB_HOST", default_value = "0.0.0.0")]
    pub host: String,

    /// Port to listen on (0 assigns an ephemeral port)
    #[arg(long, env = "VCP_MOBILE_HUB_PORT", default_value_t = 5976)]
    pub port: u16,

    /// Shared Bearer token required on all protected endpoints
    #[arg(long, env = "VCP_MOBILE_HUB_TOKEN")]
    pub token: String,

    /// Zstd compression level for bulk streaming (clamped to 1..=3)
    #[arg(long, env = "VCP_MOBILE_HUB_ZSTD_LEVEL", default_value_t = 2)]
    pub bulk_zstd_level: i32,

    /// Directory where mobile cloud profile snapshots and CAS blobs are stored
    #[arg(long, env = "VCP_MOBILE_HUB_PROFILE_DIR")]
    pub profile_dir: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct HubConfig {
    pub bind_ip: IpAddr,
    pub port: u16,
    pub auth_token: Arc<str>,
    pub bulk_zstd_level: i32,
    pub profile_dir: Option<PathBuf>,
}

impl HubConfig {
    pub fn from_cli(cli: Cli) -> Result<Self> {
        let token = cli.token.trim();
        if token.is_empty() {
            bail!("--token (or VCP_MOBILE_HUB_TOKEN) must be a non-empty string");
        }
        let host = cli.host.trim();
        let bind_ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        } else {
            host.parse()
                .with_context(|| format!("invalid bind host '{host}'"))?
        };
        Ok(Self {
            bind_ip,
            port: cli.port,
            auth_token: Arc::from(token.to_string()),
            bulk_zstd_level: cli.bulk_zstd_level.clamp(1, 3),
            profile_dir: cli.profile_dir,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CdsEndpointConfig {
    pub host: String,
    pub port: u16,
    pub auth_token: Arc<str>,
    pub view_token: Arc<str>,
    pub instance_id: String,
}

impl CdsEndpointConfig {
    pub fn base_url(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }
}

#[derive(Debug, Clone)]
pub struct HostResultFrame {
    pub id: u64,
    pub ok: bool,
    pub data: Option<Value>,
    pub status: Option<u16>,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug)]
pub enum ControlAction {
    CdsUpdate(Option<CdsEndpointConfig>),
    HostResult(HostResultFrame),
    Shutdown,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlFrame {
    CdsState {
        ready: bool,
        #[serde(default)]
        host: Option<String>,
        #[serde(default)]
        port: Option<u16>,
        #[serde(default, rename = "authToken")]
        auth_token: Option<String>,
        #[serde(default, rename = "viewToken")]
        view_token: Option<String>,
        #[serde(default, rename = "instanceId")]
        instance_id: Option<String>,
    },
    HostResult {
        id: u64,
        ok: bool,
        #[serde(default)]
        data: Option<Value>,
        #[serde(default)]
        status: Option<u16>,
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        message: Option<String>,
    },
    Shutdown,
}

impl ControlFrame {
    pub fn into_action(self) -> Result<ControlAction> {
        match self {
            Self::Shutdown => Ok(ControlAction::Shutdown),
            Self::HostResult {
                id,
                ok,
                data,
                status,
                code,
                message,
            } => Ok(ControlAction::HostResult(HostResultFrame {
                id,
                ok,
                data,
                status,
                code,
                message,
            })),
            Self::CdsState { ready: false, .. } => Ok(ControlAction::CdsUpdate(None)),
            Self::CdsState {
                ready: true,
                host,
                port,
                auth_token,
                view_token,
                instance_id,
            } => {
                let port = port
                    .filter(|&p| p > 0)
                    .context("cds_state ready=true requires positive port")?;
                let auth_token = auth_token
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .context("cds_state ready=true requires authToken")?;
                let view_token = view_token
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .context("cds_state ready=true requires viewToken")?;
                let instance_id = instance_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .context("cds_state ready=true requires instanceId")?;
                let host = host
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "127.0.0.1".to_string());
                let parsed_ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    host.parse()
                        .with_context(|| format!("invalid cds_state host '{host}'"))?
                };
                if !parsed_ip.is_loopback() {
                    bail!("refusing non-loopback CDS host '{host}'");
                }
                Ok(ControlAction::CdsUpdate(Some(CdsEndpointConfig {
                    host: parsed_ip.to_string(),
                    port,
                    auth_token: Arc::from(auth_token),
                    view_token: Arc::from(view_token),
                    instance_id,
                })))
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct AuthState {
    pub expected_header: Arc<str>,
}

impl AuthState {
    pub fn new(token: &str) -> Self {
        Self {
            expected_header: Arc::from(format!("Bearer {token}")),
        }
    }

    pub fn verify_header(&self, supplied: Option<&str>) -> bool {
        let Some(supplied) = supplied else {
            return false;
        };
        let expected = self.expected_header.as_bytes();
        let supplied = supplied.as_bytes();
        supplied.len() == expected.len() && bool::from(supplied.ct_eq(expected))
    }
}

pub async fn bearer_auth(
    State(auth): State<AuthState>,
    request: Request<Body>,
    next: Next,
) -> Result<Response, HubError> {
    if has_query_token(request.uri().query()) {
        return Err(HubError::Unauthorized(
            "query string token authentication is forbidden; use Authorization: Bearer header"
                .to_string(),
        ));
    }
    let supplied = request
        .headers()
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    if !auth.verify_header(supplied) {
        return Err(HubError::Unauthorized(
            "invalid or missing Bearer token".to_string(),
        ));
    }
    Ok(next.run(request).await)
}

pub fn has_query_token(query: Option<&str>) -> bool {
    let Some(query) = query else {
        return false;
    };
    query.split('&').any(|pair| {
        let key = pair.split('=').next().unwrap_or("");
        key.eq_ignore_ascii_case("token")
    })
}

#[derive(Debug, Clone)]
pub enum HubError {
    BadRequest(String),
    Unauthorized(String),
    NotFound(String),
    Conflict(String),
    PayloadTooLarge(String),
    UnsupportedMediaType(String),
    UnprocessableEntity(String),
    AttachmentMissing {
        message: String,
        missing_hashes: Vec<String>,
    },
    Structured {
        status: StatusCode,
        code: String,
        message: String,
        retryable: bool,
    },
    ServiceBusy(String),
    CdsUnavailable(String),
    BadGateway(String),
    GatewayTimeout(String),
    Internal(String),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorEnvelope {
    error: ErrorBody,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    code: String,
    message: String,
    retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    missing_hashes: Option<Vec<String>>,
}

impl HubError {
    /// Returns `true` for non-transient 4xx client/validation errors (excludes 429 rate-limit/busy).
    pub fn is_client_error(&self) -> bool {
        match self {
            Self::BadRequest(_)
            | Self::Unauthorized(_)
            | Self::NotFound(_)
            | Self::Conflict(_)
            | Self::PayloadTooLarge(_)
            | Self::UnsupportedMediaType(_)
            | Self::UnprocessableEntity(_)
            | Self::AttachmentMissing { .. } => true,
            Self::Structured { status, .. } => {
                status.is_client_error() && *status != StatusCode::TOO_MANY_REQUESTS
            }
            Self::ServiceBusy(_)
            | Self::CdsUnavailable(_)
            | Self::BadGateway(_)
            | Self::GatewayTimeout(_)
            | Self::Internal(_) => false,
        }
    }

    pub fn from_upstream(
        status: StatusCode,
        raw_code: Option<&str>,
        message: String,
        retryable_override: Option<bool>,
        missing_hashes: Option<Vec<String>>,
    ) -> Self {
        let normalized_code = raw_code
            .map(|c| c.trim().to_ascii_lowercase())
            .filter(|c| !c.is_empty());

        if matches!(normalized_code.as_deref(), Some("attachment_missing"))
            || (status == StatusCode::UNPROCESSABLE_ENTITY && missing_hashes.is_some())
        {
            return Self::AttachmentMissing {
                message,
                missing_hashes: missing_hashes.unwrap_or_default(),
            };
        }

        let default_retryable = matches!(
            status,
            StatusCode::TOO_MANY_REQUESTS
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::BAD_GATEWAY
                | StatusCode::GATEWAY_TIMEOUT
                | StatusCode::REQUEST_TIMEOUT
                | StatusCode::INTERNAL_SERVER_ERROR
        );

        // Preserve structured domain subcodes (from CDS or Node host_result) verbatim.
        if let Some(code) = normalized_code {
            let is_generic = matches!(
                code.as_str(),
                "invalid_request"
                    | "bad_request"
                    | "unauthorized"
                    | "not_found"
                    | "conflict"
                    | "payload_too_large"
                    | "unsupported_media_type"
                    | "unprocessable_entity"
                    | "service_busy"
                    | "cds_unavailable"
                    | "bad_gateway"
                    | "gateway_timeout"
                    | "internal_error"
                    | "type_mismatch"
                    | "not_an_image"
                    | "image_too_large"
            );
            if !is_generic {
                let effective_status = if status.is_client_error() || status.is_server_error() {
                    status
                } else {
                    StatusCode::BAD_GATEWAY
                };
                return Self::Structured {
                    status: effective_status,
                    code,
                    message,
                    retryable: retryable_override.unwrap_or(default_retryable),
                };
            }
        }

        match status {
            StatusCode::BAD_REQUEST => Self::BadRequest(message),
            StatusCode::UNAUTHORIZED => Self::Unauthorized(message),
            StatusCode::NOT_FOUND => Self::NotFound(message),
            StatusCode::CONFLICT => Self::Conflict(message),
            StatusCode::PAYLOAD_TOO_LARGE => Self::PayloadTooLarge(message),
            StatusCode::UNSUPPORTED_MEDIA_TYPE => Self::UnsupportedMediaType(message),
            StatusCode::UNPROCESSABLE_ENTITY => Self::UnprocessableEntity(message),
            StatusCode::TOO_MANY_REQUESTS => Self::ServiceBusy(message),
            StatusCode::SERVICE_UNAVAILABLE => Self::CdsUnavailable(message),
            StatusCode::GATEWAY_TIMEOUT | StatusCode::REQUEST_TIMEOUT => {
                Self::GatewayTimeout(message)
            }
            StatusCode::INTERNAL_SERVER_ERROR => Self::Internal(message),
            _ => Self::BadGateway(message),
        }
    }

    fn into_response_parts(self) -> (StatusCode, ErrorBody) {
        match self {
            Self::BadRequest(message) => (
                StatusCode::BAD_REQUEST,
                ErrorBody {
                    code: "bad_request".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::Unauthorized(message) => (
                StatusCode::UNAUTHORIZED,
                ErrorBody {
                    code: "unauthorized".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::NotFound(message) => (
                StatusCode::NOT_FOUND,
                ErrorBody {
                    code: "not_found".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::Conflict(message) => (
                StatusCode::CONFLICT,
                ErrorBody {
                    code: "conflict".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::PayloadTooLarge(message) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                ErrorBody {
                    code: "payload_too_large".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::UnsupportedMediaType(message) => (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                ErrorBody {
                    code: "unsupported_media_type".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::UnprocessableEntity(message) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                ErrorBody {
                    code: "unprocessable_entity".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: None,
                },
            ),
            Self::AttachmentMissing {
                message,
                missing_hashes,
            } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                ErrorBody {
                    code: "attachment_missing".to_string(),
                    message,
                    retryable: false,
                    missing_hashes: Some(missing_hashes),
                },
            ),
            Self::Structured {
                status,
                code,
                message,
                retryable,
            } => (
                status,
                ErrorBody {
                    code,
                    message,
                    retryable,
                    missing_hashes: None,
                },
            ),
            Self::ServiceBusy(message) => (
                StatusCode::TOO_MANY_REQUESTS,
                ErrorBody {
                    code: "service_busy".to_string(),
                    message,
                    retryable: true,
                    missing_hashes: None,
                },
            ),
            Self::CdsUnavailable(message) => (
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorBody {
                    code: "cds_unavailable".to_string(),
                    message,
                    retryable: true,
                    missing_hashes: None,
                },
            ),
            Self::BadGateway(message) => (
                StatusCode::BAD_GATEWAY,
                ErrorBody {
                    code: "bad_gateway".to_string(),
                    message,
                    retryable: true,
                    missing_hashes: None,
                },
            ),
            Self::GatewayTimeout(message) => (
                StatusCode::GATEWAY_TIMEOUT,
                ErrorBody {
                    code: "gateway_timeout".to_string(),
                    message,
                    retryable: true,
                    missing_hashes: None,
                },
            ),
            Self::Internal(message) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorBody {
                    code: "internal_error".to_string(),
                    message,
                    retryable: true,
                    missing_hashes: None,
                },
            ),
        }
    }
}

impl IntoResponse for HubError {
    fn into_response(self) -> Response {
        let (status, error) = self.into_response_parts();
        (status, Json(ErrorEnvelope { error })).into_response()
    }
}

pub type HubResult<T> = std::result::Result<T, HubError>;

pub fn validate_owner_type(value: &str) -> HubResult<&str> {
    if is_valid_owner_type(value) {
        Ok(value)
    } else {
        Err(HubError::BadRequest(format!(
            "unsupported ownerType '{value}'; expected 'agent' or 'group'"
        )))
    }
}

pub fn validate_avatar_owner_type(value: &str) -> HubResult<&str> {
    if is_valid_avatar_owner_type(value) {
        Ok(value)
    } else {
        Err(HubError::BadRequest(format!(
            "unsupported avatar ownerType '{value}'; expected 'agent', 'group', or 'user'"
        )))
    }
}

pub fn validate_segment<'a>(label: &str, value: &'a str) -> HubResult<&'a str> {
    if !is_valid_hub_segment(value) {
        return Err(HubError::BadRequest(format!("invalid {label}")));
    }
    Ok(value)
}

/// Validates a ChatCore attachment path identifier: `<64-lowercase-hex>[.<1..=32 safe ext chars>]`.
pub fn validate_attachment_id(value: &str) -> HubResult<&str> {
    let (hash, tail) = value.split_at(value.find('.').unwrap_or(value.len()));
    if !is_sha256_hex_lower(hash) {
        return Err(HubError::BadRequest(
            "attachment id must be a 64-char lowercase hex SHA-256 hash (with optional extension)"
                .to_string(),
        ));
    }
    if !tail.is_empty() {
        let ext = &tail[1..];
        let ext_len = ext.chars().count();
        if ext_len == 0
            || ext_len > 32
            || !ext
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        {
            return Err(HubError::BadRequest(
                "attachment id contains an invalid file extension".to_string(),
            ));
        }
    }
    Ok(value)
}

/// Validates a 64-char SHA-256 hex hash and returns its canonical lowercase form.
pub fn validate_sha256_hex(value: &str) -> HubResult<String> {
    normalize_sha256_hex(value).ok_or_else(|| {
        HubError::BadRequest("attachment hash must be a 64-char hex SHA-256 string".to_string())
    })
}

/// Percent-encodes a validated path segment for safe loopback URL interpolation.
pub fn encode_path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_and_query_token_guards() {
        let auth = AuthState::new("super-secret-token");
        assert!(auth.verify_header(Some("Bearer super-secret-token")));
        assert!(!auth.verify_header(Some("Bearer super-secret-tokeN")));
        assert!(!auth.verify_header(None));
        assert!(has_query_token(Some("limit=30&TOKEN=abc")));
        assert!(!has_query_token(Some("limit=30&after_seq=5")));
    }

    #[test]
    fn segment_and_attachment_id_validation_blocks_traversal() {
        assert!(validate_segment("ownerId", "agent_1").is_ok());
        assert!(validate_segment("ownerId", "..").is_err());
        assert!(validate_segment("ownerId", "a/b").is_err());

        let hash = "a".repeat(64);
        assert!(validate_attachment_id(&hash).is_ok());
        assert!(validate_attachment_id(&format!("{hash}.png")).is_ok());
        assert!(validate_attachment_id(&"A".repeat(64)).is_err());
        assert!(validate_attachment_id(&format!("{hash}/../x")).is_err());
        assert!(validate_attachment_id(&format!("{hash}.tar.gz")).is_err());
    }
}
