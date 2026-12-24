//! 单条流的状态机：SSE 行 → 归并包 → 终稿。不含时钟、线程和 IO，时间由调用方给出（毫秒）。
//! 对应 `chatHandlers.js` 的 `processStream` 加 `chatStreamLane.js` 的 `createDataLane`。

use crate::budget::{measure, prefix_tokens, tokens, weight, weight_str, Measure};
use crate::fc::{write_calls, Call, CallAssembler, Drafts, Piece};
use crate::js::{self, eq, get, nullish, trim, truthy, u, write_num, write_str, write_value, JsStr, Value};
use crate::regions::{find, leading_receipt, tool_return_boundary, BATCH_END, RESULT_END, USER_END};
use crate::request_error::{describe, response_error, Failure};
use crate::segments::{write_segment, Segment, Session};
use crate::sse::{data_of, LineDecoder};

const DIRECT_GAP_MS: f64 = 24.0;
const BATCH_MS: f64 = 12.0;
const BATCH_CHUNKS: usize = 32;
const BATCH_BYTES: usize = 65536;
const RELAY_TIMEOUT_MS: f64 = 3000.0;
/// 单行上限。JS 没有上限；这里超过就明确失败，不无界堆积。
pub const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;

pub enum Op {
    Bytes(Vec<u8>),
    Eof,
    /// 读取响应体失败
    ReadError(String),
    /// 请求没有得到响应
    RequestError(String),
    HttpError { status: u16, body: Vec<u8> },
    /// 同话题是否有排队消息等待接力
    Queue(bool),
    /// 接力中断请求被拒绝，立即收尾
    Settle,
    /// 用户停止
    Cancel,
}

/// 影子只产出意图，不执行。包的内容是与 JS `JSON.stringify(packet)` 相同的文本。
#[derive(Debug, PartialEq)]
pub enum Event {
    Packet(String),
    /// 停止后的终稿快照，由停止请求返回，不走推送
    Snapshot(String),
    /// 压缩预约（`handoff.setCompression`）
    Compression(bool),
    /// 在工具边界请求中断。终稿可能紧跟其后，执行方须先看流是否已结束
    Relay,
    /// 形状异常而被 JS 丢弃的分片，不静默
    Dropped,
}

pub struct Machine {
    id: Value,
    operation_id: Value,
    context: Value,
    timestamp: Value,
    prefix: f64,
    budget: Option<Measure>,
    limit: f64,
    handoff: bool,

    lines: LineDecoder,
    usage: Option<Usage>,
    session: Session,
    native: CallAssembler,
    drafts: Drafts,
    /// 已封存调用的 JSON 片段（逗号分隔）的字数权重与个数
    calls_weight: u64,
    calls: u64,
    weight: u64,
    receipt_from: Option<usize>,
    last_boundary: usize,
    candidate: bool,
    compression: bool,
    handed_off: bool,
    queued: bool,

    chunks: String,
    count: usize,
    bytes: usize,
    last_write: f64,
    flush_at: Option<f64>,
    relay_at: Option<f64>,
    done: bool,
    out: Vec<Event>,
}

struct Usage {
    input: Option<f64>,
    output: Option<f64>,
    total: f64,
    cached: Option<f64>,
    reasoning: Option<f64>,
}

impl Usage {
    /// `modelTrajectory.js` 的 `normalizeUsage`
    fn read(raw: Option<&Value>) -> Option<Self> {
        let number = |v: Option<&Value>| nullish(v, None).map(Value::to_number).filter(|n| n.is_finite());
        let detail = |group: &str, key: &str| get(get(raw, group), key);
        let input = number(nullish(get(raw, "prompt_tokens"), get(raw, "input_tokens")));
        let output = number(nullish(get(raw, "completion_tokens"), get(raw, "output_tokens")));
        let total = number(get(raw, "total_tokens"));
        input.or(output).or(total)?;
        let cached = [
            detail("prompt_tokens_details", "cached_tokens"),
            detail("input_tokens_details", "cached_tokens"),
            get(raw, "cache_read_input_tokens"),
            get(raw, "prompt_cache_hit_tokens"),
        ];
        let reasoning = nullish(
            detail("completion_tokens_details", "reasoning_tokens"),
            detail("output_tokens_details", "reasoning_tokens"),
        );
        Some(Usage {
            input,
            output,
            total: total.unwrap_or(input.unwrap_or(0.0) + output.unwrap_or(0.0)),
            cached: number(cached.into_iter().fold(None, nullish)).filter(|n| *n != 0.0),
            reasoning: number(reasoning).filter(|n| *n != 0.0),
        })
    }

