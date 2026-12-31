//! Authoritative zero-DOM Hub message visibility predicate and shared lenient serde primitives.
//!
//! Used by both:
//! - CDS (`vcp_chat_data_service`) at ingest time to compute `messages.hub_visible`
//! - Gateway (`vcp_mobile_hub`) during message projection
//!
//! Keeping this predicate in a single shared crate guarantees 100% identical visibility
//! semantics between CDS counts/ordinals/deltas and Gateway message projection.

use std::fmt;

use serde::{
    de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor},
    Deserialize,
};
use serde_json::{Map, Value};

use crate::rules::normalize_sha256_hex;

/// Lenient string deserializer that ignores non-string JSON values without erroring.
#[derive(Debug, Default)]
pub struct LooseString(pub Option<String>);

impl<'de> Deserialize<'de> for LooseString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LooseString;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LooseString(Some(v.to_string())))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(LooseString(Some(v)))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LooseString(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LooseString(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LooseString(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Lenient boolean deserializer that only returns `true` for JSON `true`.
#[derive(Debug, Default)]
pub struct LooseBool(pub bool);

impl<'de> Deserialize<'de> for LooseBool {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LooseBool;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(LooseBool(v))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LooseBool(false))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LooseBool(false))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LooseBool(false))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Lenient `i64` deserializer accepting integers, exact safe floats, and integer strings.
#[derive(Debug, Default)]
pub struct LooseI64(pub Option<i64>);

impl<'de> Deserialize<'de> for LooseI64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LooseI64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("integer or integer string")
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LooseI64(Some(v)))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LooseI64(i64::try_from(v).ok()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if v.is_finite() && v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&v)
                {
                    Ok(LooseI64(Some(v as i64)))
                } else {
                    Ok(LooseI64(None))
                }
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LooseI64(v.trim().parse::<i64>().ok()))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseI64(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseI64(None))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LooseI64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LooseI64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LooseI64(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Lenient `u64` deserializer accepting non-negative integers, exact safe floats, and integer strings.
#[derive(Debug, Default)]
pub struct LooseU64(pub Option<u64>);

impl<'de> Deserialize<'de> for LooseU64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LooseU64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("non-negative integer")
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(LooseU64(Some(v)))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(LooseU64(u64::try_from(v).ok()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if v.is_finite() && v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&v)
                {
                    Ok(LooseU64(Some(v as u64)))
                } else {
                    Ok(LooseU64(None))
                }
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(LooseU64(v.trim().parse::<u64>().ok()))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseU64(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseU64(None))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LooseU64(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LooseU64(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LooseU64(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Lenient object wrapper that ignores non-object JSON values.
#[derive(Debug)]
pub struct LooseObject<T>(pub Option<T>);

impl<T> Default for LooseObject<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LooseObject<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for V<T> {
            type Value = LooseObject<T>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("object or ignored non-object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                let value = T::deserialize(de::value::MapAccessDeserializer::new(map))?;
                Ok(LooseObject(Some(value)))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LooseObject(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(LooseObject(None))
            }
        }
        deserializer.deserialize_any(V(std::marker::PhantomData))
    }
}

/// Lenient array-of-objects wrapper that skips non-object items and non-array inputs.
#[derive(Debug)]
pub struct LooseVec<T>(pub Vec<T>);

impl<T> Default for LooseVec<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LooseVec<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for V<T> {
            type Value = LooseVec<T>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("array or ignored non-array")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<LooseObject<T>>()? {
                    if let Some(item) = item.0 {
                        items.push(item);
                    }
                }
                Ok(LooseVec(items))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LooseVec(Vec::new()))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(LooseVec(Vec::new()))
            }
        }
        deserializer.deserialize_any(V(std::marker::PhantomData))
    }
}

/// Parses desktop `deletedAt` strictly: only positive finite numbers or non-empty trimmed strings
/// count as deleted. `null`, `false`, `true`, `0`, `""`, and non-positive numbers are NOT tombstones.
#[derive(Debug, Default)]
pub struct RawDeletedAt(pub bool);

impl<'de> Deserialize<'de> for RawDeletedAt {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RawDeletedAt;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("optional deletedAt timestamp or marker")
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(false))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(v > 0))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(v > 0))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(v.is_finite() && v > 0.0))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(!v.trim().is_empty()))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(false))
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawDeletedAt(false))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(RawDeletedAt(false))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(RawDeletedAt(false))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Zero-DOM parser for desktop `contextCompaction` field.
#[derive(Debug)]
pub enum RawContextCompaction {
    Object { kind: Option<String> },
    NonObject,
    False,
}

impl<'de> Deserialize<'de> for RawContextCompaction {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RawContextCompaction;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("contextCompaction object or corrupt marker")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut kind = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "kind" {
                        kind = map.next_value::<LooseString>()?.0;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(RawContextCompaction::Object { kind })
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(if v {
                    RawContextCompaction::NonObject
                } else {
                    RawContextCompaction::False
                })
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::NonObject)
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::NonObject)
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::NonObject)
            }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::NonObject)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(RawContextCompaction::NonObject)
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::False)
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(RawContextCompaction::False)
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Lenient SHA-256 hash field deserializer distinguishing missing, valid, and malformed values.
#[derive(Debug, Default)]
pub enum HashField {
    #[default]
    Missing,
    Valid(String),
    Invalid,
}

