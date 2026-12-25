//! 单条流的状态机：字节 → 归并包 → 终稿。不含时钟、线程和 IO，时间由调用方给出（毫秒）。
//! 对应 `chatHandlers.js` 的 `processStream` 加 `chatStreamLane.js` 的 `createDataLane`。
//!
//! 每个包都带原始字节偏移 `sent`：到这里为止的内容都已交出。主进程据此丢弃已交出的字节；
//! 状态机随时可以消失，主进程用剩下的字节在 JS 里接着算。

use crate::budget::{tokens, weight, weight_str};
use crate::fc::{write_calls, Call, CallAssembler, Drafts, Piece, Reject};
use crate::js::{self, eq, get, nullish, trim, u, write_str, JsStr, ParseError, Value};
use crate::regions::{batch_open_at_end, find, tool_return_boundary, BATCH_END, MARKER_CLOSE, RESULT_END};
use crate::segments::{is_only_role_end, Session};
use crate::sse::{data_of, LineReader};
use std::fmt::Write;

const DIRECT_GAP_MS: f64 = 24.0;
const BATCH_MS: f64 = 12.0;
const BATCH_CHUNKS: usize = 32;
const BATCH_BYTES: usize = 65536;
/// 单行上限。超过就放弃这条流，由主进程用 JS 接续，不无界堆积。
pub const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
/// 未完成的调用迟迟不结束时，隔这么多字节交一次状态，主进程就不必一直留着分片。
const STATE_EVERY: usize = 256 * 1024;
/// 正文超过这个长度（UTF-16）后，可能触发整段扫描的输入交给重计算池。
const HEAVY_TEXT: usize = 32 * 1024;

/// 这条流无法继续，主进程改用 JS 接续。
#[derive(Debug, PartialEq)]
pub struct Abandon(pub &'static str);

const TOO_DEEP: Abandon = Abandon("JSON 嵌套过深");

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Content,
    Reasoning,
}

#[derive(Default)]
pub struct Machine {
    lines: LineReader,
    /// 已处理完的行的结束偏移。
    sent: u64,
    acknowledged: u64,
    first: bool,
    /// 最近一片写明的模型名。
    model: Option<JsStr>,
    /// 本步已扫描过正文；一次扫描可能很久，之后先交还控制权。
    scanned: bool,

    session: Session,
    native: CallAssembler,
    drafts: Drafts,
    since_state: usize,
    last_state: usize,

    /// 除本条回复外已占用的 token 与上限；没有预算时为 None。
    budget: Option<(f64, f64)>,
    weight: u64,
    calls_weight: u64,
    calls: u64,
    headroom: f64,
    unmeasured: usize,
    measured_pending: bool,
    compression: bool,

    last_boundary: usize,
    boundary: usize,
    candidate: bool,
    masked: bool,

    items: String,
    open: Option<(Kind, JsStr)>,
    count: usize,
    bytes: usize,
    last_write: f64,
    flush_at: Option<f64>,
    done: bool,
    out: Vec<String>,
}

impl Machine {
    /// `start`：`{"limit": number|null, "base": number}`
    pub fn new(start: &Value) -> Self {
        let number = |key: &str| start.get(key).and_then(Value::as_num);
        Machine {
            budget: number("limit").zip(number("base")).map(|(limit, base)| (base, limit)),
            first: true,
            last_write: f64::NEG_INFINITY,
            ..Machine::default()
        }
    }

    pub fn done(&self) -> bool {
        self.done
    }

    pub fn take_packets(&mut self) -> Vec<String> {
        std::mem::take(&mut self.out)
    }

    /// 下一次定时送出的时刻。
    pub fn deadline(&self) -> Option<f64> {
        self.flush_at
    }

    pub fn fire(&mut self) {
        self.flush();
    }

