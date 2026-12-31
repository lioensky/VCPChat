use serde::{Deserialize, Serialize};

use crate::visibility::{is_hub_visible_fields, HashField, LooseString, LooseVec};

use super::{
    hash::{compute_content_hash_bytes, encode_sha256_hex_buf, sha256_hex_buf_str},
    raw_schema::{RawContent, RawDesktopMessage, RawToolCall},
};

const MAX_SAFE_JSON_INTEGER: i64 = 9_007_199_254_740_991;

/// Projected message sent over external `/hub/*` REST, bulk, and live streams.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubMessage {
    pub id: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_agent_id: Option<String>,
    pub is_group_message: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub content: String,
    pub timestamp: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    pub remote_ordinal: i64,
    pub content_hash: String,
    #[serde(default)]
    pub attachments: Vec<HubAttachment>,
    #[serde(default)]
    pub live_references: Vec<HubLiveReference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAttachment {
    pub hash: String,
    pub name: String,
    #[serde(rename = "type")]
    pub mime_type: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub hidden_in_context: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubLiveReference {
    pub name: String,
    pub source_path: String,
    pub live_source: String,
    pub hidden_in_context: bool,
}

/// Sparse contract extension stored in `messages.extra_json` (`NULL` for plain-text messages).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMessageExtra {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<HubAttachment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub live_references: Vec<HubLiveReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_content_override: Option<String>,
}

impl StoredMessageExtra {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.attachments.is_empty()
            && self.live_references.is_empty()
            && self.hub_content_override.is_none()
    }
}

/// Single-pass storage projection extracted from one raw desktop `history.json` message slice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageProjectedMessage {
    pub msg_id: String,
    pub hub_visible: bool,
    pub role: String,
    pub speaker_name: Option<String>,
    pub speaker_agent_id: Option<String>,
    /// Pure desktop content without mobile fallback markers.
    pub raw_content: String,
    pub timestamp: i64,
    pub updated_at: Option<i64>,
    pub finish_reason: Option<String>,
    /// Canonical 32-byte SHA-256 content hash (`Some` iff `hub_visible`).
    pub content_hash: Option<[u8; 32]>,
    /// Serialized [`StoredMessageExtra`] (`None` when hidden or empty).
    pub extra_json: Option<String>,
}

/// Zero-allocation borrowed serializer matching [`HubMessage`]'s exact camelCase wire schema.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubMessageRef<'a> {
    pub id: &'a str,
    pub role: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_agent_id: Option<&'a str>,
    pub is_group_message: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<&'a str>,
    pub content: &'a str,
    pub timestamp: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<&'a str>,
    pub remote_ordinal: i64,
    pub content_hash: &'a str,
    pub attachments: &'a [HubAttachment],
    pub live_references: &'a [HubLiveReference],
}

fn loose_str(opt: Option<LooseString>) -> Option<String> {
    opt.and_then(|v| v.0).filter(|s| !s.is_empty())
}

fn basename(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let last = trimmed.rsplit(['/', '\\', ':']).next()?;
    (!last.is_empty()).then(|| last.to_string())
}

