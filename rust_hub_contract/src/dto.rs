//! Unified `/v1/hub/*` wire DTOs shared between CDS and Mobile Hub Gateway.
//!
//! Streamlined watermark contract:
//! - Global watermark: `(hubEpoch: String, latestSeq: u64)`
//! - Topic watermark: `(hubEpoch: String, historyResetSeq: u64, topicSeq / messageChangeSeq: u64, remoteMsgCount: i64)`
//! - Dead fields permanently removed: `contentRevision`, `retentionFloorSeq`, `historyRevision`,
//!   `tailContiguous`, `tailEndOrdinal`, `tail_hi`.

use std::{fmt, str::FromStr};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::projector::HubMessage;

pub fn default_raw_object() -> Box<RawValue> {
    RawValue::from_string("{}".to_string()).expect("valid empty JSON object")
}

/// Extracts Mobile-normalized `unread` flag from raw topic metadata JSON without building a DOM.
pub fn derive_topic_unread_from_raw(metadata: &RawValue) -> bool {
    #[derive(Deserialize)]
    struct UnreadOnly {
        #[serde(default)]
        unread: Option<bool>,
    }
    serde_json::from_str::<UnreadOnly>(metadata.get())
        .ok()
        .and_then(|u| u.unread)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HubOwnerType {
    Agent,
    Group,
}

impl HubOwnerType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Group => "group",
        }
    }
}

impl fmt::Display for HubOwnerType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for HubOwnerType {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "agent" => Ok(Self::Agent),
            "group" => Ok(Self::Group),
            _ => Err(format!("unsupported owner type: {value}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HubAvatarOwnerType {
    Agent,
    Group,
    User,
}

impl HubAvatarOwnerType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Group => "group",
            Self::User => "user",
        }
    }

    pub const fn owner_type(self) -> Option<HubOwnerType> {
        match self {
            Self::Agent => Some(HubOwnerType::Agent),
            Self::Group => Some(HubOwnerType::Group),
            Self::User => None,
        }
    }
}

