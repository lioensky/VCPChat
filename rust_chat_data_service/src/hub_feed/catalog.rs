//! Directory/catalog Hub endpoints: `/info`, `/bootstrap`, `/changes`, `/avatars`,
//! `/archived-topics`, and `/search/messages`.

use std::path::PathBuf;

use anyhow::Result;
use axum::{
    body::{Body, Bytes},
    extract::{Path as AxumPath, Query, State},
    http::{
        header::{
            CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, IF_NONE_MATCH,
            X_CONTENT_TYPE_OPTIONS,
        },
        HeaderMap, HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use tokio::io::AsyncReadExt;

use super::dto::{
    avatar_dto_from_row, json_object_raw, parse_hub_owner_type, topic_dto_from_row,
    HubArchivedTopicsQuery, HubArchivedTopicsResponse, HubBootstrapResponse, HubChangesQuery,
    HubChangesResponse, HubInfoResponse, HubOwnerDto, HubOwnerType, HubReconcileOwnerRequest,
    HubReconcileOwnerResponse,
};
use crate::{
    domain::{AvatarKey, OwnerKey, OwnerType},
    error::{ServiceError, ServiceResult},
    protocol::AppState,
    search::{hub_search_messages, HubSearchRequest, HubSearchResponse},
    storage::{is_hub_allowed_group_mode, read_hub_meta, HUB_ALLOWED_OWNER_SQL},
    util::{etag_matches_value, sniff_avatar_image_mime},
};

const MAX_AVATAR_BYTES: usize = 20 * 1024 * 1024;
const AVATAR_INLINE_THRESHOLD: u64 = 256 * 1024;
const AVATAR_STREAM_CHUNK_BYTES: usize = 64 * 1024;

pub(crate) async fn hub_info(
    State(state): State<AppState>,
) -> ServiceResult<Json<HubInfoResponse>> {
    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let info = tokio::task::spawn_blocking(move || {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (hub_epoch, latest_seq) = read_hub_meta(&tx)?;
        tx.commit()?;
        Ok::<_, anyhow::Error>(HubInfoResponse {
            hub_epoch,
            latest_seq,
        })
    })
    .await
    .map_err(ServiceError::internal)?
    .map_err(ServiceError::internal)?;
    Ok(Json(info))
}

pub(crate) async fn hub_bootstrap(
    State(state): State<AppState>,
) -> ServiceResult<Json<HubBootstrapResponse>> {
    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let response = tokio::task::spawn_blocking(move || {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (hub_epoch, latest_seq) = read_hub_meta(&tx)?;

        let owners = {
            let sql = format!(
                "SELECT o.owner_type, o.owner_id, o.display_name, o.owner_mode,
                        o.metadata_json, o.updated_at, o.deleted_at, o.change_seq
                 FROM owners o
                 WHERE o.deleted_at IS NULL
                   AND {HUB_ALLOWED_OWNER_SQL}
                 ORDER BY o.owner_type, o.owner_id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([], |row| {
                let metadata_raw: Option<String> = row.get(4)?;
                Ok(HubOwnerDto {
                    owner_type: parse_hub_owner_type(&row.get::<_, String>(0)?),
                    owner_id: row.get(1)?,
                    display_name: row.get(2)?,
                    owner_mode: row.get(3)?,
                    metadata: json_object_raw(metadata_raw.as_deref()),
                    updated_at: row.get(5)?,
                    deleted_at: row.get(6)?,
                    change_seq: row.get::<_, i64>(7)?.max(0) as u64,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let topics = {
            let sql = format!(
                "SELECT t.owner_type, t.owner_id, t.topic_id, t.display_name, t.created_at,
                        t.metadata_json, t.hub_message_count, t.last_message_at,
                        t.change_seq, t.msg_change_seq, t.history_reset_seq,
                        t.is_archived, t.updated_at, t.deleted_at
                 FROM topics t
                 INNER JOIN owners o
                   ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
                 WHERE t.deleted_at IS NULL
                   AND t.is_sidechat = 0
                   AND t.is_archived = 0
                   AND o.deleted_at IS NULL
                   AND {HUB_ALLOWED_OWNER_SQL}
                 ORDER BY t.owner_type, t.owner_id, t.topic_id ASC"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([], topic_dto_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let avatars = {
            let sql = format!(
                "SELECT a.owner_type, a.owner_id, a.hash, a.updated_at, a.deleted_at, a.change_seq
                 FROM avatars a
                 LEFT JOIN owners o
                   ON a.owner_type IN ('agent', 'group')
                  AND o.owner_type = a.owner_type
                  AND o.owner_id = a.owner_id
                 WHERE a.deleted_at IS NULL
                   AND (
                       a.owner_type = 'user'
                       OR (
                           o.owner_id IS NOT NULL
                           AND o.deleted_at IS NULL
                           AND {HUB_ALLOWED_OWNER_SQL}
                       )
                   )
                 ORDER BY a.owner_type, a.owner_id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([], avatar_dto_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        tx.commit()?;
        Ok::<_, anyhow::Error>(HubBootstrapResponse {
            hub_epoch,
            latest_seq,
            owners,
            topics,
            avatars,
        })
    })
    .await
    .map_err(ServiceError::internal)?
    .map_err(ServiceError::internal)?;
    Ok(Json(response))
}

pub(crate) async fn hub_changes(
    State(state): State<AppState>,
    Query(query): Query<HubChangesQuery>,
) -> ServiceResult<Json<HubChangesResponse>> {
    let after_seq = query.after_seq;
    let req_epoch = query.hub_epoch;
    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let response = tokio::task::spawn_blocking(move || {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (hub_epoch, latest_seq) = read_hub_meta(&tx)?;
        let epoch_mismatch = req_epoch
            .as_deref()
            .is_some_and(|epoch| epoch != hub_epoch.as_str());
        if epoch_mismatch || after_seq > latest_seq {
            tx.commit()?;
            return Ok::<_, anyhow::Error>(HubChangesResponse {
                hub_epoch,
                latest_seq,
                truncated: true,
                owners: Vec::new(),
                topics: Vec::new(),
                avatars: Vec::new(),
            });
        }
        let after_seq_i64 = i64::try_from(after_seq).unwrap_or(i64::MAX);

        let owners = {
            let mut stmt = tx.prepare(
                "SELECT owner_type, owner_id, display_name, owner_mode,
                        metadata_json, updated_at, deleted_at, change_seq
                 FROM owners
                 WHERE change_seq > ?1
                 ORDER BY change_seq ASC, owner_type, owner_id",
            )?;
            let rows = stmt.query_map([after_seq_i64], |row| {
                let owner_type = parse_hub_owner_type(&row.get::<_, String>(0)?);
                let owner_id: String = row.get(1)?;
                let display_name: String = row.get(2)?;
                let owner_mode: String = row.get(3)?;
                let metadata_raw: Option<String> = row.get(4)?;
                let updated_at: i64 = row.get(5)?;
                let deleted_at: Option<i64> = row.get(6)?;
                let change_seq = row.get::<_, i64>(7)?.max(0) as u64;

                let disallowed_group =
                    owner_type == HubOwnerType::Group && !is_hub_allowed_group_mode(&owner_mode);
                let effective_deleted_at = if disallowed_group {
                    Some(deleted_at.unwrap_or_else(|| updated_at.max(1)))
                } else {
                    deleted_at
                };
                let effective_metadata = if effective_deleted_at.is_some() {
                    json_object_raw(None)
                } else {
                    json_object_raw(metadata_raw.as_deref())
                };

                Ok(HubOwnerDto {
                    owner_type,
                    owner_id,
                    display_name,
                    owner_mode,
                    metadata: effective_metadata,
                    updated_at,
                    deleted_at: effective_deleted_at,
                    change_seq,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        // P0-9: Place HUB_ALLOWED_OWNER_SQL outside any OR so tombstones from
        // disallowed groups (e.g. 'game', 'arena') never leak to Mobile Hub.
        let topics = {
            let sql = format!(
                "SELECT t.owner_type, t.owner_id, t.topic_id, t.display_name, t.created_at,
                        t.metadata_json, t.hub_message_count, t.last_message_at,
                        t.change_seq, t.msg_change_seq, t.history_reset_seq,
                        t.is_archived, t.updated_at, t.deleted_at
                 FROM topics t
                 INNER JOIN owners o
                   ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
                 WHERE t.change_seq > ?1
                   AND t.is_sidechat = 0
                   AND {HUB_ALLOWED_OWNER_SQL}
                 ORDER BY t.change_seq ASC, t.owner_type, t.owner_id, t.topic_id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([after_seq_i64], topic_dto_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        // P0-9: Enforce HUB_ALLOWED_OWNER_SQL for both live and tombstoned non-user avatars.
        let avatars = {
            let sql = format!(
                "SELECT a.owner_type, a.owner_id, a.hash, a.updated_at, a.deleted_at, a.change_seq
                 FROM avatars a
                 LEFT JOIN owners o
                   ON a.owner_type IN ('agent', 'group')
                  AND o.owner_type = a.owner_type
                  AND o.owner_id = a.owner_id
                 WHERE a.change_seq > ?1
                   AND (
                       a.owner_type = 'user'
                       OR (
                           o.owner_id IS NOT NULL
                           AND {HUB_ALLOWED_OWNER_SQL}
                           AND (a.deleted_at IS NOT NULL OR o.deleted_at IS NULL)
                       )
                   )
                 ORDER BY a.change_seq ASC, a.owner_type, a.owner_id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map([after_seq_i64], avatar_dto_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        tx.commit()?;
        Ok::<_, anyhow::Error>(HubChangesResponse {
            hub_epoch,
            latest_seq,
            truncated: false,
            owners,
            topics,
            avatars,
        })
    })
    .await
    .map_err(ServiceError::internal)?
    .map_err(ServiceError::internal)?;
    Ok(Json(response))
}

pub(crate) async fn hub_avatar(
    State(state): State<AppState>,
    AxumPath((raw_owner_type, owner_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> ServiceResult<Response> {
    let key = AvatarKey::from_wire_id(&format!("{raw_owner_type}:{owner_id}"))?;
    let if_none_match = headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let config = state.reconciler.config().clone();
    let key_for_lookup = key.clone();

    enum AvatarLookup {
        NotModified(HeaderValue),
        Serve { path: PathBuf, etag: HeaderValue },
    }

    let lookup = tokio::task::spawn_blocking(move || -> ServiceResult<AvatarLookup> {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(ServiceError::internal)?;
        let sql = format!(
            "SELECT a.file_path, a.hash
             FROM avatars a
             LEFT JOIN owners o
               ON a.owner_type IN ('agent', 'group')
              AND o.owner_type = a.owner_type
              AND o.owner_id = a.owner_id
             WHERE a.owner_type = ?1 AND a.owner_id = ?2
               AND a.deleted_at IS NULL
               AND (
                   a.owner_type = 'user'
                   OR (
                       o.owner_id IS NOT NULL
                       AND o.deleted_at IS NULL
                       AND {HUB_ALLOWED_OWNER_SQL}
                   )
               )"
        );
        let row: Option<(String, String)> = tx
            .query_row(
                &sql,
                params![key_for_lookup.owner_type.as_str(), key_for_lookup.owner_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(ServiceError::internal)?;
        tx.commit().map_err(ServiceError::internal)?;

        let Some((file_path, hash)) = row else {
            return Err(ServiceError::NotFound(format!(
                "avatar {}",
                key_for_lookup.wire_id()
            )));
        };

        let etag_str = format!("\"{hash}\"");
        let etag_value = HeaderValue::from_str(&etag_str)
            .map_err(|_| ServiceError::internal(anyhow::anyhow!("invalid avatar ETag")))?;
        if if_none_match
            .as_deref()
            .is_some_and(|header| etag_matches_value(header, &etag_str))
        {
            return Ok(AvatarLookup::NotModified(etag_value));
        }

        let validated_path = config
            .validate_source_path(&PathBuf::from(&file_path))
            .map_err(|_| ServiceError::NotFound(format!("avatar {}", key_for_lookup.wire_id())))?;
        Ok(AvatarLookup::Serve {
            path: validated_path,
            etag: etag_value,
        })
    })
    .await
    .map_err(ServiceError::internal)??;

    let (validated_path, etag_value) = match lookup {
        AvatarLookup::NotModified(etag_value) => {
            let mut response = StatusCode::NOT_MODIFIED.into_response();
            let resp_headers = response.headers_mut();
            resp_headers.insert(ETAG, etag_value);
            resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
            resp_headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            return Ok(response);
        }
        AvatarLookup::Serve { path, etag } => (path, etag),
    };

    let mut file = tokio::fs::File::open(&validated_path)
        .await
        .map_err(|_| ServiceError::NotFound(format!("avatar {}", key.wire_id())))?;
    let metadata = file.metadata().await.map_err(ServiceError::internal)?;
    if !metadata.is_file() {
        return Err(ServiceError::NotFound(format!("avatar {}", key.wire_id())));
    }
    let total_len = metadata.len();
    if total_len == 0 {
        return Err(ServiceError::InvalidRequest(
            "avatar file is empty".to_string(),
        ));
    }
    if total_len > MAX_AVATAR_BYTES as u64 {
        return Err(ServiceError::InvalidRequest(
            "avatar exceeds 20 MiB limit".to_string(),
        ));
    }

    let mut head = [0_u8; 12];
    let mut head_len = 0_usize;
    while head_len < head.len() {
        let n = file
            .read(&mut head[head_len..])
            .await
            .map_err(ServiceError::internal)?;
        if n == 0 {
            break;
        }
        head_len += n;
    }
    let mime = sniff_avatar_image_mime(&head[..head_len]).ok_or_else(|| {
        ServiceError::InvalidRequest(
            "unsupported avatar format (must be PNG, JPEG, GIF, or WebP)".to_string(),
        )
    })?;

    let (body, content_len) = if total_len <= AVATAR_INLINE_THRESHOLD {
        let mut bytes = Vec::with_capacity(total_len as usize);
        bytes.extend_from_slice(&head[..head_len]);
        let max_rest = (MAX_AVATAR_BYTES + 1).saturating_sub(head_len) as u64;
        (&mut file)
            .take(max_rest)
            .read_to_end(&mut bytes)
            .await
            .map_err(ServiceError::internal)?;
        if bytes.len() > MAX_AVATAR_BYTES {
            return Err(ServiceError::InvalidRequest(
                "avatar exceeds 20 MiB limit".to_string(),
            ));
        }
        let actual_len = bytes.len() as u64;
        (Body::from(bytes), actual_len)
    } else {
        let head_bytes = Bytes::copy_from_slice(&head[..head_len]);
        let remaining = total_len.saturating_sub(head_len as u64);
        let stream = futures::stream::unfold(
            (Some(head_bytes), file, remaining),
            |(mut first_chunk, mut file, left)| async move {
                if let Some(chunk) = first_chunk.take() {
                    return Some((Ok::<Bytes, std::io::Error>(chunk), (None, file, left)));
                }
                if left == 0 {
                    return None;
                }
                let cap = AVATAR_STREAM_CHUNK_BYTES.min(left as usize);
                let mut buf = Vec::with_capacity(cap);
                match (&mut file).take(cap as u64).read_buf(&mut buf).await {
                    Ok(0) => Some((
                        Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof)),
                        (None, file, 0),
                    )),
                    Ok(read) => Some((Ok(Bytes::from(buf)), (None, file, left - read as u64))),
                    Err(error) => Some((Err(error), (None, file, 0))),
                }
            },
        );
        (Body::from_stream(stream), total_len)
    };

    let mut response = Response::new(body);
    let resp_headers = response.headers_mut();
    resp_headers.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    resp_headers.insert(CONTENT_LENGTH, HeaderValue::from(content_len));
    resp_headers.insert(ETAG, etag_value);
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    resp_headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    Ok(response)
}

pub(crate) async fn hub_archived_topics(
    State(state): State<AppState>,
    Query(query): Query<HubArchivedTopicsQuery>,
) -> ServiceResult<Json<HubArchivedTopicsResponse>> {
    let owner_type = match query
        .owner_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(raw.parse::<OwnerType>()?),
        None => None,
    };
    let owner_id = query
        .owner_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let limit = query.limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = query.offset.unwrap_or(0) as i64;

    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let response = tokio::task::spawn_blocking(move || -> Result<HubArchivedTopicsResponse> {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let owner_type_param = owner_type.map(|t| t.as_str().to_string());

        let count_sql = format!(
            "SELECT COUNT(*)
             FROM topics t
             INNER JOIN owners o
               ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
             WHERE t.deleted_at IS NULL
               AND t.is_sidechat = 0
               AND t.is_archived = 1
               AND o.deleted_at IS NULL
               AND {HUB_ALLOWED_OWNER_SQL}
               AND (?1 IS NULL OR t.owner_type = ?1)
               AND (?2 IS NULL OR t.owner_id = ?2)"
        );
        let total: i64 = tx.query_row(
            &count_sql,
            params![owner_type_param.as_deref(), owner_id.as_deref()],
            |row| row.get(0),
        )?;

        let list_sql = format!(
            "SELECT t.owner_type, t.owner_id, t.topic_id, t.display_name, t.created_at,
                    t.metadata_json, t.hub_message_count, t.last_message_at,
                    t.change_seq, t.msg_change_seq, t.history_reset_seq,
                    t.is_archived, t.updated_at, t.deleted_at
             FROM topics t
             INNER JOIN owners o
               ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
             WHERE t.deleted_at IS NULL
               AND t.is_sidechat = 0
               AND t.is_archived = 1
               AND o.deleted_at IS NULL
               AND {HUB_ALLOWED_OWNER_SQL}
               AND (?1 IS NULL OR t.owner_type = ?1)
               AND (?2 IS NULL OR t.owner_id = ?2)
             ORDER BY
               COALESCE(
                 CASE WHEN json_valid(t.metadata_json)
                      THEN CAST(json_extract(t.metadata_json, '$.archivedAt') AS INTEGER)
                      ELSE NULL END,
                 t.updated_at
               ) DESC,
               t.updated_at DESC,
               t.owner_type ASC,
               t.owner_id ASC,
               t.topic_id ASC
             LIMIT ?3 OFFSET ?4"
        );
        let items = {
            let mut stmt = tx.prepare(&list_sql)?;
            let rows = stmt.query_map(
                params![
                    owner_type_param.as_deref(),
                    owner_id.as_deref(),
                    limit,
                    offset
                ],
                topic_dto_from_row,
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        tx.commit()?;
        Ok(HubArchivedTopicsResponse {
            items,
            total: total.max(0) as usize,
        })
    })
    .await
    .map_err(ServiceError::internal)?
    .map_err(ServiceError::internal)?;

    Ok(Json(response))
}

pub(crate) async fn hub_search(
    State(state): State<AppState>,
    Json(request): Json<HubSearchRequest>,
) -> ServiceResult<Json<HubSearchResponse>> {
    let mut conn = state
        .reconciler
        .database()
        .acquire_read_conn()
        .await
        .map_err(ServiceError::internal)?;
    let search = state.search.clone();
    let response = tokio::task::spawn_blocking(move || {
        hub_search_messages(search.as_ref(), &mut conn, &request)
    })
    .await
    .map_err(ServiceError::internal)??;
    Ok(Json(response))
}

pub(crate) async fn hub_reconcile_owner(
    State(state): State<AppState>,
    body: Bytes,
) -> ServiceResult<Json<HubReconcileOwnerResponse>> {
    let request: HubReconcileOwnerRequest = if body.iter().all(u8::is_ascii_whitespace) {
        HubReconcileOwnerRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ServiceError::InvalidRequest(format!("invalid JSON body: {e}")))?
    };

    let target_owner = match (
        request.owner_type,
        request
            .owner_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(hub_owner_type), Some(owner_id)) => {
            if !vcp_hub_contract::is_valid_hub_segment(owner_id) {
                return Err(ServiceError::InvalidRequest("invalid ownerId".to_string()));
            }
            Some(OwnerKey {
                owner_type: hub_owner_type.into(),
                owner_id: owner_id.to_string(),
            })
        }
        (Some(_), None) => {
            return Err(ServiceError::InvalidRequest(
                "ownerId is required when ownerType is specified".to_string(),
            ));
        }
        (None, _) => None,
    };

    let _guard = state.reconcile_lock.lock().await;
    match target_owner {
        Some(owner_key) => {
            state
                .reconciler
                .reconcile_owner_key(&owner_key)
                .await
                .map_err(ServiceError::internal)?;
        }
        None => {
            state
                .reconciler
                .reconcile()
                .await
                .map_err(ServiceError::internal)?;
        }
    }

    if let Some(search) = &state.search {
        search
            .reconcile_revisions_if_initialized()
            .map_err(ServiceError::internal)?;
    }

    let latest_seq = state
        .reconciler
        .database()
        .latest_seq()
        .map_err(ServiceError::internal)?;
    Ok(Json(HubReconcileOwnerResponse {
        ok: true,
        latest_seq,
    }))
}
