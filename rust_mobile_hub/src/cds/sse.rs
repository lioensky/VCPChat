pub const SSE_MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SsePushOutcome {
    /// True if any line in the pushed bytes exceeded the configured line limit.
    /// Callers MUST drop corrupted frames and trigger a reconnect/resync.
    pub overflowed: bool,
}

#[derive(Debug)]
pub struct SseParser {
    max_line_bytes: usize,
    line_buf: Vec<u8>,
    data_lines: Vec<String>,
    line_overflowed: bool,
    frame_corrupted: bool,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::with_max_line_bytes(SSE_MAX_LINE_BYTES)
    }
}

impl SseParser {
    pub fn with_max_line_bytes(max_line_bytes: usize) -> Self {
        Self {
            max_line_bytes: max_line_bytes.max(1),
            line_buf: Vec::new(),
            data_lines: Vec::new(),
            line_overflowed: false,
            frame_corrupted: false,
        }
    }

    pub fn push_chunk(&mut self, chunk: &[u8], out: &mut Vec<String>) -> SsePushOutcome {
        let mut overflowed = false;
        let mut rest = chunk;

        while let Some(nl_pos) = rest.iter().position(|&b| b == b'\n') {
            let segment = &rest[..nl_pos];
            rest = &rest[nl_pos + 1..];

            if self.line_overflowed {
                // End of an oversized line; discard and remain corrupted until frame boundary.
                self.line_overflowed = false;
                self.line_buf.clear();
                continue;
            }

            if self.line_buf.len().saturating_add(segment.len()) > self.max_line_bytes {
                overflowed = true;
                self.line_overflowed = false;
                self.frame_corrupted = true;
                self.line_buf.clear();
                self.data_lines.clear();
                continue;
            }

            let line_bytes: &[u8] = if self.line_buf.is_empty() {
                segment.strip_suffix(b"\r").unwrap_or(segment)
            } else {
                self.line_buf.extend_from_slice(segment);
                if self.line_buf.last() == Some(&b'\r') {
                    self.line_buf.pop();
                }
                self.line_buf.as_slice()
            };

            if line_bytes.is_empty() {
                if self.frame_corrupted {
                    self.data_lines.clear();
                    self.frame_corrupted = false;
                } else if self.data_lines.len() == 1 {
                    out.append(&mut self.data_lines);
                } else if !self.data_lines.is_empty() {
                    out.push(self.data_lines.join("\n"));
                    self.data_lines.clear();
                }
            } else if !self.frame_corrupted && line_bytes[0] != b':' {
                if let Some(after_prefix) = line_bytes.strip_prefix(b"data:") {
                    let value_bytes = after_prefix.strip_prefix(b" ").unwrap_or(after_prefix);
                    self.data_lines
                        .push(String::from_utf8_lossy(value_bytes).into_owned());
                }
            }

            self.line_buf.clear();
        }

        if !rest.is_empty() && !self.line_overflowed {
            if self.line_buf.len().saturating_add(rest.len()) <= self.max_line_bytes {
                self.line_buf.extend_from_slice(rest);
            } else {
                overflowed = true;
                self.line_overflowed = true;
                self.frame_corrupted = true;
                self.line_buf.clear();
                self.data_lines.clear();
            }
        }

        SsePushOutcome { overflowed }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_split_frames_and_rejects_oversized_lines_without_truncation() {
        let mut parser = SseParser::default();
        let mut out = Vec::new();
        let r1 = parser.push_chunk(
            b": keep-alive\r\nevent: seq_advance\r\ndata: {\"hubEpoch\":\"e1\",",
            &mut out,
        );
        assert!(!r1.overflowed);
        assert!(out.is_empty());
        // Split CRLF right across two chunks (`...\r` then `\n\r` then `\n`)
        let r2 = parser.push_chunk(b"\"latestSeq\":42}\r", &mut out);
        assert!(!r2.overflowed);
        assert!(out.is_empty());
        let r3 = parser.push_chunk(
            b"\n\r\ndata: {\"hubEpoch\":\"e1\",\"latestSeq\":43}\n\n",
            &mut out,
        );
        assert!(!r3.overflowed);
        assert_eq!(
            out,
            vec![
                r#"{"hubEpoch":"e1","latestSeq":42}"#,
                r#"{"hubEpoch":"e1","latestSeq":43}"#,
            ]
        );

        // Oversized line (single chunk and multi-chunk) must set `overflowed`, drop corrupted frame,
        // and never emit truncated tail bytes.
        let mut small = SseParser::with_max_line_bytes(16);
        out.clear();
        let over = small.push_chunk(
            b"data: 0123456789abcdef_overflow_tail\n\ndata: ok\n\n",
            &mut out,
        );
        assert!(over.overflowed);
        assert_eq!(out, vec!["ok"]);

        out.clear();
        let over_part1 = small.push_chunk(b"data: 0123456789", &mut out);
        assert!(!over_part1.overflowed);
        let over_part2 = small.push_chunk(b"abcdef\n\ndata: recovered\n\n", &mut out);
        assert!(over_part2.overflowed);
        assert_eq!(out, vec!["recovered"]);
    }
}
