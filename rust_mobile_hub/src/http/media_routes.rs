use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
};

use axum::{
    body::{Body, Bytes},
    extract::{Path, Query, Request, State},
    http::{
        header::{
            ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG,
            IF_NONE_MATCH, IF_RANGE, RANGE,
        },
        HeaderMap, HeaderName, HeaderValue, Response, StatusCode,
    },
    Json,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::config::{
    validate_attachment_id, validate_avatar_owner_type, validate_segment, HubError, HubResult,
};

use super::{idempotency::idempotent_write_hashed, AppState};

pub(super) const MAX_ATTACHMENT_UPLOAD_BYTES: u64 = 64 * 1024 * 1024;
const MAX_AVATAR_UPLOAD_BYTES: u64 = 20 * 1024 * 1024;
pub(super) const ATTACHMENT_NAME_HEADER: &str = "x-attachment-name";

static AVATAR_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
struct AttachmentUploadQuery {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    r#type: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct AttachmentDownloadQuery {
    #[serde(default)]
    thumb: Option<String>,
}

/// Normalized Hub attachment receipt returned by `POST /hub/attachments`.
/// Deliberately omits desktop host filesystem `file://` paths.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HubUploadedAttachment {
    hash: String,
    internal_file_name: String,
    name: String,
    #[serde(rename = "type")]
    mime_type: String,
    size: u64,
    created_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HubAttachmentUploadResponse {
    ok: bool,
    existing: bool,
    text_extraction: String,
    attachment: HubUploadedAttachment,
}

fn bounded_upload_stream<S, E>(
    stream: S,
    max_bytes: u64,
    exceeded: Arc<AtomicBool>,
) -> impl futures::Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static
where
    S: futures::Stream<Item = Result<Bytes, E>> + Send + Unpin + 'static,
    E: std::fmt::Display + Send + 'static,
{
    futures::stream::unfold(
        (stream, 0_u64, max_bytes, exceeded, false),
        |(mut stream, mut seen, max_bytes, exceeded, terminated)| async move {
            if terminated {
                return None;
            }
            let item = stream.next().await?;
            match item {
                Ok(chunk) => {
                    seen = seen.saturating_add(chunk.len() as u64);
                    if seen > max_bytes {
                        exceeded.store(true, Ordering::Release);
                        return Some((
                            Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                format!("attachment exceeds maximum size of {max_bytes} bytes"),
                            )),
                            (stream, seen, max_bytes, exceeded, true),
                        ));
                    }
                    Some((Ok(chunk), (stream, seen, max_bytes, exceeded, false)))
                }
                Err(error) => Some((
                    Err(std::io::Error::other(format!(
                        "upload stream interrupted: {error}"
                    ))),
                    (stream, seen, max_bytes, exceeded, true),
                )),
            }
        },
    )
}