impl<'de> Deserialize<'de> for HashField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = HashField;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("hash string or null")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(HashField::Missing)
            }
            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(HashField::Missing)
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                if v.trim().is_empty() {
                    return Ok(HashField::Missing);
                }
                Ok(match normalize_sha256_hex(v) {
                    Some(h) => HashField::Valid(h),
                    None => HashField::Invalid,
                })
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(HashField::Invalid)
            }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(HashField::Invalid)
            }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(HashField::Invalid)
            }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(HashField::Invalid)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(HashField::Invalid)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(HashField::Invalid)
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Evaluates whether parsed visibility fields represent a Hub-visible message.
pub fn is_hub_visible_fields(
    role_field: Option<&str>,
    role_fallback: &str,
    status: Option<&str>,
    deleted_at: bool,
    is_thinking: bool,
    kind: Option<&str>,
    context_compaction: Option<&RawContextCompaction>,
) -> bool {
    if status == Some("removed") {
        return false;
    }
    if deleted_at {
        return false;
    }
    if is_thinking {
        return false;
    }

    let role = role_field
        .filter(|s| !s.is_empty())
        .or_else(|| (!role_fallback.is_empty()).then_some(role_fallback))
        .unwrap_or("assistant");

    let is_compaction_checkpoint = match context_compaction {
        Some(RawContextCompaction::Object { kind: cc_kind }) => {
            cc_kind.as_deref() == Some("vchat-context-checkpoint") || role == "user"
        }
        Some(RawContextCompaction::NonObject) => role == "user",
        Some(RawContextCompaction::False) | None => kind == Some("vchat-context-checkpoint"),
    };
    !is_compaction_checkpoint
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisibilityProbe {
    #[serde(default)]
    role: Option<LooseString>,
    #[serde(default)]
    status: Option<LooseString>,
    #[serde(default)]
    kind: Option<LooseString>,
    #[serde(default)]
    deleted_at: Option<RawDeletedAt>,
    #[serde(default)]
    is_thinking: Option<LooseBool>,
    #[serde(default)]
    context_compaction: Option<RawContextCompaction>,
}

/// Zero-DOM single-pass Hub visibility check on raw desktop message JSON.
/// Malformed or empty JSON defaults to visible (`true`), matching Gateway projection fallback.
pub fn is_hub_visible_raw_message(metadata_json: &str, role_fallback: &str) -> bool {
    if metadata_json.trim().is_empty() {
        return true;
    }
    let Ok(probe) = serde_json::from_str::<VisibilityProbe>(metadata_json) else {
        return true;
    };
    is_hub_visible_fields(
        probe.role.as_ref().and_then(|s| s.0.as_deref()),
        role_fallback,
        probe.status.as_ref().and_then(|s| s.0.as_deref()),
        probe.deleted_at.as_ref().is_some_and(|d| d.0),
        probe.is_thinking.as_ref().is_some_and(|b| b.0),
        probe.kind.as_ref().and_then(|k| k.0.as_deref()),
        probe.context_compaction.as_ref(),
    )
}

/// Value-based `deletedAt` tombstone check matching [`RawDeletedAt`] byte-for-byte.
pub fn is_raw_deleted_at_value(value: &Value) -> bool {
    match value {
        Value::Number(num) => {
            if let Some(i) = num.as_i64() {
                i > 0
            } else if let Some(u) = num.as_u64() {
                u > 0
            } else if let Some(f) = num.as_f64() {
                f.is_finite() && f > 0.0
            } else {
                false
            }
        }
        Value::String(s) => !s.trim().is_empty(),
        _ => false,
    }
}

/// Zero-reparse Hub visibility check directly on an already-parsed desktop message object.
pub fn is_hub_visible_raw_message_value(object: &Map<String, Value>, role_fallback: &str) -> bool {
    let status = object.get("status").and_then(Value::as_str);
    let deleted_at = object.get("deletedAt").is_some_and(is_raw_deleted_at_value);
    let is_thinking = object
        .get("isThinking")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let role_field = object.get("role").and_then(Value::as_str);
    let kind = object.get("kind").and_then(Value::as_str);
    let context_compaction = object.get("contextCompaction").map(|val| match val {
        Value::Object(map) => RawContextCompaction::Object {
            kind: map.get("kind").and_then(Value::as_str).map(str::to_string),
        },
        Value::Bool(false) | Value::Null => RawContextCompaction::False,
        _ => RawContextCompaction::NonObject,
    });
    is_hub_visible_fields(
        role_field,
        role_fallback,
        status,
        deleted_at,
        is_thinking,
        kind,
        context_compaction.as_ref(),
    )
}
