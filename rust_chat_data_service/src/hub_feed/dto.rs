//! `/v1/hub/*` wire DTO re-exports from `vcp_hub_contract` and SQLite row mappers.

use anyhow::Result;
use rusqlite::Transaction;
use serde_json::value::RawValue;

pub use vcp_hub_contract::{
    default_raw_object, derive_topic_unread_from_raw, AssignedOrdinalDto, BulkTopicEndFrame,
    BulkTopicStartFrame, HubArchivedTopicsQuery, HubArchivedTopicsResponse, HubAvatarDto,
    HubAvatarOwnerType, HubBootstrapResponse, HubBulkMessagesRequest, HubBulkMode, HubChangesQuery,
    HubChangesResponse, HubInfoResponse, HubOwnerDto, HubOwnerType, HubReconcileOwnerRequest,
    HubReconcileOwnerResponse, HubSeqAdvanceEvent, HubTopicDto, HubTopicMessagesQuery,
    HubTopicMessagesResponse, HubTopicMutateRequest, HubTopicMutateResponse, HubTurnAppendMessage,
    HubTurnAppendRequest, HubTurnAppendResponse,
};

/// Serializes one normalized SQLite row into a compact [`RawValue`] matching `HubMessage`.
/// Expected column order:
/// `0: hub_ordinal, 1: msg_id, 2: role, 3: speaker_name, 4: speaker_agent_id,
///  5: content, 6: timestamp, 7: updated_at, 8: finish_reason,
///  9: content_hash, 10: extra_json`
pub(crate) fn serialize_visible_message_row(
    row: &rusqlite::Row<'_>,
    owner_type: &str,
    owner_id: &str,
) -> rusqlite::Result<(i64, Box<RawValue>)> {
    let ordinal: i64 = row.get(0)?;
    let msg_id = row.get_ref(1)?.as_str()?;
    let role = row.get_ref(2)?.as_str()?;
    let speaker_name = row.get_ref(3)?.as_str_or_null()?;
    let speaker_agent_id = row.get_ref(4)?.as_str_or_null()?;
    let content = row.get_ref(5)?.as_str()?;
    let timestamp: i64 = row.get(6)?;
    let updated_at: i64 = row.get(7)?;
    let finish_reason = row.get_ref(8)?.as_str_or_null()?;
    let content_hash = row.get_ref(9)?.as_blob_or_null()?;
    let extra_json = row.get_ref(10)?.as_str_or_null()?;

    let mut buf = Vec::with_capacity(content.len().saturating_add(256));
    let raw = if vcp_hub_contract::write_hub_message_bytes(
        &mut buf,
        msg_id,
        role,
        speaker_name,
        speaker_agent_id,
        owner_type,
        owner_id,
        content,
        timestamp,
        updated_at,
        finish_reason,
        ordinal,
        content_hash,
        extra_json,
    )
    .is_ok()
    {
        String::from_utf8(buf)
            .ok()
            .and_then(|s| RawValue::from_string(s).ok())
            .unwrap_or_else(default_raw_object)
    } else {
        default_raw_object()
    };
    Ok((ordinal, raw))
}

/// Reads normalized visible messages from `messages` directly as `(hub_ordinal, Box<RawValue>)`.
/// Expected column order matches [`serialize_visible_message_row`].
pub(crate) fn query_live_visible_messages<P: rusqlite::Params>(
    tx: &Transaction<'_>,
    sql: &str,
    parameters: P,
    owner_type: &str,
    owner_id: &str,
) -> Result<Vec<(i64, Box<RawValue>)>> {
    let mut stmt = tx.prepare(sql)?;
    let rows = stmt.query_map(parameters, |row| {
        serialize_visible_message_row(row, owner_type, owner_id)
    })?;
    rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
}

/// Maps a standard topic catalog SELECT row:
/// `0: owner_type, 1: owner_id, 2: topic_id, 3: display_name, 4: created_at,
///  5: metadata_json, 6: hub_message_count, 7: last_message_at, 8: change_seq,
///  9: msg_change_seq, 10: history_reset_seq, 11: is_archived, 12: updated_at, 13: deleted_at`
pub(crate) fn topic_dto_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<HubTopicDto> {
    let deleted_at: Option<i64> = row.get(13)?;
    let metadata_raw: Option<String> = row.get(5)?;
    let history_reset_seq = row.get::<_, i64>(10)?.max(0) as u64;
    let metadata = if deleted_at.is_some() {
        default_raw_object()
    } else {
        json_object_raw(metadata_raw.as_deref())
    };
    let unread = if deleted_at.is_some() {
        false
    } else {
        derive_topic_unread_from_raw(&metadata)
    };
    Ok(HubTopicDto {
        owner_type: parse_hub_owner_type(&row.get::<_, String>(0)?),
        owner_id: row.get(1)?,
        topic_id: row.get(2)?,
        display_name: row.get(3)?,
        created_at: row.get(4)?,
        unread,
        metadata,
        msg_count: row.get(6)?,
        last_message_at: row.get(7)?,
        change_seq: row.get::<_, i64>(8)?.max(0) as u64,
        message_change_seq: row.get::<_, i64>(9)?.max(0) as u64,
        history_reset_seq,
        is_archived: row.get::<_, i64>(11)? != 0,
        updated_at: row.get(12)?,
        deleted_at,
    })
}

pub(crate) fn avatar_dto_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<HubAvatarDto> {
    let raw_type: String = row.get(0)?;
    Ok(HubAvatarDto {
        owner_type: match raw_type.as_str() {
            "group" => HubAvatarOwnerType::Group,
            "user" => HubAvatarOwnerType::User,
            _ => HubAvatarOwnerType::Agent,
        },
        owner_id: row.get(1)?,
        hash: row.get(2)?,
        updated_at: row.get(3)?,
        deleted_at: row.get(4)?,
        change_seq: row.get::<_, i64>(5)?.max(0) as u64,
    })
}

pub(crate) fn parse_hub_owner_type(value: &str) -> HubOwnerType {
    if value == "group" {
        HubOwnerType::Group
    } else {
        HubOwnerType::Agent
    }
}

pub(crate) fn json_object_raw(raw: Option<&str>) -> Box<RawValue> {
    if let Some(text) = raw {
        let trimmed = text.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            if let Ok(value) = serde_json::from_str::<Box<RawValue>>(trimmed) {
                return value;
            }
        }
    }
    default_raw_object()
}
