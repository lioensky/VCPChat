use std::io;

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::transform::HubAttachment;

struct Sha256Writer(Sha256);

impl io::Write for Sha256Writer {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Encodes a 32-byte SHA-256 digest into a lowercase 64-byte ASCII hex buffer on the stack.
#[inline]
pub fn encode_sha256_hex_buf(digest: &[u8; 32]) -> [u8; 64] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 64];
    for (i, &byte) in digest.iter().enumerate() {
        out[i * 2] = HEX[(byte >> 4) as usize];
        out[i * 2 + 1] = HEX[(byte & 0x0f) as usize];
    }
    out
}

/// Views a stack-encoded 64-byte hex buffer produced by [`encode_sha256_hex_buf`] as `&str`.
#[inline]
pub fn sha256_hex_buf_str(buf: &[u8; 64]) -> &str {
    std::str::from_utf8(buf).expect("hex buffer is valid ASCII")
}

/// Computes raw 32-byte canonical SHA-256 fingerprint over render-affecting fields.
/// Intentionally excludes `hiddenInContext`, attachment `name`, `liveReferences`,
/// `finishReason`, `remoteOrdinal`, and `updatedAt` so Mobile preserves `render_cache`
/// when only those metadata fields change.
pub fn compute_content_hash_bytes(
    id: &str,
    role: &str,
    name: Option<&str>,
    speaker_agent_id: Option<&str>,
    content: &str,
    timestamp: i64,
    attachments: &[HubAttachment],
) -> [u8; 32] {
    // Field declaration order MUST stay strictly alphabetical to match
    // serde_json::Map (BTreeMap) ordering and Mobile's canonical message fingerprint.
    #[derive(Serialize)]
    struct HashInput<'a> {
        #[serde(rename = "agentId", skip_serializing_if = "Option::is_none")]
        agent_id: Option<&'a str>,
        #[serde(rename = "attachmentHashes", skip_serializing_if = "Option::is_none")]
        attachment_hashes: Option<&'a [&'a str]>,
        content: &'a str,
        id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a str>,
        role: &'a str,
        timestamp: i64,
    }

    let mut single_hash = [""; 1];
    let mut sorted_hashes: Vec<&str> = Vec::new();
    let attachment_hashes: Option<&[&str]> = match attachments.len() {
        0 => None,
        1 => {
            single_hash[0] = attachments[0].hash.as_str();
            Some(&single_hash[..])
        }
        _ => {
            sorted_hashes.extend(attachments.iter().map(|a| a.hash.as_str()));
            sorted_hashes.sort_unstable();
            sorted_hashes.dedup();
            Some(sorted_hashes.as_slice())
        }
    };

    let input = HashInput {
        agent_id: speaker_agent_id,
        attachment_hashes,
        content,
        id,
        name,
        role,
        timestamp,
    };

    let mut hasher = Sha256Writer(Sha256::new());
    serde_json::to_writer(&mut hasher, &input).expect("HashInput serialization is infallible");
    hasher.0.finalize().into()
}

/// Computes canonical 64-hex SHA-256 fingerprint over render-affecting fields.
pub fn compute_content_hash(
    id: &str,
    role: &str,
    name: Option<&str>,
    speaker_agent_id: Option<&str>,
    content: &str,
    timestamp: i64,
    attachments: &[HubAttachment],
) -> String {
    let bytes = compute_content_hash_bytes(
        id,
        role,
        name,
        speaker_agent_id,
        content,
        timestamp,
        attachments,
    );
    let buf = encode_sha256_hex_buf(&bytes);
    sha256_hex_buf_str(&buf).to_string()
}