    /// 处理这一片是否可能要扫描整段长正文。
    pub fn is_heavy(&self, bytes: &[u8]) -> bool {
        (self.lines.partial() > HEAVY_TEXT && bytes.contains(&b'\n'))
            || self.session.text.len() > HEAVY_TEXT
            && (self.candidate || bytes.windows(2).any(|w| w == b"]]" || w == b">>") || (self.masked && bytes.contains(&b'`')))
    }

    /// 已读但没有随包报告的字节数。
    pub fn unacknowledged(&self) -> u64 {
        self.lines.received() - self.acknowledged
    }

    /// 只报告读到哪里；没有待发内容时，中间的空行、注释也算已交出。
    pub fn acknowledge(&mut self) {
        let mut packet = self.open_packet();
        if self.count > 0 {
            packet = format!("{{\"read\":{}", self.lines.received());
        }
        packet.push('}');
        self.out.push(packet);
    }

    fn open_packet(&mut self) -> String {
        self.acknowledged = self.lines.received();
        format!("{{\"read\":{},\"sent\":{}", self.acknowledged, self.sent)
    }

    pub fn read(&mut self, now: f64, bytes: &[u8]) -> Result<(), Abandon> {
        self.push_bytes(bytes);
        while self.step(now)? {}
        Ok(())
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) {
        if !self.done {
            self.lines.push(bytes);
        }
    }

    /// 处理已收到的行，至多扫描一次正文；返回 true 表示还有没处理的，应再次调用。
    pub fn step(&mut self, now: f64) -> Result<bool, Abandon> {
        if self.read_lines(now, false)? {
            return Ok(true);
        }
        if !self.done && self.lines.partial() > MAX_LINE_BYTES {
            return Err(Abandon("单行超过 8 MiB"));
        }
        Ok(false)
    }

    pub fn end(&mut self, now: f64) -> Result<(), Abandon> {
        while self.read_lines(now, true)? {}
        self.complete("eof")
    }

    /// 返回 true 表示停在一次扫描之后，后面可能还有行。
    fn read_lines(&mut self, now: f64, end: bool) -> Result<bool, Abandon> {
        self.scanned = false;
        while !self.done {
            if self.scanned {
                return Ok(true);
            }
            let Some((line, next)) = self.lines.next(end) else { break };
            if let Some(data) = data_of(&line) {
                if data == "[DONE]" {
                    self.complete("done")?;
                    break;
                }
                self.accept(now, data, next)?;
            }
            self.sent = next;
        }
        Ok(false)
    }

    fn accept(&mut self, now: f64, data: &str, next: u64) -> Result<(), Abandon> {
        let source = u(data);
        let size = source.len() * 3;
        if self.bytes + size > BATCH_BYTES {
            self.flush();
        }
        match js::parse(&source) {
            Err(ParseError::TooDeep) => return Err(TOO_DEEP),
            // JS 在读取 `null.choices` 时抛错，与坏 JSON 走同一条路。
            Err(ParseError::Invalid) | Ok(Value::Null) => {
                self.item();
                self.items.push_str("{\"b\":");
                write_str(&mut self.items, &source);
                self.items.push('}');
            }
            Ok(chunk) if is_error(&chunk) => {
                // 上游错误结束整条流；怎样描述由主进程决定，它不属于正文。
                self.flush();
                let mut packet = self.open_packet();
                write!(packet, ",\"error\":{data}}}").unwrap();
                self.out.push(packet);
                self.done = true;
                return Ok(());
            }
            Ok(chunk) => {
                if !self.write_chunk(&chunk, data)? {
                    return Ok(());
                }
            }
        }
        self.sent = next;
        self.first = false;
        self.bytes += size;
        self.unmeasured += size;
        self.since_state += data.len();
        self.count += 1;
        let fresh = now - self.last_write >= DIRECT_GAP_MS;
        self.last_write = now;
        self.scan();
        if fresh || self.boundary > self.last_boundary || self.count >= BATCH_CHUNKS || self.bytes >= BATCH_BYTES {
            self.flush();
        } else {
            self.flush_at.get_or_insert(now + BATCH_MS);
        }
        Ok(())
    }

