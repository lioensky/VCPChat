use axum::http::{header::IF_NONE_MATCH, HeaderMap};

pub use vcp_hub_contract::{
    is_sha256_hex, is_sha256_hex_lower, normalize_sha256_hex, MAX_SAFE_JSON_INTEGER,
};

/// RFC 9110 `If-None-Match` ETag comparison (supports `*`, comma-separated lists, `W/` weak tags,
/// and both quoted and unquoted forms of `expected_etag`).
pub fn etag_matches_value(header_value: &str, expected_etag: &str) -> bool {
    let expected_unquoted = expected_etag
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(expected_etag);
    for candidate in header_value.split(',') {
        let trimmed = candidate.trim();
        if trimmed == "*" {
            return true;
        }
        let unweakened = trimmed.strip_prefix("W/").unwrap_or(trimmed).trim();
        if unweakened == expected_etag || unweakened == expected_unquoted {
            return true;
        }
    }
    false
}

pub fn etag_matches_headers(headers: &HeaderMap, expected_etag: &str) -> bool {
    headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|header| etag_matches_value(header, expected_etag))
}

/// Magic-byte MIME sniffing for common images and PDFs.
pub fn sniff_mime(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if head.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if head.starts_with(b"BM") && head.get(6..10) == Some(&[0; 4]) {
        Some("image/bmp")
    } else if head.starts_with(b"II*\0") || head.starts_with(b"MM\0*") {
        Some("image/tiff")
    } else if head.starts_with(b"%PDF-") {
        Some("application/pdf")
    } else {
        None
    }
}

/// Avatar-compatible image MIME sniffing (PNG/JPEG/GIF/WebP).
pub fn sniff_avatar_image_mime(head: &[u8]) -> Option<&'static str> {
    sniff_mime(head).filter(|mime| {
        matches!(
            *mime,
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        )
    })
}