impl fmt::Display for HubAvatarOwnerType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for HubAvatarOwnerType {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "agent" => Ok(Self::Agent),
            "group" => Ok(Self::Group),
            "user" => Ok(Self::User),
            _ => Err(format!("unsupported avatar owner type: {value}")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTopicKey {
    pub owner_type: HubOwnerType,
    pub owner_id: String,
    pub topic_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubReconcileOwnerRequest {
    #[serde(default, alias = "owner_type")]
    pub owner_type: Option<HubOwnerType>,
    #[serde(default, alias = "owner_id")]
    pub owner_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubReconcileOwnerResponse {
    pub ok: bool,
    pub latest_seq: u64,
}

// ---------- Info / Bootstrap / Changes / Events ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubInfoResponse {
    pub hub_epoch: String,
    pub latest_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSeqAdvanceEvent {
    pub hub_epoch: String,
    pub latest_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubOwnerDto {
    pub owner_type: HubOwnerType,
    pub owner_id: String,
    pub display_name: String,
    #[serde(default)]
    pub owner_mode: String,
    #[serde(default = "default_raw_object")]
    pub metadata: Box<RawValue>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub change_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTopicDto {
    pub owner_type: HubOwnerType,
    pub owner_id: String,
    pub topic_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub unread: bool,
    #[serde(default = "default_raw_object")]
    pub metadata: Box<RawValue>,
    #[serde(default)]
    pub msg_count: i64,
    #[serde(default)]
    pub last_message_at: i64,
    #[serde(default)]
    pub change_seq: u64,
    #[serde(default)]
    pub message_change_seq: u64,
    #[serde(default)]
    pub history_reset_seq: u64,
    #[serde(default)]
    pub is_archived: bool,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAvatarDto {
    pub owner_type: HubAvatarOwnerType,
    pub owner_id: String,
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub change_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBootstrapResponse {
    pub hub_epoch: String,
    pub latest_seq: u64,
    #[serde(default)]
    pub owners: Vec<HubOwnerDto>,
    #[serde(default)]
    pub topics: Vec<HubTopicDto>,
    #[serde(default)]
    pub avatars: Vec<HubAvatarDto>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HubChangesQuery {
    #[serde(default, alias = "afterSeq")]
    pub after_seq: u64,
    #[serde(default, alias = "hubEpoch")]
    pub hub_epoch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubChangesResponse {
    pub hub_epoch: String,
    pub latest_seq: u64,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub owners: Vec<HubOwnerDto>,
    #[serde(default)]
    pub topics: Vec<HubTopicDto>,
    #[serde(default)]
    pub avatars: Vec<HubAvatarDto>,
}

// ---------- Topic Messages (Window Slice + Incremental Sync) ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HubTopicMessagesQuery {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default, alias = "beforeOrdinal")]
    pub before_ordinal: Option<i64>,
    #[serde(default, alias = "afterOrdinal")]
    pub after_ordinal: Option<i64>,
    #[serde(default, alias = "aroundMsgId")]
    pub around_msg_id: Option<String>,
    #[serde(default)]
    pub before: Option<usize>,
    #[serde(default)]
    pub after: Option<usize>,
    #[serde(default, alias = "sinceSeq")]
    pub since_seq: Option<u64>,
    #[serde(default, alias = "hubEpoch")]
    pub hub_epoch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTopicMessagesResponse {
    pub hub_epoch: String,
    pub history_reset_seq: u64,
    pub remote_msg_count: i64,
    pub topic_seq: u64,
    #[serde(default)]
    pub range_start: Option<i64>,
    #[serde(default)]
    pub range_end: Option<i64>,
    #[serde(default)]
    pub messages: Vec<Box<RawValue>>,
    #[serde(default)]
    pub deleted_ids: Vec<String>,
    #[serde(default)]
    pub history_reset: bool,
    #[serde(default)]
    pub too_many_changes: bool,
}

// ---------- Bulk Streaming (NDJSON) ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HubBulkMode {
    All,
    Topics,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBulkTopicSelector {
    pub owner_type: HubOwnerType,
    pub owner_id: String,
    pub topic_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBulkMessagesRequest {
    pub mode: HubBulkMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_epoch: Option<String>,
    #[serde(default)]
    pub topics: Vec<HubBulkTopicSelector>,
}

/// Zero-copy borrowed serializer for `topic_start` NDJSON frame.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkTopicStartFrame<'a> {
    #[serde(rename = "type")]
    pub frame_type: &'static str,
    pub owner_type: HubOwnerType,
    pub owner_id: &'a str,
    pub topic_id: &'a str,
    pub incremental: bool,
    pub hub_epoch: &'a str,
    pub history_reset_seq: u64,
    pub remote_msg_count: i64,
    pub topic_seq: u64,
}

/// Zero-copy borrowed serializer for `topic_end` NDJSON frame.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkTopicEndFrame<'a> {
    #[serde(rename = "type")]
    pub frame_type: &'static str,
    pub owner_type: HubOwnerType,
    pub owner_id: &'a str,
    pub topic_id: &'a str,
    pub incremental: bool,
    pub count: usize,
    pub range_start: Option<i64>,
    pub range_end: Option<i64>,
    pub hub_epoch: &'a str,
    pub history_reset_seq: u64,
    pub remote_msg_count: i64,
    pub topic_seq: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deleted_ids: Vec<String>,
}

/// Final wire NDJSON frame emitted directly by CDS `POST /v1/hub/bulk/messages` and
/// streamed zero-reparse through Mobile Hub Gateway Zstd compression to Mobile clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubBulkFrame {
    #[serde(rename_all = "camelCase")]
    TopicStart {
        owner_type: HubOwnerType,
        owner_id: String,
        topic_id: String,
        #[serde(default)]
        incremental: bool,
        hub_epoch: String,
        #[serde(default)]
        history_reset_seq: u64,
        #[serde(default)]
        remote_msg_count: i64,
        #[serde(default)]
        topic_seq: u64,
    },
    Message(HubMessage),
    #[serde(rename_all = "camelCase")]
    TopicEnd {
        owner_type: HubOwnerType,
        owner_id: String,
        topic_id: String,
        #[serde(default)]
        incremental: bool,
        #[serde(default)]
        count: usize,
        #[serde(default)]
        range_start: Option<i64>,
        #[serde(default)]
        range_end: Option<i64>,
        hub_epoch: String,
        #[serde(default)]
        history_reset_seq: u64,
        #[serde(default)]
        remote_msg_count: i64,
        #[serde(default)]
        topic_seq: u64,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        deleted_ids: Vec<String>,
    },
}

// ---------- Mutations & Offline Turn Append ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HubTopicMutateRequest {
    #[serde(rename_all = "camelCase")]
    PatchMessage {
        msg_id: String,
        content: String,
        #[serde(default)]
        updated_at: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    DeleteMessages { msg_ids: Vec<String> },
    #[serde(rename_all = "camelCase")]
    TruncateAfter { anchor_msg_id: String },
    #[serde(rename_all = "camelCase")]
    SetAttachmentHidden {
        msg_id: String,
        hash: String,
        #[serde(default)]
        attachment_order: Option<usize>,
        hidden: bool,
    },
    #[serde(rename_all = "camelCase")]
    DeleteAttachment {
        msg_id: String,
        hash: String,
        #[serde(default)]
        attachment_order: Option<usize>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTopicMutateResponse {
    pub ok: bool,
    /// File-level SHA-256 CAS revision of `history.json` (not a watermark revision).
    pub revision: String,
    pub mutated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTurnAppendRequest {
    #[serde(default)]
    pub base_msg_id: Option<String>,
    pub messages: Vec<HubTurnAppendMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTurnAppendMessage {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub content: String,
    pub timestamp: i64,
    #[serde(default)]
    pub attachments: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssignedOrdinalDto {
    pub msg_id: String,
    pub ordinal: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTurnAppendResponse {
    pub ok: bool,
    pub mutated: bool,
    pub replayed: bool,
    /// File-level SHA-256 CAS revision of `history.json`.
    pub revision: String,
    pub hub_epoch: String,
    pub history_reset_seq: u64,
    pub remote_msg_count: usize,
    pub topic_seq: u64,
    pub assigned_ordinals: Vec<AssignedOrdinalDto>,
}

// ---------- Archived Topics ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubArchivedTopicsQuery {
    #[serde(default, alias = "owner_type")]
    pub owner_type: Option<String>,
    #[serde(default, alias = "owner_id")]
    pub owner_id: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubArchivedTopicsResponse {
    #[serde(default)]
    pub items: Vec<HubTopicDto>,
    #[serde(default)]
    pub total: usize,
}

// ---------- Hub Search ----------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSearchCursor {
    pub before_timestamp: i64,
    pub before_owner_type: String,
    pub before_owner_id: String,
    pub before_topic_id: String,
    pub before_message_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSearchTimeRange {
    #[serde(default, alias = "from")]
    pub start: Option<i64>,
    #[serde(default, alias = "to")]
    pub end: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSearchRequest {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_type: Option<HubOwnerType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_range: Option<HubSearchTimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_time: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<HubSearchCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSearchItem {
    pub msg_id: String,
    pub topic_id: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_name: Option<String>,
    pub timestamp: i64,
    pub topic_title: String,
    pub owner_id: String,
    pub owner_type: HubOwnerType,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSearchResponse {
    #[serde(default)]
    pub items: Vec<HubSearchItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<HubSearchCursor>,
}
