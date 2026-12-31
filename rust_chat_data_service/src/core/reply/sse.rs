//! 按行切分响应体并解码，等同于流式 `TextDecoder` 加 `buffer.split('\n')`。
//! 先按字节切行：换行字节不会出现在多字节字符里，被截断的字符遇到它也总是作废，所以结果相同，
//! 而且每一行的结束位置就是原始字节偏移，主进程据此接续。

#[derive(Default)]
pub struct LineReader {
    buffer: Vec<u8>,
    /// `buffer` 中下一行的开头。
    start: usize,
    /// 已确认没有换行的位置。
    scanned: usize,
    /// `buffer[0]` 在整条流里的偏移。
    offset: u64,
}

impl LineReader {
    pub fn push(&mut self, bytes: &[u8]) {
        if self.start > 0 {
            self.buffer.drain(..self.start);
            self.offset += self.start as u64;
            self.scanned -= self.start;
            self.start = 0;
        }
        self.buffer.extend_from_slice(bytes);
    }

    /// 还没凑成一行的字节数。
    pub fn partial(&self) -> usize {
        self.buffer.len() - self.start
    }

    /// 下一行及其（含换行符的）结束偏移；`end` 时连同没有换行的最后一行。
    pub fn next(&mut self, end: bool) -> Option<(String, u64)> {
        let first = self.offset + self.start as u64 == 0;
        let found = self.buffer[self.scanned..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|i| self.scanned + i);
        let (to, next) = match found {
            Some(at) => (at, at + 1),
            None if end && self.start < self.buffer.len() => (self.buffer.len(), self.buffer.len()),
            None => {
                self.scanned = self.buffer.len();
                return None;
            }
        };
        let line = &self.buffer[self.start..to];
        let line = if found.is_none() {
            complete(line)
        } else {
            line
        };
        let line = if first {
            line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line)
        } else {
            line
        };
        let text = String::from_utf8_lossy(line).into_owned();
        self.start = next;
        self.scanned = next;
        Some((text, self.offset + next as u64))
    }
}

/// 流在字符中间结束时，JS 没有调用收尾的 `decode()`，残缺的最后一个字符直接丢弃。
fn complete(line: &[u8]) -> &[u8] {
    let mut from = 0;
    while let Err(error) = std::str::from_utf8(&line[from..]) {
        let at = from + error.valid_up_to();
        match error.error_len() {
            None => return &line[..at],
            Some(len) => from = at + len,
        }
    }
    line
}

/// `data: ` 行的内容；其他行（空行、注释、`event:`、没有空格的 `data:`）返回 None。
/// JS 按行处理，不按 SSE 规范把多行 data 拼成一个事件。
pub fn data_of(line: &str) -> Option<&str> {
    let is_ws = |c: char| u16::try_from(c as u32).is_ok_and(super::js::is_ws);
    line.strip_prefix("data: ")
        .map(|data| data.trim_matches(is_ws))
        .filter(|data| !data.is_empty())
}