pub(super) async fn hub_upload_attachment(
    State(state): State<AppState>,
    request: Request,
) -> HubResult<Json<HubAttachmentUploadResponse>> {
    let Query(query) =
        Query::<AttachmentUploadQuery>::try_from_uri(request.uri()).map_err(|_| {
            HubError::BadRequest("invalid attachment upload query parameters".to_string())
        })?;

    let header_str = |headers: &HeaderMap, key: &str| -> HubResult<Option<String>> {
        match headers.get(key) {
            Some(value) => value
                .to_str()
                .map(|s| Some(s.to_string()))
                .map_err(|_| HubError::BadRequest(format!("header '{key}' must be valid ASCII"))),
            None => Ok(None),
        }
    };

    let headers = request.headers();
    let x_attachment_name = header_str(headers, ATTACHMENT_NAME_HEADER)?;
    let content_type = header_str(headers, CONTENT_TYPE.as_str())?;
    let content_length = match header_str(headers, CONTENT_LENGTH.as_str())? {
        Some(raw) => {
            let parsed = raw
                .trim()
                .parse::<u64>()
                .map_err(|_| HubError::BadRequest("invalid Content-Length header".to_string()))?;
            if parsed == 0 {
                return Err(HubError::BadRequest(
                    "attachment body cannot be empty".to_string(),
                ));
            }
            if parsed > MAX_ATTACHMENT_UPLOAD_BYTES {
                return Err(HubError::PayloadTooLarge(format!(
                    "attachment exceeds maximum allowed size of {MAX_ATTACHMENT_UPLOAD_BYTES} bytes"
                )));
            }
            Some(parsed)
        }
        None => None,
    };

    let has_name_query = query.name.as_deref().is_some_and(|s| !s.is_empty());
    let has_name_header = x_attachment_name.as_deref().is_some_and(|s| !s.is_empty());
    if !has_name_query && !has_name_header {
        return Err(HubError::BadRequest(format!(
            "missing attachment filename: provide query parameter 'name' or header '{ATTACHMENT_NAME_HEADER}'"
        )));
    }

    let mut query_pairs: Vec<(String, String)> = Vec::with_capacity(2);
    if let Some(name) = query.name.filter(|s| !s.is_empty()) {
        query_pairs.push(("name".to_string(), name));
    }
    if let Some(kind) = query.r#type.filter(|s| !s.is_empty()) {
        query_pairs.push(("type".to_string(), kind));
    }

    let exceeded = Arc::new(AtomicBool::new(false));
    let stream = bounded_upload_stream(
        request.into_body().into_data_stream(),
        MAX_ATTACHMENT_UPLOAD_BYTES,
        exceeded.clone(),
    );
    let body = reqwest::Body::wrap_stream(stream);

    let uploaded = state
        .cds
        .upload_attachment(
            &query_pairs,
            x_attachment_name.as_deref(),
            content_type.as_deref(),
            content_length,
            body,
            exceeded,
            MAX_ATTACHMENT_UPLOAD_BYTES,
        )
        .await?;

    Ok(Json(HubAttachmentUploadResponse {
        ok: uploaded.ok,
        existing: uploaded.existing,
        text_extraction: uploaded.text_extraction,
        attachment: HubUploadedAttachment {
            hash: uploaded.attachment.file_manager_data.hash,
            internal_file_name: uploaded.attachment.file_manager_data.internal_file_name,
            name: uploaded.attachment.name,
            mime_type: uploaded.attachment.mime_type,
            size: uploaded.attachment.size,
            created_at: uploaded.attachment.file_manager_data.created_at,
        },
    }))
}

