use std::{fmt, path::PathBuf, str::FromStr};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use vcp_hub_contract::{HubAvatarOwnerType, HubOwnerType};

use crate::error::ServiceError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerType {
    Agent,
    Group,
}

impl OwnerType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Group => "group",
        }
    }
}

impl fmt::Display for OwnerType {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for OwnerType {
    type Err = ServiceError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "agent" => Ok(Self::Agent),
            "group" => Ok(Self::Group),
            _ => Err(ServiceError::InvalidRequest(format!(
                "unsupported owner type: {value}"
            ))),
        }
    }
}

impl From<OwnerType> for HubOwnerType {
    fn from(value: OwnerType) -> Self {
        match value {
            OwnerType::Agent => Self::Agent,
            OwnerType::Group => Self::Group,
        }
    }
}

impl From<HubOwnerType> for OwnerType {
    fn from(value: HubOwnerType) -> Self {
        match value {
            HubOwnerType::Agent => Self::Agent,
            HubOwnerType::Group => Self::Group,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AvatarOwnerType {
    Agent,
    Group,
    User,
}

impl AvatarOwnerType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Group => "group",
            Self::User => "user",
        }
    }

    pub const fn owner_type(self) -> Option<OwnerType> {
        match self {
            Self::Agent => Some(OwnerType::Agent),
            Self::Group => Some(OwnerType::Group),
            Self::User => None,
        }
    }
}

impl fmt::Display for AvatarOwnerType {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for AvatarOwnerType {
    type Err = ServiceError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "agent" => Ok(Self::Agent),
            "group" => Ok(Self::Group),
            "user" => Ok(Self::User),
            _ => Err(ServiceError::InvalidRequest(format!(
                "unsupported avatar owner type: {value}"
            ))),
        }
    }
}

impl From<AvatarOwnerType> for HubAvatarOwnerType {
    fn from(value: AvatarOwnerType) -> Self {
        match value {
            AvatarOwnerType::Agent => Self::Agent,
            AvatarOwnerType::Group => Self::Group,
            AvatarOwnerType::User => Self::User,
        }
    }
}

impl From<HubAvatarOwnerType> for AvatarOwnerType {
    fn from(value: HubAvatarOwnerType) -> Self {
        match value {
            HubAvatarOwnerType::Agent => Self::Agent,
            HubAvatarOwnerType::Group => Self::Group,
            HubAvatarOwnerType::User => Self::User,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarKey {
    pub owner_type: AvatarOwnerType,
    pub owner_id: String,
}

impl AvatarKey {
    pub fn wire_id(&self) -> String {
        format!("{}:{}", self.owner_type.as_str(), self.owner_id)
    }

    pub fn from_wire_id(value: &str) -> Result<Self, ServiceError> {
        let (owner_type, owner_id) = value.split_once(':').ok_or_else(|| {
            ServiceError::InvalidRequest("avatar id must be '<ownerType>:<ownerId>'".to_string())
        })?;
        let owner_type = owner_type.parse::<AvatarOwnerType>()?;
        match owner_type {
            AvatarOwnerType::User => {
                if owner_id != "user_avatar" {
                    return Err(ServiceError::InvalidRequest(
                        "user avatar owner id must be user_avatar".to_string(),
                    ));
                }
            }
            AvatarOwnerType::Agent | AvatarOwnerType::Group => {
                if !vcp_hub_contract::is_valid_hub_segment(owner_id) {
                    return Err(ServiceError::InvalidRequest(
                        "invalid avatar owner id".to_string(),
                    ));
                }
            }
        }
        Ok(Self {
            owner_type,
            owner_id: owner_id.to_string(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerKey {
    pub owner_type: OwnerType,
    pub owner_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicKey {
    pub owner_type: OwnerType,
    pub owner_id: String,
    pub topic_id: String,
}

#[derive(Debug, Clone)]
pub struct OwnerRecord {
    pub key: OwnerKey,
    pub display_name: String,
    pub config_path: PathBuf,
    pub topics: Vec<TopicDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDefinition {
    pub topic_id: String,
    pub display_name: Option<String>,
    pub created_at: Option<i64>,
    pub metadata: Value,
}

#[derive(Debug, Clone)]
pub struct TopicSource {
    pub key: TopicKey,
    pub source_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct TopicSourceFingerprint {
    pub topic_row_id: i64,
    pub source_mtime_ns: i64,
    pub source_size: i64,
    pub source_hash: Option<[u8; 32]>,
}

#[derive(Debug, Clone)]
pub struct ExistingMessageSnapshot {
    pub msg_id: String,
    pub hub_visible: bool,
    pub raw_hash: [u8; 32],
}

#[derive(Debug, Clone)]
pub enum PreparedIngestMessage<'a> {
    /// Raw JSON slice matched an active SQLite row's 32-byte `raw_hash` (zero JSON parse).
    Reused {
        msg_id: String,
        ordinal: i64,
        raw_hash: [u8; 32],
        raw_json: &'a str,
        hub_visible: bool,
    },
    /// New or changed raw JSON slice extracted in a single streaming pass.
    Projected {
        ordinal: i64,
        raw_hash: [u8; 32],
        projected: vcp_hub_contract::StorageProjectedMessage,
    },
}

impl<'a> PreparedIngestMessage<'a> {
    #[inline]
    pub fn msg_id(&self) -> &str {
        match self {
            Self::Reused { msg_id, .. } => msg_id,
            Self::Projected { projected, .. } => &projected.msg_id,
        }
    }

    #[inline]
    pub fn hub_visible(&self) -> bool {
        match self {
            Self::Reused { hub_visible, .. } => *hub_visible,
            Self::Projected { projected, .. } => projected.hub_visible,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageView {
    pub row_id: i64,
    #[serde(skip_serializing)]
    pub topic_row_id: i64,
    pub owner_type: OwnerType,
    pub owner_id: String,
    pub topic_id: String,
    pub msg_id: String,
    pub ordinal: i64,
    pub role: String,
    pub speaker_name: Option<String>,
    pub speaker_agent_id: Option<String>,
    #[serde(rename = "contentRaw")]
    pub content: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryWindow {
    pub owner_type: OwnerType,
    pub owner_id: String,
    pub topic_id: String,
    pub topic_name: Option<String>,
    pub start_ordinal: i64,
    pub end_ordinal: i64,
    pub score: f32,
    pub messages: Vec<MessageView>,
}