fn first_non_empty_str(candidates: &[Option<&str>]) -> Option<String> {
    candidates
        .iter()
        .copied()
        .flatten()
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

fn collect_tool_names(calls: &[RawToolCall], out: &mut Vec<String>) {
    for call in calls {
        let name = call
            .function
            .as_ref()
            .and_then(|f| f.0.as_ref())
            .and_then(|f| f.name.as_ref().and_then(|n| n.0.as_deref()))
            .or_else(|| call.name.as_ref().and_then(|n| n.0.as_deref()));
        if let Some(name) = name.map(str::trim).filter(|s| !s.is_empty()) {
            if !out.iter().any(|existing| existing == name) {
                out.push(name.to_string());
            }
        }
    }
}

/// Projects a message from raw desktop JSON and SQL fallback columns into a Mobile-ready
/// [`HubMessage`], returning `None` if the shared [`crate::visibility`] predicate marks it hidden.
#[allow(clippy::too_many_arguments)]
pub fn project_message_parts(
    msg_id: &str,
    ordinal: i64,
    role_fallback: &str,
    speaker_name_fallback: Option<&str>,
    speaker_agent_id_fallback: Option<&str>,
    timestamp_fallback: Option<i64>,
    updated_at_fallback: i64,
    metadata_json: &str,
    owner_type: &str,
    owner_id: &str,
) -> Option<HubMessage> {
    let raw: RawDesktopMessage = if metadata_json.trim().is_empty() {
        RawDesktopMessage::default()
    } else {
        serde_json::from_str::<RawDesktopMessage>(metadata_json).unwrap_or_default()
    };

    project_parsed_message(
        raw,
        msg_id,
        ordinal,
        role_fallback,
        speaker_name_fallback,
        speaker_agent_id_fallback,
        timestamp_fallback,
        updated_at_fallback,
        owner_type,
        owner_id,
    )
}

/// Projects a raw desktop JSON message (such as a `/v1/chat/view` `changes[].upsert` payload
/// or an archived `history.json` entry) in a single deserialization pass, binding `ordinal`.
pub fn project_raw_message_json(
    raw_json: &str,
    ordinal: i64,
    owner_type: &str,
    owner_id: &str,
) -> Option<(String, HubMessage)> {
    let raw: RawDesktopMessage = serde_json::from_str(raw_json).ok()?;
    let msg_id = raw
        .id
        .as_ref()
        .and_then(|v| v.0.as_deref())
        .filter(|s| !s.is_empty())?
        .to_string();
    project_parsed_message(
        raw, &msg_id, ordinal, "", None, None, None, 0, owner_type, owner_id,
    )
    .map(|projected| (msg_id, projected))
}

/// Extracts storage columns from a raw desktop `history.json` message slice in a single streaming
/// pass (skipping `_fileManagerData.extractedText`, `imageFrames`, and unknown desktop fields).
///
/// Requires non-empty `id` and `role`, matching CDS history ingest validation.
pub fn project_raw_message_for_storage(
    raw_json: &str,
    owner_type: &str,
    owner_id: &str,
) -> Result<StorageProjectedMessage, String> {
    let raw: RawDesktopMessage =
        serde_json::from_str(raw_json).map_err(|err| format!("invalid message JSON: {err}"))?;
    let msg_id = raw
        .id
        .as_ref()
        .and_then(|v| v.0.as_deref())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "message is missing id".to_string())?
        .to_string();
    let role = raw
        .role
        .as_ref()
        .and_then(|v| v.0.as_deref())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("message {msg_id} is missing role"))?
        .to_string();

    let extracted =
        extract_message_fields(raw, &msg_id, &role, None, None, None, owner_type, owner_id);

    let (content_hash, extra_json) = if extracted.hub_visible {
        let projected_content = extracted
            .hub_content_override
            .as_deref()
            .unwrap_or(&extracted.raw_content);
        let hash_bytes = compute_content_hash_bytes(
            &extracted.id,
            &extracted.role,
            extracted.name.as_deref(),
            extracted.speaker_agent_id.as_deref(),
            projected_content,
            extracted.timestamp,
            &extracted.attachments,
        );
        let extra = StoredMessageExtra {
            attachments: extracted.attachments,
            live_references: extracted.live_references,
            hub_content_override: extracted.hub_content_override,
        };
        let extra_json = if extra.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&extra)
                    .map_err(|err| format!("failed to serialize message extra: {err}"))?,
            )
        };
        (Some(hash_bytes), extra_json)
    } else {
        (None, None)
    };

    Ok(StorageProjectedMessage {
        msg_id: extracted.id,
        hub_visible: extracted.hub_visible,
        role: extracted.role,
        speaker_name: extracted.name,
        speaker_agent_id: extracted.speaker_agent_id,
        raw_content: extracted.raw_content,
        timestamp: extracted.timestamp,
        updated_at: extracted.raw_updated_at,
        finish_reason: extracted.finish_reason,
        content_hash,
        extra_json,
    })
}

