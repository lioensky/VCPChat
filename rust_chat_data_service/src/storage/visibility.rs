//! Single source of truth for CDS Hub visibility rules (delegating to `vcp_hub_contract`).

use std::{collections::HashSet, path::Path};

use serde_json::Value;

use crate::domain::{OwnerType, TopicDefinition};

use vcp_hub_contract::is_sidechat_topic_id;
pub use vcp_hub_contract::HUB_ALLOWED_OWNER_SQL;

#[inline]
pub fn is_hub_allowed_group_mode(mode: &str) -> bool {
    vcp_hub_contract::is_allowed_group_mode_str(mode)
}

#[inline]
pub fn is_hub_allowed_owner(owner_type: OwnerType, owner_mode: &str) -> bool {
    vcp_hub_contract::is_allowed_owner(owner_type.as_str(), Some(owner_mode))
}

pub(crate) fn is_sidechat_topic(topic_id: &str, source_path: &Path) -> bool {
    is_sidechat_topic_id(topic_id)
        || source_path
            .parent()
            .is_some_and(|dir| dir.join("sidechat-child.json").is_file())
}

pub(crate) fn extract_owner_hub_metadata(owner_type: OwnerType, root: &Value) -> (String, String) {
    let Some(object) = root.as_object() else {
        return (String::new(), "{}".to_string());
    };
    let owner_mode = match owner_type {
        OwnerType::Agent => String::new(),
        OwnerType::Group => {
            vcp_hub_contract::normalize_group_mode(object.get("mode").and_then(Value::as_str))
        }
    };

    let mut stripped = object.clone();
    stripped.remove("topics");
    stripped.remove("archivedTopics");
    stripped.remove("topicMarkerMigration");
    stripped.remove("current_topic_id");
    stripped.remove("currentTopicId");

    if owner_type == OwnerType::Agent {
        let missing_system_prompt = match stripped.get("systemPrompt") {
            None | Some(Value::Null) => true,
            Some(Value::String(text)) => text.is_empty(),
            _ => false,
        };
        if missing_system_prompt {
            if let Some(resolved) = resolve_agent_prompt_by_mode(&stripped) {
                stripped.insert("systemPrompt".to_string(), Value::String(resolved));
            }
        }
    }

    let metadata_json =
        serde_json::to_string(&Value::Object(stripped)).unwrap_or_else(|_| "{}".to_string());
    (owner_mode, metadata_json)
}

fn resolve_agent_prompt_by_mode(object: &serde_json::Map<String, Value>) -> Option<String> {
    let mode = object.get("promptMode").and_then(Value::as_str)?;
    if let Some(prompts) = object.get("prompts").and_then(Value::as_object) {
        if let Some(text) = prompts.get(mode).and_then(Value::as_str) {
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    let key = match mode {
        "structured" | "character" => "structuredPrompt",
        "classic" | "custom" => "classicPrompt",
        _ => mode,
    };
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

#[derive(Debug, Clone)]
pub(crate) struct OwnerHubMetadata {
    pub owner_mode: String,
    pub metadata_json: String,
    pub sidechat_topic_ids: HashSet<String>,
    pub archived_topics: Vec<TopicDefinition>,
}