    /// 返回 false 表示 JS 会在归并时抛错并丢掉这一片；它不计入批次，随下一包带给主进程记录。
    fn write_chunk(&mut self, chunk: &Value, data: &str) -> Result<bool, Abandon> {
        let pieces = if let Some(preview) = chunk.get("vcp_fc_preview") {
            self.drafts.update(preview);
            Vec::new()
        } else {
            match self.native.push(chunk) {
                Ok(pieces) => pieces,
                Err(Reject::TooDeep) => return Err(TOO_DEEP),
                Err(Reject::Malformed) => {
                    self.item();
                    write!(self.items, "{{\"c\":{data},\"x\":true}}").unwrap();
                    return Ok(false);
                }
            }
        };
        // 模型名变了就原样送出：调用轨迹记的是最近一片的模型名。
        let model = chunk.get("model").and_then(Value::as_str).filter(|name| self.model.as_deref() != Some(name));
        let whole = self.first || model.is_some();
        if let Some(name) = model {
            self.model = Some(name.to_vec());
        }
        let plain = if whole { None } else { plain(chunk) };
        match (plain, &pieces[..]) {
            (Some((kind @ Kind::Content, text)), [Piece::Text(value)]) if value == text => self.merge(kind, text),
            (Some((kind @ Kind::Reasoning, text)), []) => self.merge(kind, text),
            _ => {
                self.item();
                write!(self.items, "{{\"c\":{data}").unwrap();
                if !pieces.is_empty() {
                    self.items.push_str(",\"v\":");
                    write_pieces(&mut self.items, &pieces);
                }
                self.items.push('}');
            }
        }
        for piece in pieces {
            self.push(piece);
        }
        Ok(true)
    }

    /// 同类纯文本片合成一段；代理对被拆到两片里时也因此重新配对。
    fn merge(&mut self, kind: Kind, text: &[u16]) {
        match &mut self.open {
            Some((open, merged)) if *open == kind => merged.extend_from_slice(text),
            _ => {
                self.close_item();
                self.open = Some((kind, text.to_vec()));
            }
        }
    }

    fn close_item(&mut self) {
        let Some((kind, text)) = self.open.take() else { return };
        self.separate();
        match kind {
            Kind::Content => write_str(&mut self.items, &text),
            Kind::Reasoning => {
                self.items.push_str("{\"r\":");
                write_str(&mut self.items, &text);
                self.items.push('}');
            }
        }
    }

    fn separate(&mut self) {
        if !self.items.is_empty() {
            self.items.push(',');
        }
    }

    /// 另起一项。
    fn item(&mut self) {
        self.close_item();
        self.separate();
    }

    fn push(&mut self, piece: Piece) {
        match piece {
            Piece::Calls(calls) => {
                self.drafts.clear();
                if self.budget.is_some() {
                    self.calls_weight += calls.iter().map(call_weight).sum::<u64>();
                    self.calls += calls.len() as u64;
                }
                self.session.push_calls(calls);
            }
            Piece::Text(text) => {
                let overlap = BATCH_END.len().max(RESULT_END.len()) - 1;
                let from = self.session.text.len().saturating_sub(overlap);
                self.session.push_text(&text);
                let window = &self.session.text[from..];
                if find(window, &BATCH_END, 0).is_some()
                    || find(window, &RESULT_END, 0).is_some()
                    || (self.masked && text.iter().any(|&c| is_tick(c)))
                {
                    self.candidate = true;
                }
                if self.budget.is_some() {
                    self.weight += weight(&text);
                }
            }
        }
    }

