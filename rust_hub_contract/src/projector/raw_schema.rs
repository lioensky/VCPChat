use std::fmt;

use serde::{
    de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor},
    Deserialize,
};

use crate::visibility::{
    HashField, LooseBool, LooseI64, LooseObject, LooseString, LooseU64, LooseVec,
    RawContextCompaction, RawDeletedAt,
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawDesktopMessage {
    #[serde(default)]
    pub id: Option<LooseString>,
    #[serde(default)]
    pub role: Option<LooseString>,
    #[serde(default)]
    pub name: Option<LooseString>,
    #[serde(default)]
    pub speaker_name: Option<LooseString>,
    #[serde(default)]
    pub agent_id: Option<LooseString>,
    #[serde(default, rename = "agentID")]
    pub agent_id_upper: Option<LooseString>,
    #[serde(default)]
    pub status: Option<LooseString>,
    #[serde(default)]
    pub kind: Option<LooseString>,
    #[serde(default)]
    pub deleted_at: Option<RawDeletedAt>,
    #[serde(default)]
    pub is_thinking: Option<LooseBool>,
    #[serde(default)]
    pub context_compaction: Option<RawContextCompaction>,
    #[serde(default)]
    pub content: RawContent,
    #[serde(default)]
    pub timestamp: Option<LooseI64>,
    #[serde(default)]
    pub updated_at: Option<LooseI64>,
    #[serde(default)]
    pub finish_reason: Option<LooseString>,
    #[serde(default)]
    pub attachments: Option<LooseVec<RawAttachment>>,
    #[serde(default, rename = "tool_calls")]
    pub tool_calls: Option<LooseVec<RawToolCall>>,
    #[serde(default)]
    pub assistant_segments: Option<LooseVec<RawAssistantSegment>>,
}

#[derive(Default)]
pub(super) enum RawContent {
    #[default]
    Empty,
    Text(String),
    Parts {
        text: String,
        had_non_text: bool,
    },
}

struct RawContentPart {
    part_type: Option<String>,
    text: Option<String>,
    is_text_like: bool,
}

impl<'de> Deserialize<'de> for RawContentPart {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RawContentPart;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("content part")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: Some("text".to_string()),
                    text: Some(v.to_string()),
                    is_text_like: true,
                })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut part_type = None;
                let mut text = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "type" => part_type = map.next_value::<LooseString>()?.0,
                        "text" => text = map.next_value::<LooseString>()?.0,
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                let is_text_like = matches!(part_type.as_deref(), Some("text" | "output_text"))
                    || (part_type.is_none() && text.is_some());
                Ok(RawContentPart {
                    part_type,
                    text,
                    is_text_like,
                })
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(RawContentPart {
                    part_type: None,
                    text: None,
                    is_text_like: false,
                })
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for RawContent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RawContent;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("message content")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(RawContent::Text(v.to_string()))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(RawContent::Text(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut chunks: Vec<String> = Vec::new();
                let mut had_non_text = false;
                while let Some(part) = seq.next_element::<RawContentPart>()? {
                    if part.is_text_like {
                        if let Some(text) = part.text {
                            if !text.is_empty() {
                                chunks.push(text);
                            }
                        }
                    } else if part.part_type.is_some() || part.text.is_none() {
                        had_non_text = true;
                    }
                }
                Ok(RawContent::Parts {
                    text: chunks.join("\n"),
                    had_non_text,
                })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut text = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "text" {
                        text = map.next_value::<LooseString>()?.0;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(match text {
                    Some(t) => RawContent::Text(t),
                    None => RawContent::Empty,
                })
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(RawContent::Empty)
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawWorkspaceRef {
    #[serde(default)]
    pub alias: Option<LooseString>,
    #[serde(default)]
    pub rel_path: Option<LooseString>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawAttachmentFields {
    #[serde(default)]
    pub hash: HashField,
    #[serde(default)]
    pub name: Option<LooseString>,
    #[serde(default, rename = "type")]
    pub mime_type: Option<LooseString>,
    #[serde(default)]
    pub size: Option<LooseU64>,
    #[serde(default)]
    pub created_at: Option<LooseI64>,
    #[serde(default)]
    pub hidden_in_context: Option<LooseBool>,
    #[serde(default)]
    pub is_live_reference: Option<LooseBool>,
    #[serde(default)]
    pub live_source: Option<LooseString>,
    #[serde(default)]
    pub source_path: Option<LooseString>,
    #[serde(default)]
    pub internal_path: Option<LooseString>,
    #[serde(default)]
    pub src: Option<LooseString>,
    #[serde(default)]
    pub workspace_ref: Option<LooseObject<RawWorkspaceRef>>,
    #[serde(default, rename = "imageFrames")]
    pub _image_frames: Option<IgnoredAny>,
    #[serde(default, rename = "extractedText")]
    pub _extracted_text: Option<IgnoredAny>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RawAttachment {
    #[serde(default)]
    pub hash: HashField,
    #[serde(default)]
    pub name: Option<LooseString>,
    #[serde(default, rename = "type")]
    pub mime_type: Option<LooseString>,
    #[serde(default)]
    pub size: Option<LooseU64>,
    #[serde(default)]
    pub created_at: Option<LooseI64>,
    #[serde(default)]
    pub hidden_in_context: Option<LooseBool>,
    #[serde(default)]
    pub is_live_reference: Option<LooseBool>,
    #[serde(default)]
    pub live_source: Option<LooseString>,
    #[serde(default)]
    pub source_path: Option<LooseString>,
    #[serde(default)]
    pub internal_path: Option<LooseString>,
    #[serde(default)]
    pub src: Option<LooseString>,
    #[serde(default)]
    pub workspace_ref: Option<LooseObject<RawWorkspaceRef>>,
    #[serde(default, rename = "_fileManagerData")]
    pub file_manager_data: Option<LooseObject<Box<RawAttachmentFields>>>,
    #[serde(default, rename = "imageFrames")]
    pub _image_frames: Option<IgnoredAny>,
    #[serde(default, rename = "extractedText")]
    pub _extracted_text: Option<IgnoredAny>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawToolFunction {
    #[serde(default)]
    pub name: Option<LooseString>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawToolCall {
    #[serde(default)]
    pub name: Option<LooseString>,
    #[serde(default)]
    pub function: Option<LooseObject<RawToolFunction>>,
}

#[derive(Default, Deserialize)]
pub(super) struct RawAssistantSegment {
    #[serde(default)]
    pub tool_calls: Option<LooseVec<RawToolCall>>,
}
