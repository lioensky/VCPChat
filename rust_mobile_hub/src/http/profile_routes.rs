use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime},
};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{
        header::{CONTENT_LENGTH, CONTENT_TYPE},
        Response, StatusCode,
    },
    Json,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, sync::Mutex};
use tokio_util::io::ReaderStream;

use crate::{
    config::{validate_sha256_hex, HubError, HubResult},
    http::AppState,
};

pub const MAX_PROFILE_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PROFILE_BLOB_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_LOGIN_BODY_BYTES: usize = 32 * 1024;
const LOGIN_MAX_FAILURES: u32 = 5;
const LOGIN_LOCKOUT_SECS: u64 = 30;
const ORPHAN_BLOB_GRACE_SECS: u64 = 60;

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileBlobRef {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudProfileEnvelope {
    pub revision: u64,
    pub updated_at: i64,
    #[serde(default)]
    pub sections: BTreeMap<String, Value>,
    #[serde(default)]
    pub blobs: Vec<ProfileBlobRef>,
}

#[derive(Debug, Clone)]
pub struct ProfileStore {
    root: Option<PathBuf>,
    write_lock: Arc<Mutex<()>>,
    rate_limiter: Arc<Mutex<LoginRateState>>,
}

#[derive(Debug, Default)]
struct LoginRateState {
    consecutive_failures: u32,
    locked_until: Option<Instant>,
}

impl ProfileStore {
    pub fn new(root: Option<PathBuf>) -> Self {
        Self {
            root,
            write_lock: Arc::new(Mutex::new(())),
            rate_limiter: Arc::new(Mutex::new(LoginRateState::default())),
        }
    }

    fn require_root(&self) -> HubResult<&PathBuf> {
        self.root.as_ref().ok_or_else(|| HubError::Structured {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: "profile_store_unavailable".to_string(),
            message: "桌面端未配置手机云主档存储目录".to_string(),
            retryable: false,
        })
    }

    fn snapshot_path(&self) -> HubResult<PathBuf> {
        Ok(self.require_root()?.join("profile.json"))
    }

    fn blobs_dir(&self) -> HubResult<PathBuf> {
        Ok(self.require_root()?.join("blobs"))
    }

    async fn check_login_allowed(&self) -> HubResult<()> {
        let mut guard = self.rate_limiter.lock().await;
        if let Some(until) = guard.locked_until {
            let now = Instant::now();
            if now < until {
                let remaining = until.saturating_duration_since(now).as_secs().max(1);
                return Err(HubError::Structured {
                    status: StatusCode::TOO_MANY_REQUESTS,
                    code: "auth_rate_limited".to_string(),
                    message: format!("登录失败次数过多，请 {remaining} 秒后再试"),
                    retryable: true,
                });
            }
            guard.locked_until = None;
            guard.consecutive_failures = 0;
        }
        Ok(())
    }

    async fn record_login_failure(&self) {
        let mut guard = self.rate_limiter.lock().await;
        guard.consecutive_failures = guard.consecutive_failures.saturating_add(1);
        if guard.consecutive_failures >= LOGIN_MAX_FAILURES {
            guard.locked_until = Some(Instant::now() + Duration::from_secs(LOGIN_LOCKOUT_SECS));
        }
    }

    async fn reset_login_failures(&self) {
        let mut guard = self.rate_limiter.lock().await;
        guard.consecutive_failures = 0;
        guard.locked_until = None;
    }

    pub async fn read_snapshot(&self) -> HubResult<Option<CloudProfileEnvelope>> {
        let Some(root) = &self.root else {
            return Ok(None);
        };
        let path = root.join("profile.json");
        match tokio::fs::read(&path).await {
            Ok(bytes) => {
                let envelope: CloudProfileEnvelope = serde_json::from_slice(&bytes)
                    .map_err(|e| HubError::Internal(format!("解析桌面云主档失败: {e}")))?;
                Ok(Some(envelope))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(HubError::Internal(format!("读取桌面云主档失败: {err}"))),
        }
    }

    async fn put_snapshot(
        &self,
        req: PutProfileSnapshotRequest,
    ) -> HubResult<PutProfileSnapshotResponse> {
        let root = self.require_root()?.clone();
        let blobs_dir = self.blobs_dir()?;
        let snapshot_path = self.snapshot_path()?;

        let mut normalized_blobs = Vec::with_capacity(req.blobs.len());
        let mut referenced_hashes = HashSet::with_capacity(req.blobs.len());
        for blob in req.blobs {
            let sha256 = validate_sha256_hex(&blob.sha256)?;
            if referenced_hashes.insert(sha256.clone()) {
                normalized_blobs.push(ProfileBlobRef {
                    sha256,
                    size: blob.size,
                });
            }
        }

        let _guard = self.write_lock.lock().await;
        tokio::fs::create_dir_all(&root)
            .await
            .map_err(|e| HubError::Internal(format!("创建云主档目录失败: {e}")))?;
        tokio::fs::create_dir_all(&blobs_dir)
            .await
            .map_err(|e| HubError::Internal(format!("创建云主档 Blob 目录失败: {e}")))?;

        let current_rev = match tokio::fs::read(&snapshot_path).await {
            Ok(bytes) => serde_json::from_slice::<CloudProfileEnvelope>(&bytes)
                .map(|env| env.revision)
                .unwrap_or(0),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => 0,
            Err(err) => return Err(HubError::Internal(format!("读取当前云主档失败: {err}"))),
        };

        if !req.force_overwrite && current_rev > 0 && req.revision <= current_rev {
            return Err(HubError::Structured {
                status: StatusCode::CONFLICT,
                code: "profile_revision_conflict".to_string(),
                message: format!(
                    "云主档版本冲突：当前版本 {current_rev}，提交版本 {}",
                    req.revision
                ),
                retryable: false,
            });
        }

        let next_revision = if req.force_overwrite && req.revision <= current_rev {
            current_rev.saturating_add(1)
        } else {
            req.revision.max(1)
        };

        let envelope = CloudProfileEnvelope {
            revision: next_revision,
            updated_at: req.updated_at,
            sections: req.sections,
            blobs: normalized_blobs,
        };
        let encoded = serde_json::to_vec_pretty(&envelope)
            .map_err(|e| HubError::Internal(format!("序列化云主档失败: {e}")))?;

        let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = root.join(format!(".profile-{}-{seq}.tmp", std::process::id()));
        {
            let mut file = tokio::fs::File::create(&tmp_path)
                .await
                .map_err(|e| HubError::Internal(format!("创建云主档临时文件失败: {e}")))?;
            file.write_all(&encoded)
                .await
                .map_err(|e| HubError::Internal(format!("写入云主档临时文件失败: {e}")))?;
            file.sync_all()
                .await
                .map_err(|e| HubError::Internal(format!("刷盘云主档临时文件失败: {e}")))?;
        }
        if let Err(err) = tokio::fs::rename(&tmp_path, &snapshot_path).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(HubError::Internal(format!("替换云主档文件失败: {err}")));
        }

        // Compute missing blobs and collect aged unreferenced blobs.
        let mut missing_blob_hashes = Vec::new();
        for blob in &envelope.blobs {
            let path = blobs_dir.join(&blob.sha256);
            if tokio::fs::metadata(&path).await.is_err() {
                missing_blob_hashes.push(blob.sha256.clone());
            }
        }

        if let Ok(mut entries) = tokio::fs::read_dir(&blobs_dir).await {
            let now = SystemTime::now();
            while let Ok(Some(entry)) = entries.next_entry().await {
                let file_name = entry.file_name();
                let Some(name) = file_name.to_str() else {
                    continue;
                };
                if name.starts_with('.') {
                    continue;
                }
                if validate_sha256_hex(name).is_err() || referenced_hashes.contains(name) {
                    continue;
                }
                if let Ok(meta) = entry.metadata().await {
                    let aged = meta
                        .modified()
                        .ok()
                        .and_then(|m| now.duration_since(m).ok())
                        .is_some_and(|age| age >= Duration::from_secs(ORPHAN_BLOB_GRACE_SECS));
                    if aged {
                        let _ = tokio::fs::remove_file(entry.path()).await;
                    }
                }
            }
        }

        Ok(PutProfileSnapshotResponse {
            revision: envelope.revision,
            updated_at: envelope.updated_at,
            missing_blob_hashes,
        })
    }

    async fn put_blob(&self, raw_hash: &str, body: Body) -> HubResult<PutProfileBlobResponse> {
        let expected_hash = validate_sha256_hex(raw_hash)?;
        let blobs_dir = self.blobs_dir()?;
        tokio::fs::create_dir_all(&blobs_dir)
            .await
            .map_err(|e| HubError::Internal(format!("创建 Blob 目录失败: {e}")))?;

        let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = blobs_dir.join(format!(".upload-{}-{seq}.tmp", std::process::id()));
        let mut file = tokio::fs::File::create(&tmp_path)
            .await
            .map_err(|e| HubError::Internal(format!("创建 Blob 临时文件失败: {e}")))?;

        let mut hasher = Sha256::new();
        let mut total_bytes: u64 = 0;
        let mut stream = body.into_data_stream();

        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(err) => {
                    drop(file);
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return Err(HubError::BadRequest(format!("读取上传流失败: {err}")));
                }
            };
            total_bytes = total_bytes.saturating_add(chunk.len() as u64);
            if total_bytes > MAX_PROFILE_BLOB_BYTES {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(HubError::PayloadTooLarge(format!(
                    "云配置二进制资产超过上限（{} MiB）",
                    MAX_PROFILE_BLOB_BYTES / (1024 * 1024)
                )));
            }
            hasher.update(&chunk);
            if let Err(err) = file.write_all(&chunk).await {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(HubError::Internal(format!("写入 Blob 失败: {err}")));
            }
        }

        if let Err(err) = file.sync_all().await {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(HubError::Internal(format!("刷盘 Blob 失败: {err}")));
        }
        drop(file);

        let actual_hash = hex::encode(hasher.finalize());
        if actual_hash != expected_hash {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(HubError::Structured {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                code: "hash_mismatch".to_string(),
                message: format!("上传内容校验失败：期望 {expected_hash}，实际 {actual_hash}"),
                retryable: false,
            });
        }

        let target_path = blobs_dir.join(&expected_hash);
        if let Err(err) = tokio::fs::rename(&tmp_path, &target_path).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(HubError::Internal(format!("落盘 Blob 失败: {err}")));
        }

        Ok(PutProfileBlobResponse {
            ok: true,
            sha256: expected_hash,
            size: total_bytes,
        })
    }

    async fn get_blob(&self, raw_hash: &str) -> HubResult<Response<Body>> {
        let sha256 = validate_sha256_hex(raw_hash)?;
        let path = self.blobs_dir()?.join(&sha256);
        let file = match tokio::fs::File::open(&path).await {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err(HubError::NotFound(format!("未找到云配置资产 {sha256}")));
            }
            Err(err) => return Err(HubError::Internal(format!("打开 Blob 失败: {err}"))),
        };
        let size = file
            .metadata()
            .await
            .map_err(|e| HubError::Internal(format!("读取 Blob 元数据失败: {e}")))?
            .len();

        let stream = ReaderStream::new(file);
        Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/octet-stream")
            .header(CONTENT_LENGTH, size)
            .body(Body::from_stream(stream))
            .map_err(|e| HubError::Internal(format!("构造 Blob 响应失败: {e}")))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthLoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthLoginResponse {
    pub session_token: String,
    pub desktop_seed: Value,
    pub profile: Option<CloudProfileEnvelope>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GetProfileSnapshotResponse {
    pub profile: Option<CloudProfileEnvelope>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProfileSnapshotRequest {
    pub revision: u64,
    #[serde(default)]
    pub force_overwrite: bool,
    pub updated_at: i64,
    #[serde(default)]
    pub sections: BTreeMap<String, Value>,
    #[serde(default)]
    pub blobs: Vec<ProfileBlobRef>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProfileSnapshotResponse {
    pub revision: u64,
    pub updated_at: i64,
    pub missing_blob_hashes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProfileBlobResponse {
    pub ok: bool,
    pub sha256: String,
    pub size: u64,
}

pub async fn hub_auth_login(
    State(state): State<AppState>,
    Json(req): Json<AuthLoginRequest>,
) -> HubResult<Json<AuthLoginResponse>> {
    state.profile_store.check_login_allowed().await?;

    let host_result = state
        .host_pipe
        .call(
            "auth.login",
            json!({
                "username": req.username,
                "password": req.password,
            }),
        )
        .await;

    let data = match host_result {
        Ok(data) => {
            state.profile_store.reset_login_failures().await;
            data
        }
        Err(err) => {
            if matches!(err, HubError::Unauthorized(_))
                || matches!(
                    &err,
                    HubError::Structured { status, .. } if *status == StatusCode::UNAUTHORIZED
                )
            {
                state.profile_store.record_login_failure().await;
            }
            return Err(err);
        }
    };

    let desktop_seed = data
        .get("desktopSeed")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let profile = state.profile_store.read_snapshot().await?;

    Ok(Json(AuthLoginResponse {
        session_token: state.auth_token.to_string(),
        desktop_seed,
        profile,
    }))
}

pub async fn hub_get_profile_snapshot(
    State(state): State<AppState>,
) -> HubResult<Json<GetProfileSnapshotResponse>> {
    let profile = state.profile_store.read_snapshot().await?;
    Ok(Json(GetProfileSnapshotResponse { profile }))
}

pub async fn hub_put_profile_snapshot(
    State(state): State<AppState>,
    Json(req): Json<PutProfileSnapshotRequest>,
) -> HubResult<Json<PutProfileSnapshotResponse>> {
    let result = state.profile_store.put_snapshot(req).await?;
    Ok(Json(result))
}

pub async fn hub_put_profile_blob(
    State(state): State<AppState>,
    Path(sha256): Path<String>,
    body: Body,
) -> HubResult<Json<PutProfileBlobResponse>> {
    let result = state.profile_store.put_blob(&sha256, body).await?;
    Ok(Json(result))
}

pub async fn hub_get_profile_blob(
    State(state): State<AppState>,
    Path(sha256): Path<String>,
) -> HubResult<Response<Body>> {
    state.profile_store.get_blob(&sha256).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn profile_store_snapshot_conflict_force_and_blobs_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "vcp-profile-test-{}-{}",
            std::process::id(),
            TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let store = ProfileStore::new(Some(dir.clone()));

        assert!(store.read_snapshot().await.expect("empty read").is_none());

        let blob_payload = b"voice-clone-sample-bytes".to_vec();
        let sha = hex::encode(Sha256::digest(&blob_payload));
        let mut sections = BTreeMap::new();
        sections.insert(
            "domains".to_string(),
            json!({ "identity": { "userName": "Nova" } }),
        );
        sections.insert("future_section".to_string(), json!({ "opaque": [1, 2, 3] }));

        let first = store
            .put_snapshot(PutProfileSnapshotRequest {
                revision: 0,
                force_overwrite: false,
                updated_at: 1000,
                sections: sections.clone(),
                blobs: vec![ProfileBlobRef {
                    sha256: sha.clone(),
                    size: blob_payload.len() as u64,
                }],
            })
            .await
            .expect("first snapshot");
        assert_eq!(first.revision, 1);
        assert_eq!(first.missing_blob_hashes, vec![sha.clone()]);

        // Stale revision without force_overwrite must fail with 409.
        let conflict = store
            .put_snapshot(PutProfileSnapshotRequest {
                revision: 0,
                force_overwrite: false,
                updated_at: 1001,
                sections: sections.clone(),
                blobs: vec![],
            })
            .await
            .expect_err("stale revision must conflict");
        assert!(matches!(
            conflict,
            HubError::Structured {
                status: StatusCode::CONFLICT,
                ..
            }
        ));

        // Upload blob with mismatched hash must fail with 422.
        let bad_hash = "0".repeat(64);
        let mismatch = store
            .put_blob(&bad_hash, Body::from(blob_payload.clone()))
            .await
            .expect_err("hash mismatch");
        assert!(matches!(
            mismatch,
            HubError::Structured {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                ..
            }
        ));

        // Upload valid blob and download it back verbatim.
        let uploaded = store
            .put_blob(&sha, Body::from(blob_payload.clone()))
            .await
            .expect("valid blob upload");
        assert_eq!(uploaded.sha256, sha);
        assert_eq!(uploaded.size, blob_payload.len() as u64);

        let resp = store.get_blob(&sha).await.expect("blob download");
        let bytes = to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("read body");
        assert_eq!(bytes.as_ref(), blob_payload.as_slice());

        // force_overwrite advances revision even with stale base, and blob is no longer missing.
        let forced = store
            .put_snapshot(PutProfileSnapshotRequest {
                revision: 0,
                force_overwrite: true,
                updated_at: 2000,
                sections: sections.clone(),
                blobs: vec![ProfileBlobRef {
                    sha256: sha.clone(),
                    size: blob_payload.len() as u64,
                }],
            })
            .await
            .expect("force overwrite");
        assert_eq!(forced.revision, 2);
        assert!(forced.missing_blob_hashes.is_empty());

        // Opaque unknown section survives untouched.
        let loaded = store
            .read_snapshot()
            .await
            .expect("read")
            .expect("snapshot exists");
        assert_eq!(loaded.revision, 2);
        assert_eq!(
            loaded.sections.get("future_section"),
            Some(&json!({ "opaque": [1, 2, 3] }))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn login_rate_limiter_locks_after_five_failures_and_resets() {
        let store = ProfileStore::new(None);
        for _ in 0..LOGIN_MAX_FAILURES {
            store
                .check_login_allowed()
                .await
                .expect("allowed before cap");
            store.record_login_failure().await;
        }
        let blocked = store
            .check_login_allowed()
            .await
            .expect_err("must rate limit after 5 failures");
        assert!(matches!(
            blocked,
            HubError::Structured {
                status: StatusCode::TOO_MANY_REQUESTS,
                ..
            }
        ));

        store.reset_login_failures().await;
        store
            .check_login_allowed()
            .await
            .expect("allowed after reset");
    }
}