    /// 结束标记出现后扫描全文；何时重扫与 `chatStreamLane.scanBoundary` 相同。
    fn scan(&mut self) {
        if !self.candidate || self.native.has_pending() {
            return;
        }
        self.scanned = true;
        let text = &self.session.text;
        let awaiting = self.session.awaiting_receipt();
        let found = if awaiting { 0 } else { tool_return_boundary(text) };
        // 安全点不早于最近一个结构化回执。
        self.boundary = if found >= self.session.receipt_end { found } else { 0 };
        let behind = self.boundary <= self.last_boundary;
        // 批次未闭合时只等结束标记。批次外还可能是标记只到了一半，或被代码围栏挡住。
        self.masked = behind && !batch_open_at_end(text);
        let last_end = text.windows(BATCH_END.len()).rposition(|w| w == &BATCH_END[..]);
        let half = last_end.is_some_and(|at| find(text, &MARKER_CLOSE, at).is_none());
        let tail = &text[text.len().saturating_sub(BATCH_END.len() + 2)..];
        self.candidate = behind && (half || (self.masked && (awaiting || tail.iter().any(|&c| c == 60 || c == 91 || is_tick(c)))));
    }

    fn live_tokens(&self) -> f64 {
        let (mut calls, mut weight) = (self.calls, self.calls_weight);
        for call in self.native.pending() {
            calls += 1;
            weight += call_weight(call);
        }
        // JSON.stringify(calls)：两个方括号加逗号
        tokens(self.weight) + if calls > 0 { tokens(weight + calls + 1) } else { 0.0 }
    }

    /// 估算的增量不会超过收到的字节数，没到余量就不必重算；已超限后只有作废未完成的调用才会回落。
    fn measure(&mut self) -> bool {
        let Some((base, limit)) = self.budget else { return self.compression };
        let pending = self.native.has_pending();
        let due = if self.compression { self.measured_pending && !pending } else { self.unmeasured as f64 >= self.headroom };
        if !due {
            return self.compression;
        }
        self.measured_pending = pending;
        self.headroom = limit - base - self.live_tokens();
        self.unmeasured = 0;
        self.headroom <= 0.0
    }

    fn flush(&mut self) {
        self.flush_at = None;
        if self.count == 0 {
            return;
        }
        self.close_item();
        let needed = self.measure();
        let mut packet = self.open_packet();
        write!(packet, ",\"items\":[{}]", self.items).unwrap();
        self.items.clear();
        self.count = 0;
        self.bytes = 0;
        if needed != self.compression {
            self.compression = needed;
            write!(packet, ",\"over\":{needed}").unwrap();
        }
        if self.boundary > self.last_boundary && !self.native.has_pending() {
            self.last_boundary = self.boundary;
            // 是否还有新正文与排队消息一起决定要不要在这里打断；排队由主进程掌握，所以决定留给它。
            let more = !is_only_role_end(trim(&self.session.text[self.boundary..]));
            write!(packet, ",\"boundary\":[{},{more}]", self.boundary).unwrap();
        }
        if !self.native.has_pending() && self.drafts.is_empty() {
            packet.push_str(",\"clean\":true");
            self.since_state = 0;
            self.last_state = 0;
        } else if self.since_state >= STATE_EVERY.max(2 * self.last_state) {
            let from = packet.len();
            packet.push_str(",\"state\":[");
            if self.native.has_pending() {
                self.native.write_state(&mut packet);
            }
            if !self.drafts.is_empty() {
                if self.native.has_pending() {
                    packet.push(',');
                }
                self.drafts.write_state(&mut packet);
            }
            packet.push(']');
            self.since_state = 0;
            self.last_state = packet.len() - from;
        }
        packet.push('}');
        self.out.push(packet);
    }

