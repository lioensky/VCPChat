//! Authoritative Hub visibility whitelists, sidechat rules, segment validators,
//! and incremental watermark predicates shared by CDS and Gateway.

use sha2::{Digest, Sha256};

/// External Mobile Hub wire protocol version.
pub const HUB_PROTOCOL_VERSION: u32 = 1;

/// JavaScript `Number.MAX_SAFE_INTEGER` (2^53 - 1).
pub const MAX_SAFE_JSON_INTEGER: i64 = 9_007_199_254_740_991;

/// Maximum number of message rows returned in a single `/v1/hub/topics/.../messages?since_seq=...` response.
pub const SINCE_SEQ_MAX_CHANGES: usize = 100;

/// Authoritative whitelist of desktop group modes visible to Mobile Hub.
/// Note: empty string `""` (default / unset mode) MUST be included so standard groups
/// that store explicit `"mode": ""` are never dropped.
pub const HUB_ALLOWED_GROUP_MODES: &[&str] =
    &["", "sequential", "naturerandom", "invite_only", "jev"];

/// SQL predicate matching allowed Hub owners on table alias `o` (`owners`).
pub const HUB_ALLOWED_OWNER_SQL: &str =
    "(o.owner_type = 'agent' OR (o.owner_type = 'group' AND o.owner_mode IN ('', 'sequential', 'naturerandom', 'invite_only', 'jev')))";

/// Normalizes a desktop group mode string (trim + ASCII lowercase; `None` -> `""`).
pub fn normalize_group_mode(mode: Option<&str>) -> String {
    mode.map(|raw| raw.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Authoritative check for whether a group mode is allowed on Mobile Hub.
/// `None`, `Some("")`, and whitespace-only strings all normalize to `""` and are allowed.
pub fn is_allowed_group_mode(mode: Option<&str>) -> bool {
    let Some(raw) = mode else {
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    if HUB_ALLOWED_GROUP_MODES.contains(&trimmed) {
        return true;
    }
    let lowered = trimmed.to_ascii_lowercase();
    HUB_ALLOWED_GROUP_MODES.contains(&lowered.as_str())
}

/// Convenience wrapper when callers already hold a `&str` group mode.
#[inline]
pub fn is_allowed_group_mode_str(mode: &str) -> bool {
    is_allowed_group_mode(Some(mode))
}

/// Returns `true` if `(owner_type, owner_mode)` is eligible to appear in Mobile Hub.
pub fn is_allowed_owner(owner_type: &str, owner_mode: Option<&str>) -> bool {
    match owner_type {
        "agent" => true,
        "group" => is_allowed_group_mode(owner_mode),
        _ => false,
    }
}

/// Zero-regex check for desktop sidechat child topic IDs (`^sidechat_\d+_[0-9a-f]+$`).
pub fn is_sidechat_topic_id(topic_id: &str) -> bool {
    let Some(rest) = topic_id.strip_prefix("sidechat_") else {
        return false;
    };
    let Some((digits, hex)) = rest.split_once('_') else {
        return false;
    };
    !digits.is_empty()
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && !hex.is_empty()
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Validates a single filesystem path segment (matches desktop `historyMutationQueue.js` `validateSegment`,
/// rejecting control chars, path separators, trailing dots/spaces, and Windows reserved device names).
pub fn is_valid_path_segment(value: &str) -> bool {
    let stem = value
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix)
            .is_some_and(|rest| rest.len() == 1 && matches!(rest.as_bytes()[0], b'1'..=b'9'))
    };
    !(value.is_empty()
        || value == "."
        || value == ".."
        || value.ends_with(['.', ' '])
        || value
            .chars()
            .any(|c| c < ' ' || c == '\x7f' || "<>:\"/\\|?*".contains(c))
        || ["con", "prn", "aux", "nul"].contains(&stem.as_str())
        || numbered("com")
        || numbered("lpt"))
}

/// Validates a Hub URL + filesystem identifier segment (`ownerId`, `topicId`).
/// Applies all filesystem safety rules plus rejects `#` URL fragment characters.
pub fn is_valid_hub_segment(value: &str) -> bool {
    is_valid_path_segment(value) && !value.contains('#')
}

/// Returns `true` if `value` is `"agent"` or `"group"`.
#[inline]
pub fn is_valid_owner_type(value: &str) -> bool {
    matches!(value, "agent" | "group")
}

/// Returns `true` if `value` is `"agent"`, `"group"`, or `"user"`.
#[inline]
pub fn is_valid_avatar_owner_type(value: &str) -> bool {
    matches!(value, "agent" | "group" | "user")
}

/// Exact 64-char lowercase hex SHA-256 digest.
pub fn is_sha256_hex_lower(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Case-insensitive 64-char hex SHA-256 digest (ignoring surrounding whitespace).
pub fn is_sha256_hex(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Normalizes a valid 64-char hex SHA-256 digest to trimmed lowercase.
pub fn normalize_sha256_hex(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.len() == 64 && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Some(trimmed.to_ascii_lowercase())
    } else {
        None
    }
}

/// Computes lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Computes raw 32-byte SHA-256 digest of `bytes`.
pub fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Single authoritative invariant for incremental delta eligibility across `/v1/hub/topics/.../messages`
/// and `/v1/hub/bulk/messages`:
///
/// An incremental delta starting at `(request_epoch, since_seq)` is valid iff:
/// 1. `current_epoch` is non-empty and `request_epoch == Some(current_epoch)`
/// 2. `history_reset_seq <= since_seq && since_seq <= latest_seq`
#[inline]
pub fn is_incremental_seq_valid(
    request_epoch: Option<&str>,
    current_epoch: &str,
    since_seq: u64,
    history_reset_seq: u64,
    latest_seq: u64,
) -> bool {
    !current_epoch.is_empty()
        && request_epoch == Some(current_epoch)
        && history_reset_seq <= since_seq
        && since_seq <= latest_seq
}
