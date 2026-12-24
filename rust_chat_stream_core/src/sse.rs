//! 流式 UTF-8 解码与按行切分，等同于 `TextDecoder` + `buffer.split('\n')`。

#[derive(Default)]
pub struct LineDecoder {
    /// 上次读取末尾不完整的字符，最多 3 字节。流结束时丢弃，与 JS 一致（它没有调用收尾的 `decode()`）。
    partial: Vec<u8>,
    started: bool,
    text: String,
    /// `text` 中已确认没有换行的前缀。
    scanned: usize,
}

impl LineDecoder {
    pub fn push(&mut self, bytes: &[u8]) {
        if self.partial.is_empty() {
            self.decode(bytes);
        } else {
            let mut joined = std::mem::take(&mut self.partial);
            joined.extend_from_slice(bytes);
            self.decode(&joined);
        }
    }

    fn decode(&mut self, mut bytes: &[u8]) {
        loop {
            let (valid, rest) = match std::str::from_utf8(bytes) {
                Ok(text) => (text, None),
                Err(error) => {
                    let (head, tail) = bytes.split_at(error.valid_up_to());
                    (std::str::from_utf8(head).unwrap(), Some((tail, error.error_len())))
                }
            };
            if !valid.is_empty() {
                let first = !std::mem::replace(&mut self.started, true);
                self.text.push_str(if first { valid.strip_prefix('\u{feff}').unwrap_or(valid) } else { valid });
            }
            match rest {
                None => return,
                Some((tail, None)) => {
                    self.partial = tail.to_vec();
                    return;
                }
                Some((tail, Some(len))) => {
                    self.started = true;
                    self.text.push('\u{fffd}');
                    bytes = &tail[len..];
                }
            }
        }
    }

    /// 取出已完整的各行（含行末换行）；`end` 时连同最后一行。
    pub fn take_lines(&mut self, end: bool) -> String {
        let cut = if end {
            self.text.len()
        } else {
            match self.text.as_bytes()[self.scanned..].iter().rposition(|&b| b == b'\n') {
                Some(at) => self.scanned + at + 1,
                None => {
                    self.scanned = self.text.len();
                    return String::new();
                }
            }
        };
        let rest = self.text.split_off(cut);
        self.scanned = rest.len();
        std::mem::replace(&mut self.text, rest)
    }

    pub fn buffered(&self) -> usize {
        self.text.len()
    }
}

/// `data: ` 行的内容；其他行（空行、注释、`event:`、没有空格的 `data:`）返回 None。
/// JS 按行处理，不按 SSE 规范把多行 data 拼成一个事件。
pub fn data_of(line: &str) -> Option<&str> {
    let is_ws = |c: char| u16::try_from(c as u32).is_ok_and(crate::js::is_ws);
    line.strip_prefix("data: ").map(|data| data.trim_matches(is_ws)).filter(|data| !data.is_empty())
}
