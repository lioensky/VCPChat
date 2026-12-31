//! ChatCore-specific (`/v1/chat/*`) wire DTOs consumed by the gateway.
//! All `/v1/hub/*` wire DTOs come directly from `vcp_hub_contract::dto`.

use serde::{de::IgnoredAny, Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use vcp_hub_contract::dto::HubTopicKey;

// ---------- ChatCore Attachments & Chat Control Wire DTOs ----------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdsAttachmentUploadResponse {
    pub ok: bool,
    pub existing: bool,
    pub text_extraction: String,
    pub attachment: CdsUploadedAttachment,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdsUploadedAttachment {
    #[serde(rename = "type")]
    pub mime_type: String,
    pub name: String,
    pub size: u64,
    #[serde(rename = "_fileManagerData")]
    pub file_manager_data: CdsFileManagerData,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdsFileManagerData {
    pub hash: String,
    pub internal_file_name: String,
    #[serde(default)]
    pub created_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdsChatSubmitResponse {
    pub ok: bool,
    #[serde(default, alias = "entryId")]
    pub id: Option<String>,
    #[serde(default, alias = "message_id")]
    pub message_id: Option<String>,
    #[serde(default)]
    pub replayed: bool,
    #[serde(default)]
    pub queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_epoch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_reset_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_msg_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question_ordinal: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdsChatStopResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
}

// ---------- ChatCore `/v1/chat/view` (`Scope::LiveAll`) Wire DTOs ----------

#[derive(Debug, Deserialize)]
pub(crate) struct ViewFrame {
    #[serde(default)]
    pub reset: bool,
    #[serde(default)]
    pub changes: Vec<CdsViewChange>,
    #[serde(default)]
    pub queues: Vec<CdsViewQueue>,
    #[serde(default)]
    pub turns: Vec<CdsViewTurn>,
    #[serde(default)]
    pub activity: Option<Vec<CdsViewActivity>>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CdsViewChange {
    #[serde(default)]
    pub topic: Option<HubTopicKey>,
    #[serde(default)]
    pub upsert: Option<Box<RawValue>>,
    #[serde(default)]
    pub ordinal: Option<i64>,
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CdsViewQueue {
    pub topic: HubTopicKey,
    #[serde(default)]
    pub round: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CdsViewTurn {
    pub id: String,
    #[serde(default)]
    pub gone: bool,
    #[serde(default)]
    pub topic: Option<HubTopicKey>,
    #[serde(default)]
    pub entry_id: Option<String>,
    #[serde(default)]
    pub question_id: Option<String>,
    #[serde(default)]
    pub speaker: Option<String>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub append: Vec<CdsViewAppend>,
    #[serde(default)]
    pub hub_epoch: Option<String>,
    #[serde(default)]
    pub history_reset_seq: Option<u64>,
    #[serde(default)]
    pub topic_seq: Option<u64>,
    #[serde(default)]
    pub remote_msg_count: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CdsViewAppend {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub calls: Option<IgnoredAny>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CdsViewActivity {
    pub topic: HubTopicKey,
    #[serde(default)]
    pub speaker: Option<String>,
    pub phase: String,
}