pub(super) async fn hub_download_attachment(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<AttachmentDownloadQuery>,
    headers: HeaderMap,
) -> HubResult<Response<Body>> {
    validate_attachment_id(&id)?;

    let thumb = match query.thumb.as_deref() {
        Some(raw) => {
            let parsed = raw
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|&edge| edge > 0)
                .ok_or_else(|| {
                    HubError::BadRequest(
                        "query parameter 'thumb' must be a positive integer".to_string(),
                    )
                })?;
            Some(parsed)
        }
        None => None,
    };

    let if_none_match = headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok());
    let range = headers.get(RANGE).and_then(|value| value.to_str().ok());
    let if_range = headers.get(IF_RANGE).and_then(|value| value.to_str().ok());

    let upstream = state
        .cds
        .download_attachment(&id, thumb, if_none_match, range, if_range)
        .await?;

    let status = upstream.status();
    let etag = upstream.headers().get(ETAG).cloned();
    let accept_ranges = upstream.headers().get(ACCEPT_RANGES).cloned();
    let content_range = upstream.headers().get(CONTENT_RANGE).cloned();
    let content_length = upstream.headers().get(CONTENT_LENGTH).cloned();
    let content_type = upstream.headers().get(CONTENT_TYPE).cloned();
    let cache_control = upstream.headers().get(CACHE_CONTROL).cloned();

    let mut builder = Response::builder()
        .status(status)
        .header(
            CACHE_CONTROL,
            cache_control.unwrap_or_else(|| {
                HeaderValue::from_static("private, max-age=31536000, immutable")
            }),
        )
        .header(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );

    if let Some(etag) = etag {
        builder = builder.header(ETAG, etag);
    }
    if let Some(accept_ranges) = accept_ranges {
        builder = builder.header(ACCEPT_RANGES, accept_ranges);
    } else if status != StatusCode::RANGE_NOT_SATISFIABLE {
        builder = builder.header(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    if let Some(content_range) = content_range {
        builder = builder.header(CONTENT_RANGE, content_range);
    }

    if status == StatusCode::NOT_MODIFIED || status == StatusCode::RANGE_NOT_SATISFIABLE {
        return builder
            .body(Body::empty())
            .map_err(|e| HubError::Internal(e.to_string()));
    }

    if let Some(content_length) = content_length {
        builder = builder.header(CONTENT_LENGTH, content_length);
    }
    if let Some(content_type) = content_type {
        builder = builder.header(CONTENT_TYPE, content_type);
    } else {
        builder = builder.header(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }

    let body = Body::from_stream(upstream.bytes_stream());
    builder
        .body(body)
        .map_err(|e| HubError::Internal(e.to_string()))
}

pub(super) async fn hub_avatar(
    State(state): State<AppState>,
    Path((owner_type, owner_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> HubResult<Response<Body>> {
    validate_avatar_owner_type(&owner_type)?;
    validate_segment("ownerId", &owner_id)?;

    let if_none_match = headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok());
    let upstream = state
        .cds
        .fetch_avatar(&owner_type, &owner_id, if_none_match)
        .await?;

    let status = upstream.status();
    let etag = upstream.headers().get(ETAG).cloned();
    let content_type = upstream.headers().get(CONTENT_TYPE).cloned();

    let mut builder = Response::builder()
        .status(status)
        .header(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"))
        .header(
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );
    if let Some(etag) = etag {
        builder = builder.header(ETAG, etag);
    }

    if status == StatusCode::NOT_MODIFIED {
        return builder
            .body(Body::empty())
            .map_err(|e| HubError::Internal(e.to_string()));
    }

    if let Some(content_type) = content_type {
        builder = builder.header(CONTENT_TYPE, content_type);
    } else {
        builder = builder.header(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }

    let body = Body::from_stream(upstream.bytes_stream());
    builder
        .body(body)
        .map_err(|e| HubError::Internal(e.to_string()))
}

struct TempFileGuard {
    path: PathBuf,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn parse_avatar_image_type(content_type: Option<&str>) -> HubResult<(&'static str, &'static str)> {
    let raw = content_type
        .and_then(|ct| ct.split(';').next())
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    match raw.as_str() {
        "image/png" => Ok(("image/png", "png")),
        "image/jpeg" | "image/jpg" => Ok(("image/jpeg", "jpg")),
        "image/gif" => Ok(("image/gif", "gif")),
        "image/webp" => Ok(("image/webp", "webp")),
        _ => Err(HubError::UnsupportedMediaType(format!(
            "unsupported avatar Content-Type '{raw}'; expected image/png, image/jpeg, image/gif, or image/webp"
        ))),
    }
}

fn validate_avatar_magic(mime: &str, head: &[u8]) -> bool {
    match mime {
        "image/png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => head.len() >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF,
        "image/gif" => head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"),
        "image/webp" => head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP",
        _ => false,
    }
}

pub(super) async fn hub_upload_avatar(
    State(state): State<AppState>,
    Path((owner_type, owner_id)): Path<(String, String)>,
    request: Request,
) -> HubResult<Json<Value>> {
    validate_avatar_owner_type(&owner_type)?;
    validate_segment("ownerId", &owner_id)?;

    let headers = request.headers().clone();
    let content_type = headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok());
    let (canonical_mime, ext) = parse_avatar_image_type(content_type)?;

    if let Some(raw_len) = headers.get(CONTENT_LENGTH) {
        let len_str = raw_len
            .to_str()
            .map_err(|_| HubError::BadRequest("invalid Content-Length header".to_string()))?;
        let parsed = len_str
            .trim()
            .parse::<u64>()
            .map_err(|_| HubError::BadRequest("invalid Content-Length header".to_string()))?;
        if parsed == 0 {
            return Err(HubError::BadRequest(
                "avatar body cannot be empty".to_string(),
            ));
        }
        if parsed > MAX_AVATAR_UPLOAD_BYTES {
            return Err(HubError::PayloadTooLarge(format!(
                "avatar exceeds maximum allowed size of {MAX_AVATAR_UPLOAD_BYTES} bytes"
            )));
        }
    }

    let route_key = format!("PUT:/hub/avatars/{owner_type}/{owner_id}");
    let seq = AVATAR_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp_path = std::env::temp_dir().join(format!(
        "vcp_hub_avatar_{}_{}.{ext}",
        std::process::id(),
        seq
    ));
    let _temp_guard = TempFileGuard {
        path: temp_path.clone(),
    };

    let mut file = tokio::fs::File::create(&temp_path)
        .await
        .map_err(|e| HubError::Internal(format!("failed to create avatar temp file: {e}")))?;

    let mut stream = request.into_body().into_data_stream();
    let mut total: u64 = 0;
    let mut magic_buf: Vec<u8> = Vec::with_capacity(16);
    let mut hasher = Sha256::new();
    hasher.update(canonical_mime.as_bytes());
    hasher.update(b"\0");

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res
            .map_err(|e| HubError::BadRequest(format!("avatar upload stream interrupted: {e}")))?;
        if chunk.is_empty() {
            continue;
        }
        total = total.saturating_add(chunk.len() as u64);
        if total > MAX_AVATAR_UPLOAD_BYTES {
            return Err(HubError::PayloadTooLarge(format!(
                "avatar exceeds maximum allowed size of {MAX_AVATAR_UPLOAD_BYTES} bytes"
            )));
        }
        if magic_buf.len() < 16 {
            let take = (16 - magic_buf.len()).min(chunk.len());
            magic_buf.extend_from_slice(&chunk[..take]);
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|e| HubError::Internal(format!("failed to write avatar temp file: {e}")))?;
    }

    if total == 0 {
        return Err(HubError::BadRequest(
            "avatar body cannot be empty".to_string(),
        ));
    }
    if !validate_avatar_magic(canonical_mime, &magic_buf) {
        return Err(HubError::UnsupportedMediaType(format!(
            "avatar payload bytes do not match declared {canonical_mime}"
        )));
    }

    file.flush()
        .await
        .map_err(|e| HubError::Internal(format!("failed to flush avatar temp file: {e}")))?;
    drop(file);

    let payload_hash: [u8; 32] = hasher.finalize().into();
    let file_path_str = temp_path.to_string_lossy().into_owned();
    let pipe = state.host_pipe.clone();
    let cds = state.cds.clone();
    idempotent_write_hashed(
        &state.op_id_cache,
        &headers,
        &route_key,
        &payload_hash,
        move || async move {
            let res = pipe
                .call(
                    "avatar.upload",
                    json!({
                        "ownerType": owner_type,
                        "ownerId": owner_id,
                        "mimeType": canonical_mime,
                        "filePath": file_path_str,
                    }),
                )
                .await?;
            // Full reconcile (None, None) triggers CDS `reconcile_avatars` across agent/group/user
            // before HTTP 200 returns, guaranteeing Read-Your-Own-Writes on `/hub/avatars/*` & `/hub/changes`.
            cds.reconcile_owner(None, None).await?;
            Ok(res)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounded_upload_stream_sets_exceeded_flag_on_overflow() {
        let exceeded = Arc::new(AtomicBool::new(false));
        let chunks: Vec<Result<Bytes, std::io::Error>> = vec![
            Ok(Bytes::from_static(b"1234")),
            Ok(Bytes::from_static(b"5678")),
            Ok(Bytes::from_static(b"9")),
        ];
        let mut stream = Box::pin(bounded_upload_stream(
            futures::stream::iter(chunks),
            8,
            exceeded.clone(),
        ));
        assert_eq!(
            stream.next().await.unwrap().unwrap(),
            Bytes::from_static(b"1234")
        );
        assert_eq!(
            stream.next().await.unwrap().unwrap(),
            Bytes::from_static(b"5678")
        );
        assert!(!exceeded.load(Ordering::Acquire));
        assert!(stream.next().await.unwrap().is_err());
        assert!(exceeded.load(Ordering::Acquire));
        assert!(
            stream.next().await.is_none(),
            "stream must terminate cleanly after overflow"
        );
    }
}