    fn complete(&mut self, how: &str) -> Result<(), Abandon> {
        if self.done {
            return Ok(());
        }
        self.flush();
        self.done = true;
        let mut packet = self.open_packet();
        write!(packet, ",\"end\":{{\"by\":\"{how}\"").unwrap();
        if let Some(piece) = self.native.flush().map_err(|_| TOO_DEEP)? {
            packet.push_str(",\"v\":");
            write_pieces(&mut packet, std::slice::from_ref(&piece));
            self.push(piece);
        }
        let draft = !self.drafts.is_empty();
        let segments = self.session.segments.take();
        if segments.is_none() && !draft {
            packet.push_str(",\"text\":");
            write_str(&mut packet, &self.session.text);
        } else {
            // 全文就是各段正文相连，不另送一份。
            packet.push_str(",\"segments\":[");
            let whole = crate::segments::Segment::Content { start: 0, end: self.session.text.len(), receipt: false };
            let whole = if self.session.text.is_empty() { vec![] } else { vec![whole] };
            let from = packet.len();
            for segment in segments.as_ref().unwrap_or(&whole) {
                if packet.len() > from {
                    packet.push(',');
                }
                self.session.write_segment(&mut packet, segment);
            }
            if draft {
                if packet.len() > from {
                    packet.push(',');
                }
                self.drafts.write_segment(&mut packet);
            }
            packet.push(']');
        }
        packet.push_str("}}");
        self.out.push(packet);
        Ok(())
    }
}

fn is_tick(c: u16) -> bool {
    c == u16::from(b'`') || c == u16::from(b'~')
}

fn write_pieces(out: &mut String, pieces: &[Piece]) {
    out.push('[');
    for (i, piece) in pieces.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match piece {
            Piece::Text(text) => write_str(out, text),
            Piece::Calls(calls) => {
                out.push_str("{\"vcpHostedToolCalls\":");
                write_calls(out, calls.iter());
                out.push('}');
            }
        }
    }
    out.push(']');
}

fn call_weight(call: &Call) -> u64 {
    let mut json = String::new();
    write_calls(&mut json, std::iter::once(call));
    weight_str(&json) - 2
}

/// `chatRequestError.chatResponseError` 会报错的分片。
fn is_error(chunk: &Value) -> bool {
    get(chunk.get("vcp_context_budget"), "stage").and_then(Value::as_str).is_some_and(|stage| eq(stage, "outbound"))
        || chunk.get("error").is_some_and(Value::truthy)
}

/// 除一段正文或思考外不带任何信息的分片，可以与相邻的同类合并。
/// 有不认识的字段就原样送出，宁可少合并。
fn plain(chunk: &Value) -> Option<(Kind, &[u16])> {
    let Value::Obj(fields) = chunk else { return None };
    let empty = |value: &Value| *value == Value::Null;
    let mut choices = None;
    for (key, value) in fields {
        if eq(key, "choices") {
            choices = value.as_arr();
        } else if !(empty(value)
            || ["id", "object", "created", "model", "system_fingerprint", "service_tier", "provider"].iter().any(|k| eq(key, k)))
        {
            return None;
        }
    }
    let [Value::Obj(choice)] = choices? else { return None };
    let mut delta = None;
    for (key, value) in choice {
        if eq(key, "delta") {
            delta = Some(value);
        } else if !(empty(value) || (eq(key, "index") && *value == Value::Num(0.0))) {
            return None;
        }
    }
    let Some(Value::Obj(delta)) = delta else { return None };
    let mut found = None;
    for (key, value) in delta {
        let kind = if eq(key, "content") {
            Kind::Content
        } else if eq(key, "reasoning_content") {
            Kind::Reasoning
        } else if empty(value) || (eq(key, "role") && value.as_str().is_some_and(|role| eq(role, "assistant"))) {
            continue;
        } else {
            return None;
        };
        match value {
            Value::Null => {}
            Value::Str(text) if text.is_empty() => {}
            Value::Str(text) if found.is_none() => found = Some((kind, &text[..])),
            _ => return None,
        }
    }
    // 顶层或分支里若没有正文字段，JS 会退到别的字段取值；这里只认上面确认过的形状。
    found.filter(|_| nullish(chunk.get("error"), None).is_none())
}
