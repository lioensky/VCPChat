//! Shared zero-IO contract between `vcp_chat_data_service` (CDS) and `vcp_mobile_hub` (Gateway).
//!
//! Single source of truth for:
//! - Group mode whitelist & sidechat detection
//! - Path / URL segment & SHA-256 hex validation
//! - Zero-DOM raw desktop message Hub visibility predicate
//! - Desktop-to-Mobile message projection & canonical SHA-256 content hash
//! - Unified `/v1/hub/*` wire DTOs and incremental watermark validation rules

pub mod dto;
pub mod projector;
pub mod rules;
pub mod visibility;

pub use dto::*;
pub use projector::{
    compute_content_hash, compute_content_hash_bytes, encode_sha256_hex_buf, project_message_parts,
    project_raw_message_for_storage, project_raw_message_json, sha256_hex_buf_str,
    write_hub_message_bytes, write_hub_message_json, HubAttachment, HubLiveReference, HubMessage,
    HubMessageRef, StorageProjectedMessage, StoredMessageExtra,
};
pub use rules::*;
pub use visibility::*;