    fn write(&self, out: &mut String) {
        let fields = [
            ("\"inputTokens\":", self.input),
            ("\"outputTokens\":", self.output),
            ("\"totalTokens\":", Some(self.total)),
            ("\"cachedInputTokens\":", self.cached),
            ("\"reasoningTokens\":", self.reasoning),
        ];
        write_numbers(out, fields);
    }
}

fn write_numbers<const N: usize>(out: &mut String, fields: [(&str, Option<f64>); N]) {
    out.push('{');
    let mut first = true;
    for (key, value) in fields.into_iter().filter_map(|(key, n)| Some((key, n?))) {
        if !std::mem::take(&mut first) {
            out.push(',');
        }
        out.push_str(key);
        write_num(out, value);
    }
    out.push('}');
}

fn field(out: &mut String, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        out.push_str(",\"");
        out.push_str(key);
        out.push_str("\":");
        write_value(out, value);
    }
}

enum End<'a> {
    Completed(Option<Usage>),
    Failed(&'a Failure),
    Cancelled,
}

impl Machine {
    /// `start`：`{messageId, operationId, context, history, config, enabled, since}`
    pub fn new(start: &Value) -> Result<Self, &'static str> {
        let id = start.get("messageId").filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).ok_or("缺少 messageId")?;
        let operation_id = start.get("operationId").filter(|v| v.as_str().is_some()).ok_or("缺少 operationId")?;
        let context = start.get("context").ok_or("缺少 context")?;
        if ["agentId", "topicId"].iter().any(|key| !context.get(key).is_some_and(|v| v.as_str().is_some() && v.truthy())) {
            return Err("context 缺少 agentId 或 topicId");
        }
        let history = start.get("history").and_then(Value::as_arr).ok_or("history 必须是数组")?;
        if history.contains(&Value::Null) {
            return Err("history 含空消息");
        }
        let own = |message: &&Value| message.get("id") == Some(id);
        let index = history.iter().position(|m| own(&m));
        let config = start.get("config");
        let limit = get(config, "contextTokenLimit").map_or(f64::NAN, Value::to_number);
        let enabled = start.get("enabled") == Some(&Value::Bool(true));
        let budget = (enabled && limit > 0.0 && limit.is_finite()).then(|| {
            let base: Vec<Value> = history.iter().filter(|m| !own(m)).cloned().collect();
            measure(&base, get(config, "systemPrompt"))
        });
        let timestamp = nullish(index.and_then(|i| history[i].get("timestamp")), start.get("since"));
        Ok(Machine {
            timestamp: timestamp.cloned().ok_or("缺少 since")?,
            prefix: prefix_tokens(&history[..index.unwrap_or(history.len())]),
            handoff: context.get("admissionToken").is_some_and(Value::truthy),
            id: id.clone(),
            operation_id: operation_id.clone(),
            context: context.clone(),
            budget,
            limit,
            lines: LineDecoder::default(),
            usage: None,
            session: Session::default(),
            native: CallAssembler::default(),
            drafts: Drafts::default(),
            calls_weight: 0,
            calls: 0,
            weight: 0,
            receipt_from: None,
            last_boundary: 0,
            candidate: false,
            compression: false,
            handed_off: false,
            queued: false,
            chunks: String::new(),
            count: 0,
            bytes: 0,
            last_write: f64::NEG_INFINITY,
            flush_at: None,
            relay_at: None,
            done: false,
            out: Vec::new(),
        })
    }

    pub fn done(&self) -> bool {
        self.done
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.out)
    }

    /// 下一个定时动作的时刻。
    pub fn deadline(&self) -> Option<f64> {
        match (self.flush_at, self.relay_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// 触发到期的定时动作；`now` 不早于 [`Self::deadline`]。
    pub fn fire(&mut self) {
        // 同一时刻时接力定时器总是先创建的。
        if self.relay_at.is_some_and(|relay| self.flush_at.is_none_or(|flush| relay <= flush)) {
            self.finish(End::Completed(None));
        } else if self.flush_at.is_some() {
            self.flush(false);
        }
    }

    pub fn step(&mut self, now: f64, op: Op) {
        if self.done {
            return;
        }
        match op {
            Op::Bytes(bytes) => self.read(now, &bytes),
            Op::Eof => {
                self.read_lines(now, true);
                if !self.done {
                    self.complete();
                }
            }
            Op::ReadError(message) => self.request_failed(&message, "VCP流读取错误"),
            Op::RequestError(message) => self.request_failed(&message, "VCP请求错误"),
            Op::HttpError { status, body } => {
                let text = String::from_utf8_lossy(&body);
                let payload = js::parse(&u(text.strip_prefix('\u{feff}').unwrap_or(&text)));
                let failure = describe(payload.as_ref(), Some(status), "服务端未提供错误说明");
                self.finish(End::Failed(&failure));
            }
            Op::Queue(pending) => self.queued = pending,
            Op::Settle => {
                if self.relay_at.is_some() {
                    self.finish(End::Completed(None));
                }
            }
            Op::Cancel => self.finish(End::Cancelled),
        }
    }

    pub fn read(&mut self, now: f64, bytes: &[u8]) {
        if self.done {
            return;
        }
        self.lines.push(bytes);
        self.read_lines(now, false);
        if !self.done && self.lines.buffered() > MAX_LINE_BYTES {
            self.request_failed("VCP流单行超过 64 MiB，已停止读取", "");
        }
    }

    fn request_failed(&mut self, message: &str, fallback: &str) {
        let error = Value::Obj(vec![(u("message"), Value::Str(u(message)))]);
        self.finish(End::Failed(&describe(Some(&error), None, fallback)));
    }

    fn complete(&mut self) {
        let usage = self.usage.take();
        self.finish(End::Completed(usage));
    }

    fn read_lines(&mut self, now: f64, end: bool) {
        let lines = self.lines.take_lines(end);
        for data in lines.split('\n').filter_map(data_of) {
            if data == "[DONE]" {
                return self.complete();
            }
            let source = u(data);
            let size = source.len() * 3;
            // JS 在读取 `null.choices` 时抛错，与坏 JSON 走同一条路。
            let chunk = if let Some(chunk) = js::parse(&source).filter(|v| *v != Value::Null) {
                if let Some(failure) = response_error(&chunk) {
                    return self.finish(End::Failed(&failure));
                }
                if self.usage.is_none() {
                    self.usage = Usage::read(chunk.get("usage"));
                }
                chunk
            } else {
                Value::Obj(vec![(u("raw"), Value::Str(source)), (u("error"), Value::Str(u("json_parse_error")))])
            };
            self.write(now, &chunk, size);
        }
    }

    fn write(&mut self, now: f64, chunk: &Value, size: usize) {
        if self.bytes + size > BATCH_BYTES {
            self.flush(false);
        }
        if let Some(preview) = chunk.get("vcp_fc_preview") {
            self.drafts.update(preview);
        } else {
            match self.native.push(chunk) {
                Ok(pieces) => pieces.into_iter().for_each(|piece| self.push(piece)),
                Err(_) => return self.out.push(Event::Dropped),
            }
        }
        self.bytes += size;
        if self.count > 0 {
            self.chunks.push(',');
        }
        write_value(&mut self.chunks, chunk);
        self.count += 1;
        let fresh = now - self.last_write >= DIRECT_GAP_MS;
        self.last_write = now;
        if fresh || (self.candidate && !self.handed_off) || self.count >= BATCH_CHUNKS || self.bytes >= BATCH_BYTES {
            self.flush(false);
        } else {
            self.flush_at.get_or_insert(now + BATCH_MS);
        }
    }

    fn push(&mut self, piece: Piece) {
        match piece {
            Piece::Calls(calls) => {
                self.drafts.clear();
                self.receipt_from = Some(self.session.text.len());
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
                if find(window, &BATCH_END, 0).or_else(|| find(window, &RESULT_END, 0)).is_some() {
                    self.candidate = true;
                }
                if self.budget.is_some() {
                    self.weight += weight(&text);
                }
            }
        }
    }

    fn over_budget(&self) -> bool {
        let Some(budget) = &self.budget else { return false };
        let (mut calls, mut call_weight_sum) = (self.calls, self.calls_weight);
        for call in self.native.pending() {
            calls += 1;
            call_weight_sum += call_weight(call);
        }
        // JSON.stringify(calls)：两个方括号加逗号
        let calls = if calls > 0 { tokens(call_weight_sum + calls + 1) } else { 0.0 };
        budget.fixed < self.limit && budget.total + tokens(self.weight) + calls >= self.limit
    }

    fn flush(&mut self, ending: bool) {
        self.flush_at = None;
        if self.count == 0 {
            return;
        }
        self.count = 0;
        self.bytes = 0;
        let chunks = std::mem::take(&mut self.chunks);
        let needed = self.over_budget();
        if needed != self.compression {
            self.compression = needed;
            if self.handoff {
                self.out.push(Event::Compression(needed));
            }
        }
        let decision = self.decide(needed);
        let mut out = String::with_capacity(chunks.len() + 256);
        out.push_str("{\"type\":\"stream-batch\",\"chunks\":[");
        out.push_str(&chunks);
        out.push(']');
        if let Some((queued, boundary)) = decision {
            out.push_str(&format!(
                ",\"decision\":{{\"needsCompression\":{needed},\"hasPending\":{queued},\"boundary\":{boundary}}}"
            ));
        }
        field(&mut out, "messageId", Some(&self.id));
        field(&mut out, "context", Some(&self.context));
        field(&mut out, "streamOperationId", Some(&self.operation_id));
        out.push_str(",\"mainLane\":true}");
        self.out.push(Event::Packet(out));
        if decision.is_some() {
            self.handed_off = true;
            self.candidate = false;
            if !ending {
                // 接力只会在写入时决定（candidate 令当次写入立即送出），此刻就是 last_write。
                self.relay_at = Some(self.last_write + RELAY_TIMEOUT_MS);
                self.out.push(Event::Relay);
            }
        }
    }

    fn decide(&mut self, needed: bool) -> Option<(bool, usize)> {
        if self.handed_off || !self.candidate || self.native.has_pending() {
            return None;
        }
        let text = &self.session.text;
        if self.receipt_from.is_some_and(|from| leading_receipt(&text[from..]).is_some()) {
            self.receipt_from = None;
        }
        let boundary = if self.receipt_from.is_none() { tool_return_boundary(text) } else { 0 };
        if boundary <= self.last_boundary {
            return None;
        }
        self.candidate = false;
        self.last_boundary = boundary;
        let has_new_text = !USER_END.starts_with(trim(&text[boundary..]));
        let queued = self.handoff && self.queued;
        (needed || (queued && !has_new_text)).then_some((queued, boundary))
    }

    fn finish(&mut self, end: End) {
        if self.done {
            return;
        }
        if matches!(end, End::Cancelled) {
            self.count = 0;
        } else {
            self.flush(true);
        }
        self.done = true;
        self.flush_at = None;
        self.relay_at = None;
        if let Some(piece) = self.native.flush() {
            self.push(piece);
        }

        let mut out = String::with_capacity(self.session.text.len() * 2 + 512);
        let (usage, failure) = match &end {
            End::Completed(usage) => (usage.as_ref(), None),
            End::Failed(failure) => (None, Some(*failure)),
            End::Cancelled => (None, None),
        };
        out.push_str(match end {
            End::Completed(_) => "{\"type\":\"end\"",
            End::Failed(_) => "{\"type\":\"error\"",
            End::Cancelled => "{\"type\":\"end\",\"cancelled\":true",
        });
        if let Some(failure) = failure {
            out.push_str(",\"error\":");
            write_str(&mut out, &failure.error);
            if let Some(status) = failure.status {
                out.push_str(&format!(",\"status\":{status}"));
            }
        }
        field(&mut out, "messageId", Some(&self.id));
        field(&mut out, "context", Some(&self.context));
        if let Some(usage) = usage {
            out.push_str(",\"usage\":");
            usage.write(&mut out);
        }
        out.push_str(",\"mainLane\":true,\"terminalMessage\":");
        self.write_message(&mut out, &end, usage, failure);
        field(&mut out, "streamOperationId", Some(&self.operation_id));
        out.push('}');
        self.out.push(if matches!(end, End::Cancelled) { Event::Snapshot(out) } else { Event::Packet(out) });
    }

    /// `buildTerminalPayload` 加 `lane.finish` 里的历史消息。
    fn write_message(&mut self, out: &mut String, end: &End, usage: Option<&Usage>, failure: Option<&Failure>) {
        let mut text = std::mem::take(&mut self.session.text);
        let mut segments = self.session.segments.take();
        let draft = !self.drafts.is_empty();
        if draft && segments.is_none() {
            segments = Some(if text.is_empty() {
                vec![]
            } else {
                vec![Segment::Content { text: text.clone(), receipt: false }]
            });
        }
        if matches!(end, End::Cancelled) && trim(&text).is_empty() && segments.is_none() {
            text = u("用户已中止消息");
        }
        let mut warning = None;
        if let Some(failure) = failure.filter(|_| !trim(&text).is_empty() || segments.is_some()) {
            let unknown = u("未知连接错误");
            let reason = if failure.error.is_empty() { &unknown } else { &failure.error };
            let note = [&u("\n\n> [!WARNING]\n> **流式响应中断**: ")[..], reason, &u("。已保存已接收的部分内容。")].concat();
            text.extend_from_slice(&note);
            warning = segments.is_some().then_some(Segment::Content { text: note, receipt: false });
        }
        let visible = trim(&text);
        let shown = segments.is_some()
            || !(visible.is_empty() || ["思考中", "Thinking...", "thinking..."].iter().any(|t| eq(visible, t)));
        let content: JsStr = if shown {
            text
        } else {
            failure.filter(|f| !f.error.is_empty()).map_or(vec![], |f| [&u("[系统错误] ")[..], &f.error].concat())
        };

        out.push_str("{\"id\":");
        write_value(out, &self.id);
        out.push_str(",\"role\":\"assistant\"");
        field(out, "agentId", self.context.get("agentId"));
        field(out, "topicId", self.context.get("topicId"));
        field(out, "name", self.context.get("agentName"));
        field(out, "timestamp", Some(&self.timestamp));
        out.push_str(",\"isThinking\":false,\"content\":");
        write_str(out, &content);
        out.push_str(match end {
            End::Completed(_) => ",\"finishReason\":\"completed\"",
            End::Failed(_) => ",\"finishReason\":\"failed\"",
            End::Cancelled => ",\"finishReason\":\"cancelled\"",
        });
        let count = |n: Option<f64>| n.filter(|n| *n >= 0.0).map(js::round);
        if let Some((usage, input)) = usage.and_then(|u| Some((u, count(u.input).filter(|n| *n > 0.0)?))) {
            out.push_str(",\"contextUsage\":");
            write_numbers(
                out,
                [
                    ("\"inputTokens\":", Some(input)),
                    ("\"outputTokens\":", count(usage.output)),
                    ("\"prefixEstimate\":", Some(js::round(self.prefix))),
                ],
            );
        }
        field(out, "admissionToken", truthy(self.context.get("admissionToken")));
        if let Some(segments) = segments {
            out.push_str(",\"assistantSegments\":[");
            for segment in &segments {
                write_segment(out, segment);
                out.push(',');
            }
            if draft {
                self.drafts.write(out);
                out.push(',');
            }
            if let Some(warning) = &warning {
                write_segment(out, warning);
                out.push(',');
            }
            if out.ends_with(',') {
                out.pop();
            }
            out.push(']');
        }
        out.push('}');
    }
}

fn call_weight(call: &Call) -> u64 {
    let mut json = String::new();
    write_calls(&mut json, std::iter::once(call));
    weight_str(&json) - 2
}