/// Serializes a stored SQLite message row directly as compact UTF-8 JSON bytes matching [`HubMessage`].
#[allow(clippy::too_many_arguments)]
pub fn write_hub_message_bytes(
    out: &mut Vec<u8>,
    msg_id: &str,
    role: &str,
    speaker_name: Option<&str>,
    speaker_agent_id: Option<&str>,
    owner_type: &str,
    owner_id: &str,
    raw_content: &str,
    timestamp: i64,
    updated_at: i64,
    finish_reason: Option<&str>,
    remote_ordinal: i64,
    stored_content_hash: Option<&[u8]>,
    extra_json: Option<&str>,
) -> Result<(), serde_json::Error> {
    let extra: StoredMessageExtra = match extra_json.filter(|s| !s.is_empty()) {
        Some(json) => serde_json::from_str(json).unwrap_or_default(),
        None => StoredMessageExtra::default(),
    };
    let is_group_message = owner_type == "group";
    let group_id = is_group_message.then_some(owner_id);
    let effective_speaker_agent_id = is_group_message
        .then_some(speaker_agent_id)
        .flatten()
        .filter(|s| !s.is_empty());
    let effective_name = speaker_name.filter(|s| !s.is_empty());
    let effective_finish_reason = finish_reason.filter(|s| !s.is_empty());
    let content = extra.hub_content_override.as_deref().unwrap_or(raw_content);

    let hash_bytes: [u8; 32] = match stored_content_hash.and_then(|b| <[u8; 32]>::try_from(b).ok())
    {
        Some(bytes) => bytes,
        None => compute_content_hash_bytes(
            msg_id,
            role,
            effective_name,
            effective_speaker_agent_id,
            content,
            timestamp,
            &extra.attachments,
        ),
    };
    let hash_buf = encode_sha256_hex_buf(&hash_bytes);
    let msg_ref = HubMessageRef {
        id: msg_id,
        role,
        name: effective_name,
        speaker_agent_id: effective_speaker_agent_id,
        is_group_message,
        group_id,
        content,
        timestamp,
        updated_at,
        finish_reason: effective_finish_reason,
        remote_ordinal,
        content_hash: sha256_hex_buf_str(&hash_buf),
        attachments: &extra.attachments,
        live_references: &extra.live_references,
    };
    serde_json::to_writer(out, &msg_ref)
}

/// Serializes a stored SQLite message row directly into compact JSON matching [`HubMessage`].
#[allow(clippy::too_many_arguments)]
pub fn write_hub_message_json(
    out: &mut String,
    msg_id: &str,
    role: &str,
    speaker_name: Option<&str>,
    speaker_agent_id: Option<&str>,
    owner_type: &str,
    owner_id: &str,
    raw_content: &str,
    timestamp: i64,
    updated_at: i64,
    finish_reason: Option<&str>,
    remote_ordinal: i64,
    stored_content_hash: Option<&[u8]>,
    extra_json: Option<&str>,
) -> Result<(), serde_json::Error> {
    let mut buf = Vec::with_capacity(raw_content.len().saturating_add(256));
    write_hub_message_bytes(
        &mut buf,
        msg_id,
        role,
        speaker_name,
        speaker_agent_id,
        owner_type,
        owner_id,
        raw_content,
        timestamp,
        updated_at,
        finish_reason,
        remote_ordinal,
        stored_content_hash,
        extra_json,
    )?;
    out.push_str(std::str::from_utf8(&buf).expect("serde_json produces valid UTF-8"));
    Ok(())
}

struct ExtractedMessage {
    id: String,
    hub_visible: bool,
    role: String,
    name: Option<String>,
    speaker_agent_id: Option<String>,
    is_group_message: bool,
    group_id: Option<String>,
    raw_content: String,
    hub_content_override: Option<String>,
    timestamp: i64,
    raw_updated_at: Option<i64>,
    finish_reason: Option<String>,
    attachments: Vec<HubAttachment>,
    live_references: Vec<HubLiveReference>,
}

#[allow(clippy::too_many_arguments)]
fn extract_message_fields(
    raw: RawDesktopMessage,
    msg_id: &str,
    role_fallback: &str,
    speaker_name_fallback: Option<&str>,
    speaker_agent_id_fallback: Option<&str>,
    timestamp_fallback: Option<i64>,
    owner_type: &str,
    owner_id: &str,
) -> ExtractedMessage {
    let hub_visible = is_hub_visible_fields(
        raw.role.as_ref().and_then(|r| r.0.as_deref()),
        role_fallback,
        raw.status.as_ref().and_then(|s| s.0.as_deref()),
        raw.deleted_at.as_ref().is_some_and(|d| d.0),
        raw.is_thinking.as_ref().is_some_and(|b| b.0),
        raw.kind.as_ref().and_then(|k| k.0.as_deref()),
        raw.context_compaction.as_ref(),
    );

    let role = loose_str(raw.role)
        .or_else(|| (!role_fallback.is_empty()).then(|| role_fallback.to_string()))
        .unwrap_or_else(|| "assistant".to_string());

    let mut attachments: Vec<HubAttachment> = Vec::new();
    let mut live_references: Vec<HubLiveReference> = Vec::new();
    let mut degraded_legacy_markers: Vec<String> = Vec::new();

    if hub_visible {
        if let Some(LooseVec(raw_attachments)) = raw.attachments {
            for att in raw_attachments {
                let nested = att.file_manager_data.and_then(|o| o.0);
                let nested_ref = nested.as_deref();

                let is_live = att.is_live_reference.as_ref().is_some_and(|b| b.0)
                    || nested_ref
                        .and_then(|n| n.is_live_reference.as_ref())
                        .is_some_and(|b| b.0);
                let hidden_in_context = att.hidden_in_context.as_ref().is_some_and(|b| b.0)
                    || nested_ref
                        .and_then(|n| n.hidden_in_context.as_ref())
                        .is_some_and(|b| b.0);

                if is_live {
                    let ws_ref = att
                        .workspace_ref
                        .as_ref()
                        .and_then(|o| o.0.as_ref())
                        .or_else(|| {
                            nested_ref
                                .and_then(|n| n.workspace_ref.as_ref().and_then(|o| o.0.as_ref()))
                        });
                    let ws_alias = ws_ref
                        .and_then(|w| w.alias.as_ref())
                        .and_then(|s| s.0.as_deref())
                        .filter(|s| !s.is_empty());
                    let ws_rel = ws_ref
                        .and_then(|w| w.rel_path.as_ref())
                        .and_then(|s| s.0.as_deref())
                        .filter(|s| !s.is_empty());

                    let raw_live_source = loose_str(att.live_source).or_else(|| {
                        nested_ref
                            .and_then(|n| n.live_source.as_ref().and_then(|s| s.0.clone()))
                            .filter(|s| !s.is_empty())
                    });
                    let live_source =
                        if raw_live_source.as_deref() == Some("workspace") || ws_ref.is_some() {
                            "workspace".to_string()
                        } else if raw_live_source.as_deref() == Some("external") {
                            "external".to_string()
                        } else {
                            "note".to_string()
                        };

                    let fallback_source_path = || {
                        first_non_empty_str(&[
                            att.source_path.as_ref().and_then(|s| s.0.as_deref()),
                            nested_ref
                                .and_then(|n| n.source_path.as_ref().and_then(|s| s.0.as_deref())),
                            att.internal_path.as_ref().and_then(|s| s.0.as_deref()),
                            nested_ref.and_then(|n| {
                                n.internal_path.as_ref().and_then(|s| s.0.as_deref())
                            }),
                            att.src.as_ref().and_then(|s| s.0.as_deref()),
                            nested_ref.and_then(|n| n.src.as_ref().and_then(|s| s.0.as_deref())),
                            att.name.as_ref().and_then(|s| s.0.as_deref()),
                            nested_ref.and_then(|n| n.name.as_ref().and_then(|s| s.0.as_deref())),
                        ])
                        .unwrap_or_default()
                    };

                    let source_path = if live_source == "workspace" {
                        if let (Some(alias), Some(rel)) = (ws_alias, ws_rel) {
                            format!("{alias}:{rel}")
                        } else {
                            fallback_source_path()
                        }
                    } else {
                        fallback_source_path()
                    };

                    let name = first_non_empty_str(&[
                        att.name.as_ref().and_then(|s| s.0.as_deref()),
                        nested_ref.and_then(|n| n.name.as_ref().and_then(|s| s.0.as_deref())),
                    ])
                    .or_else(|| basename(&source_path))
                    .unwrap_or_else(|| "unnamed".to_string());

                    live_references.push(HubLiveReference {
                        name,
                        source_path,
                        live_source,
                        hidden_in_context,
                    });
                    continue;
                }

                let nested_hash = nested_ref.map(|n| &n.hash).unwrap_or(&HashField::Missing);
                let resolved_hash = match (&att.hash, nested_hash) {
                    (HashField::Valid(a), HashField::Valid(b)) if a == b => Some(a.clone()),
                    (HashField::Valid(_), HashField::Valid(_)) => None,
                    (HashField::Valid(h), _) | (_, HashField::Valid(h)) => Some(h.clone()),
                    _ => None,
                };

                if let Some(hash) = resolved_hash {
                    let name = first_non_empty_str(&[
                        att.name.as_ref().and_then(|s| s.0.as_deref()),
                        nested_ref.and_then(|n| n.name.as_ref().and_then(|s| s.0.as_deref())),
                    ])
                    .unwrap_or_else(|| "unnamed".to_string());
                    let mime_type = first_non_empty_str(&[
                        att.mime_type.as_ref().and_then(|s| s.0.as_deref()),
                        nested_ref.and_then(|n| n.mime_type.as_ref().and_then(|s| s.0.as_deref())),
                    ])
                    .unwrap_or_default();
                    let size = att
                        .size
                        .and_then(|s| s.0)
                        .or_else(|| nested_ref.and_then(|n| n.size.as_ref().and_then(|s| s.0)))
                        .unwrap_or(0);
                    let created_at = att.created_at.and_then(|c| c.0).or_else(|| {
                        nested_ref.and_then(|n| n.created_at.as_ref().and_then(|c| c.0))
                    });

                    attachments.push(HubAttachment {
                        hash,
                        name,
                        mime_type,
                        size,
                        created_at,
                        hidden_in_context,
                    });
                } else {
                    let fallback_name = first_non_empty_str(&[
                        att.name.as_ref().and_then(|s| s.0.as_deref()),
                        nested_ref.and_then(|n| n.name.as_ref().and_then(|s| s.0.as_deref())),
                    ])
                    .or_else(|| {
                        first_non_empty_str(&[
                            att.src.as_ref().and_then(|s| s.0.as_deref()),
                            nested_ref.and_then(|n| {
                                n.internal_path.as_ref().and_then(|s| s.0.as_deref())
                            }),
                        ])
                        .and_then(|p| basename(&p))
                    })
                    .unwrap_or_else(|| "未知附件".to_string());
                    degraded_legacy_markers.push(format!("[桌面附件：{fallback_name}]"));
                }
            }
        }
    }

    let (raw_content, had_non_text) = match raw.content {
        RawContent::Empty => (String::new(), false),
        RawContent::Text(t) => (t, false),
        RawContent::Parts { text, had_non_text } => (text, had_non_text),
    };

    let mut hub_content_override: Option<String> = None;
    if hub_visible {
        if raw_content.is_empty()
            && had_non_text
            && attachments.is_empty()
            && live_references.is_empty()
            && degraded_legacy_markers.is_empty()
        {
            hub_content_override = Some("[多模态内容]".to_string());
        }

        if !degraded_legacy_markers.is_empty() {
            let mut merged = hub_content_override
                .take()
                .unwrap_or_else(|| raw_content.clone());
            for marker in degraded_legacy_markers {
                if !merged.is_empty() {
                    merged.push('\n');
                }
                merged.push_str(&marker);
            }
            hub_content_override = Some(merged);
        }

        let effective_trimmed_empty = hub_content_override
            .as_deref()
            .unwrap_or(&raw_content)
            .trim()
            .is_empty();
        if effective_trimmed_empty {
            let mut tool_names: Vec<String> = Vec::new();
            if let Some(LooseVec(calls)) = raw.tool_calls {
                collect_tool_names(&calls, &mut tool_names);
            }
            if let Some(LooseVec(segments)) = raw.assistant_segments {
                for segment in segments {
                    if let Some(LooseVec(calls)) = segment.tool_calls {
                        collect_tool_names(&calls, &mut tool_names);
                    }
                }
            }
            if !tool_names.is_empty() {
                hub_content_override = Some(format!("[桌面工具调用：{}]", tool_names.join(", ")));
            }
        }
    }

    let is_group_message = owner_type == "group";
    let group_id = is_group_message.then(|| owner_id.to_string());
    let id = (!msg_id.is_empty())
        .then(|| msg_id.to_string())
        .or_else(|| loose_str(raw.id))
        .unwrap_or_default();
    let name = loose_str(raw.name)
        .or_else(|| loose_str(raw.speaker_name))
        .or_else(|| {
            speaker_name_fallback
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
    let speaker_agent_id = if is_group_message {
        loose_str(raw.agent_id)
            .or_else(|| loose_str(raw.agent_id_upper))
            .or_else(|| {
                speaker_agent_id_fallback
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
    } else {
        None
    };

    let timestamp = timestamp_fallback
        .or_else(|| {
            raw.timestamp
                .and_then(|t| t.0)
                .filter(|value| (0..=MAX_SAFE_JSON_INTEGER).contains(value))
        })
        .unwrap_or(0);
    let raw_updated_at = raw
        .updated_at
        .and_then(|u| u.0)
        .filter(|value| (0..=MAX_SAFE_JSON_INTEGER).contains(value));
    let finish_reason = loose_str(raw.finish_reason);

    ExtractedMessage {
        id,
        hub_visible,
        role,
        name,
        speaker_agent_id,
        is_group_message,
        group_id,
        raw_content,
        hub_content_override,
        timestamp,
        raw_updated_at,
        finish_reason,
        attachments,
        live_references,
    }
}

#[allow(clippy::too_many_arguments)]
fn project_parsed_message(
    raw: RawDesktopMessage,
    msg_id: &str,
    ordinal: i64,
    role_fallback: &str,
    speaker_name_fallback: Option<&str>,
    speaker_agent_id_fallback: Option<&str>,
    timestamp_fallback: Option<i64>,
    updated_at_fallback: i64,
    owner_type: &str,
    owner_id: &str,
) -> Option<HubMessage> {
    let extracted = extract_message_fields(
        raw,
        msg_id,
        role_fallback,
        speaker_name_fallback,
        speaker_agent_id_fallback,
        timestamp_fallback,
        owner_type,
        owner_id,
    );
    if !extracted.hub_visible {
        return None;
    }

    let content = extracted
        .hub_content_override
        .unwrap_or(extracted.raw_content);
    let updated_at = if updated_at_fallback > 0 {
        updated_at_fallback
    } else {
        extracted.raw_updated_at.unwrap_or(extracted.timestamp)
    };
    let hash_bytes = compute_content_hash_bytes(
        &extracted.id,
        &extracted.role,
        extracted.name.as_deref(),
        extracted.speaker_agent_id.as_deref(),
        &content,
        extracted.timestamp,
        &extracted.attachments,
    );
    let hash_buf = encode_sha256_hex_buf(&hash_bytes);

    Some(HubMessage {
        id: extracted.id,
        role: extracted.role,
        name: extracted.name,
        speaker_agent_id: extracted.speaker_agent_id,
        is_group_message: extracted.is_group_message,
        group_id: extracted.group_id,
        content,
        timestamp: extracted.timestamp,
        updated_at,
        finish_reason: extracted.finish_reason,
        remote_ordinal: ordinal,
        content_hash: sha256_hex_buf_str(&hash_buf).to_string(),
        attachments: extracted.attachments,
        live_references: extracted.live_references,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projector::hash::compute_content_hash;
    use sha2::{Digest, Sha256};

    fn project_meta(metadata_json: &str, owner_type: &str, owner_id: &str) -> Option<HubMessage> {
        project_message_parts(
            "m1",
            7,
            "assistant",
            None,
            None,
            Some(1_700_000_000_000),
            1_700_000_000_100,
            metadata_json,
            owner_type,
            owner_id,
        )
    }

    #[test]
    fn filters_tombstones_and_normalizes_multimodal_and_group_speaker() {
        assert!(project_meta(r#"{"status":"removed","content":"x"}"#, "agent", "a1").is_none());
        assert!(project_meta(r#"{"deletedAt":123,"content":"x"}"#, "agent", "a1").is_none());
        assert!(
            project_meta(r#"{"deletedAt":"2026-01-01","content":"x"}"#, "agent", "a1").is_none()
        );
        assert!(project_meta(r#"{"deletedAt":false,"content":"ok"}"#, "agent", "a1").is_some());
        assert!(project_meta(r#"{"deletedAt":0,"content":"ok"}"#, "agent", "a1").is_some());
        assert!(project_meta(r#"{"deletedAt":"","content":"ok"}"#, "agent", "a1").is_some());
        assert!(project_meta(
            r#"{"role":"user","content":"summary","contextCompaction":{"kind":"vchat-context-checkpoint","version":1}}"#,
            "agent",
            "a1"
        )
        .is_none());

        let arr_text = project_meta(
            r#"{"content":[{"type":"text","text":"line 1"},{"type":"output_text","text":"line 2"}]}"#,
            "agent",
            "a1",
        )
        .unwrap();
        assert_eq!(arr_text.content, "line 1\nline 2");

        let group = project_meta(
            r#"{"role":"assistant","speakerName":"Nova","agentID":"agent_nova","content":"hi"}"#,
            "group",
            "group_1",
        )
        .unwrap();
        assert_eq!(group.speaker_agent_id.as_deref(), Some("agent_nova"));
        assert!(group.is_group_message);
    }

    #[test]
    fn attachments_cas_live_references_and_content_hash_stability() {
        let valid_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let json = format!(
            r#"{{
                "role":"user",
                "content":"check files",
                "attachments":[
                    {{"hash":"   ","name":"report.pdf","type":"application/pdf","size":4096,"hiddenInContext":true,"_fileManagerData":{{"hash":"{}","createdAt":1700000000001}}}},
                    {{"name":"main.rs","isLiveReference":true,"_fileManagerData":{{"liveSource":"workspace","workspaceRef":{{"alias":"proj","relPath":"src/main.rs"}}}}}},
                    {{"name":"legacy_no_hash.zip","type":"application/zip"}}
                ]
            }}"#,
            valid_hash.to_uppercase()
        );
        let projected = project_meta(&json, "agent", "a1").unwrap();
        assert_eq!(
            projected.content,
            "check files\n[桌面附件：legacy_no_hash.zip]"
        );
        assert_eq!(projected.attachments.len(), 1);
        assert_eq!(projected.attachments[0].hash, valid_hash);
        assert_eq!(projected.live_references.len(), 1);
        assert_eq!(projected.live_references[0].source_path, "proj:src/main.rs");

        let hash = "a".repeat(64);
        let bad_top = format!(
            r#"{{"role":"user","content":"hi","attachments":[{{"hash":"not-hex","name":"a.txt","_fileManagerData":{{"hash":"{hash}"}}}}]}}"#
        );
        assert_eq!(
            project_meta(&bad_top, "agent", "a1").unwrap().attachments[0].hash,
            hash
        );
        let dup = format!(
            r#"{{"role":"user","content":"hi","attachments":[{{"hash":"{hash}","name":"a.txt"}},{{"hash":"{hash}","name":"a2.txt"}}]}}"#
        );
        let a = format!(
            r#"{{"role":"user","content":"hi","attachments":[{{"hash":"{hash}","name":"a.txt","hiddenInContext":false}}]}}"#
        );
        let b = format!(
            r#"{{"role":"user","content":"hi","attachments":[{{"hash":"{hash}","name":"b.txt","hiddenInContext":true}}]}}"#
        );
        assert_eq!(
            project_meta(&a, "agent", "a1").unwrap().content_hash,
            project_meta(&dup, "agent", "a1").unwrap().content_hash
        );
        assert_eq!(
            project_meta(&a, "agent", "a1").unwrap().content_hash,
            project_meta(&b, "agent", "a1").unwrap().content_hash
        );

        let h_hi = "f".repeat(64);
        let h_lo = "0".repeat(64);
        let atts = vec![
            HubAttachment {
                hash: h_hi.clone(),
                name: "z.png".to_string(),
                mime_type: "image/png".to_string(),
                size: 10,
                created_at: None,
                hidden_in_context: false,
            },
            HubAttachment {
                hash: h_lo.clone(),
                name: "a.png".to_string(),
                mime_type: "image/png".to_string(),
                size: 20,
                created_at: None,
                hidden_in_context: true,
            },
        ];
        let actual = compute_content_hash(
            "m_42",
            "assistant",
            Some("Nova \"AI\""),
            Some("agent_nova"),
            "line1\n中文",
            1_700_000_000_123,
            &atts,
        );
        let expected_json = serde_json::json!({
            "agentId": "agent_nova",
            "attachmentHashes": [h_lo, h_hi],
            "content": "line1\n中文",
            "id": "m_42",
            "name": "Nova \"AI\"",
            "role": "assistant",
            "timestamp": 1_700_000_000_123_i64,
        })
        .to_string();
        assert_eq!(
            actual,
            hex::encode(Sha256::digest(expected_json.as_bytes()))
        );
    }

    #[test]
    fn storage_projection_and_borrowed_writer_match_wire_hub_message_byte_for_byte() {
        let valid_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let samples = [
            // Plain text + unknown desktop PR fields (extra_json must be None)
            (
                "agent",
                "a1",
                r#"{"id":"m1","role":"user","content":"pure text","timestamp":100,"updatedAt":105,"customPrField":{"big":true}}"#,
                "pure text",
                true,
            ),
            // Group message + CAS attachment + live reference + degraded legacy attachment
            (
                "group",
                "g1",
                &format!(
                    r#"{{"id":"m2","role":"assistant","name":"Nova","agentId":"ag_nova","content":"check","timestamp":200,"updatedAt":210,"finishReason":"completed","attachments":[{{"hash":"{valid_hash}","name":"a.png","type":"image/png","size":42,"_fileManagerData":{{"extractedText":"HUGE_SKIPPED"}}}},{{"name":"main.rs","isLiveReference":true,"liveSource":"workspace","workspaceRef":{{"alias":"ws","relPath":"src/lib.rs"}}}},{{"name":"old.zip"}}]}}"#
                ),
                "check",
                false,
            ),
            // Multimodal non-text empty fallback -> raw_content stays empty, override carries marker
            (
                "agent",
                "a1",
                r#"{"id":"m3","role":"user","content":[{"type":"image_url","image_url":{"url":"data:..."}}],"timestamp":300,"updatedAt":300}"#,
                "",
                false,
            ),
            // Pure tool call fallback -> raw_content stays empty, override carries tool summary
            (
                "agent",
                "a1",
                r#"{"id":"m4","role":"assistant","content":"","tool_calls":[{"function":{"name":"DeepMemo"}}],"timestamp":400,"updatedAt":400}"#,
                "",
                false,
            ),
        ];

        for (idx, (owner_type, owner_id, raw_json, expected_pure_content, expect_null_extra)) in
            samples.into_iter().enumerate()
        {
            let ordinal = idx as i64;
            let (_, expected_msg) =
                project_raw_message_json(raw_json, ordinal, owner_type, owner_id)
                    .expect("wire projection");
            let expected_wire = serde_json::to_string(&expected_msg).expect("serialize wire");

            let stored =
                project_raw_message_for_storage(raw_json, owner_type, owner_id).expect("storage");
            assert!(stored.hub_visible);
            assert_eq!(stored.raw_content, expected_pure_content);
            assert_eq!(stored.extra_json.is_none(), expect_null_extra);

            let mut out = Vec::new();
            write_hub_message_bytes(
                &mut out,
                &stored.msg_id,
                &stored.role,
                stored.speaker_name.as_deref(),
                stored.speaker_agent_id.as_deref(),
                owner_type,
                owner_id,
                &stored.raw_content,
                stored.timestamp,
                stored.updated_at.unwrap_or(stored.timestamp),
                stored.finish_reason.as_deref(),
                ordinal,
                stored.content_hash.as_ref().map(|h| h.as_slice()),
                stored.extra_json.as_deref(),
            )
            .expect("write borrowed hub message");
            let actual_wire = String::from_utf8(out).expect("utf8");
            assert_eq!(actual_wire, expected_wire);
        }
    }
}
