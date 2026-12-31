//! 一条回复的解析：响应字节 → 正文、思考、原生调用、草稿、用量与最终内容。
//! 不含时钟、线程与 IO。

mod fc;
pub mod js;
mod meter;
mod regions;
mod relay;
mod segments;
mod sse;
mod usage;

pub(super) use fc::Drafts;
use fc::{write_calls, CallAssembler, Piece};
use js::{get, parse, trim, u, write_str, JsStr, Value};
pub use meter::usage_json;
pub use relay::Boundary;
use segments::{Segment, Session};
use sse::{data_of, LineReader};
pub use usage::Usage;

/// 单行上限；超过即失败，不无界堆积。
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
/// 非流式响应的上限。
const MAX_WHOLE_BYTES: usize = 64 * 1024 * 1024;
/// 一条流式回复收到的字节总数的上限：单行有上限，行数没有，正文、思考与调用参数都随它一直涨。
const MAX_STREAM_BYTES: usize = if cfg!(test) {
    16 * 1024 * 1024
} else {
    64 * 1024 * 1024
};
const CUT_SHORT: &str = "连接在回复结束前关闭";

#[derive(Debug, PartialEq)]
pub enum Event {
    Text(JsStr),
    Reasoning(JsStr),
    /// 一批完整的原生调用（JSON 数组）。
    Calls(String),
    /// 仅当前预览包；None 为上游显式清除，正式调用自行接管。
    Draft(Option<Value>),
    /// 最近一次请求的用量；`at` 是报告时这条回复已有正文的长度（UTF-16 单元）。
    Usage {
        input: f64,
        output: f64,
        at: usize,
    },
    /// 单轮完整用量（供主进程轨迹保序消费，不面向窗口）。
    RoundUsage {
        round: usize,
        usage: Usage,
    },
    /// 这次请求的输入来源明细（JSON 对象）；None 表示这次请求没有明细。
    InputAudit(Option<String>),
    /// 后端的上下文存档已生效（JSON 对象）。在它之前报告的用量随之作废。
    Checkpoint(String),
}

pub enum Outcome<'a> {
    Completed,
    Cancelled,
    Failed(&'a str),
}

#[derive(Default)]
pub struct Reply {
    lines: LineReader,
    session: Session,
    native: CallAssembler,
    drafts: Drafts,
    usage: usage::FirstRound,
    rounds: usage::RoundTracker,
    meter: meter::Meter,
    relay: relay::Scanner,
    done: bool,
    reported: bool,
    server_warning: bool,
    /// 最近一帧带着结束原因，其后没有新的内容。
    terminal: bool,
    /// 最近一行 `data:` 不是完整的 JSON。
    torn: bool,
    /// 已收到的字节数。
    received: usize,
    /// 非流式响应：整个响应体是一份 JSON，收齐后一次解析。
    whole: Option<Vec<u8>>,
    model: Option<String>,
    finish: Option<String>,
}

impl Reply {
    /// 收到 `[DONE]`。
    pub fn done(&self) -> bool {
        self.done
    }

    /// 请求体写明 `stream: false` 时调用：响应是一份完整的 JSON。
    pub fn expect_whole(&mut self) {
        self.whole = Some(vec![]);
    }

    /// 解析一段字节。Err 为上游在流内报告的错误，或无法继续解析的原因。
    pub fn read(&mut self, bytes: &[u8], out: &mut Vec<Event>) -> Result<(), String> {
        if let Some(body) = &mut self.whole {
            body.extend_from_slice(bytes);
            return if body.len() > MAX_WHOLE_BYTES {
                Err("响应超过 64 MiB".into())
            } else {
                Ok(())
            };
        }
        self.received += bytes.len();
        if self.received > MAX_STREAM_BYTES {
            return Err("响应超过 64 MiB".into());
        }
        self.lines.push(bytes);
        self.drain(false, out)?;
        if self.lines.partial() > MAX_LINE_BYTES {
            return Err("单行响应超过 8 MiB".into());
        }
        Ok(())
    }

    /// 连接关闭：处理没有换行的最后一行，并判断这条回复是否说完了。
    ///
    /// 后端每条正常收尾的路径（说完、工具轮数用尽、上游报错、被中止）都以 `data: [DONE]` 结束，
    /// 它是说完的凭据。没有它而最后一帧带着 `finish_reason` 的也算说完（直连的上游不一定发 `[DONE]`）；
    /// 多轮工具调用里中间几轮的 `finish_reason` 之后还有内容，不算。
    /// 两样都没有、或停在半行 JSON 上，是连接中途断了：Err，由调用方把已收到的存成中断的回复。
    pub fn end(&mut self, out: &mut Vec<Event>) -> Result<(), String> {
        if let Some(body) = self.whole.take() {
            let body = body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&body);
            // 后端不理会 `stream: false`、仍然按流返回的，照流的规矩收尾。
            if !body.starts_with(b"data:") {
                return self.accept_whole(body, out);
            }
            self.lines.push(body);
        }
        self.drain(false, out)?;
        let tail = self.lines.partial() > 0;
        self.torn = false;
        self.drain(true, out)?;
        if self.done || (self.terminal && !(tail && self.torn)) {
            Ok(())
        } else {
            Err(CUT_SHORT.into())
        }
    }

    /// 非流式响应与流式的最后一片同形，只是内容在 `message` 而不是 `delta` 里。
    fn accept_whole(&mut self, body: &[u8], out: &mut Vec<Event>) -> Result<(), String> {
        let mut response = match parse(&u(&String::from_utf8_lossy(body))) {
            Ok(response @ Value::Obj(_)) => response,
            Err(js::ParseError::TooDeep) => return Err("响应嵌套过深".into()),
            _ => return Err("响应不是有效的 JSON".into()),
        };

        let Value::Obj(fields) = &mut response else {
            unreachable!("checked above")
        };
        let choices = fields
            .iter_mut()
            .find(|(key, _)| js::eq(key, "choices"))
            .map(|(_, choices)| choices);
        if let Some(Value::Arr(choices)) = choices {
            if let Some(Value::Obj(choice)) = choices.first_mut() {
                for (key, _) in choice.iter_mut().filter(|(key, _)| js::eq(key, "message")) {
                    *key = u("delta");
                }
            }
        }
        self.absorb(&response, out)?;
        self.done = true;
        Ok(())
    }

    fn drain(&mut self, end: bool, out: &mut Vec<Event>) -> Result<(), String> {
        while !self.done {
            let Some((line, _)) = self.lines.next(end) else {
                break;
            };
            match data_of(&line) {
                Some("[DONE]") => self.done = true,
                Some(data) => self.accept(data, out)?,
                None => {}
            }
        }
        Ok(())
    }

    fn accept(&mut self, data: &str, out: &mut Vec<Event>) -> Result<(), String> {
        self.torn = false;
        let chunk = match parse(&u(data)) {
            Ok(Value::Null) => return Ok(()),
            Err(js::ParseError::Invalid) => {
                self.torn = true;
                return Ok(());
            }
            Err(js::ParseError::TooDeep) => return Err("响应嵌套过深".into()),
            Ok(chunk) => chunk,
        };
        self.absorb(&chunk, out)
    }

    pub fn reported_error(&self) -> bool {
        self.reported
    }

    fn absorb(&mut self, chunk: &Value, out: &mut Vec<Event>) -> Result<(), String> {
        if let Some(error) = refusal(chunk) {
            self.reported = true;
            return Err(error);
        }
        self.absorb_payload(chunk, out)?;
        // stop / [DONE] 只说明传输结束，不覆盖服务端明确声明的失败。
        if let Some(error) = incomplete(chunk) {
            let first = chunk.get("choices").and_then(Value::first);
            self.server_warning = get(get(first, "delta"), "content")
                .and_then(Value::as_str)
                .is_some_and(|s| {
                    trim(s).starts_with(&u("> [!WARNING]")) && self.session.text.ends_with(s)
                });
            self.reported = true;
            return Err(error);
        }
        Ok(())
    }

    fn absorb_payload(&mut self, chunk: &Value, out: &mut Vec<Event>) -> Result<(), String> {
        self.usage.observe(chunk);
        let text = |value: Option<&Value>| {
            value
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(String::from_utf16_lossy)
        };
        if let Some(model) = text(chunk.get("model")) {
            self.model = Some(model);
        }
        if let Some(preview) = chunk.get("vcp_fc_preview") {
            self.drafts.update(preview);
            if *preview == Value::Null {
                out.push(Event::Draft(None));
            } else if preview.get("parts").and_then(Value::as_arr).is_some() {
                out.push(Event::Draft(Some(preview.clone())));
            }
            if chunk.get("choices").is_none()
                && chunk.get("usage").is_none()
                && chunk.get("vcp_checkpoint").is_none()
            {
                return Ok(());
            }
        }
        let first = chunk.get("choices").and_then(Value::first);
        match text(get(first, "finish_reason")) {
            Some(finish) => {
                self.finish = Some(finish);
                self.terminal = true;
            }
            // 又来了新的一段：前面那个结束原因只是多轮里的一轮。
            None if first.is_some() => self.terminal = false,
            None => {}
        }
        let delta = get(first, "delta");
        let reasoning = get(delta, "reasoning_content").or_else(|| get(delta, "reasoning"));
        if let Some(text) = reasoning
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            push_text(out, text, true);
        }
        let pushed = match self.native.push(chunk) {
            Ok(pieces) => {
                for piece in pieces {
                    self.push(piece, out);
                }
                Ok(())
            }
            Err(fc::Reject::Malformed) => Ok(()),
            Err(fc::Reject::TooDeep) => Err("工具参数嵌套过深".into()),
        };
        // 放在正文之后：同一片里的正文算在这次报告之前。
        if let Some((round, usage)) = self.rounds.observe(chunk, &self.session.text) {
            out.push(Event::RoundUsage { round, usage });
        }
        self.meter.observe(chunk, self.session.text.len(), out);
        pushed
    }

    fn push(&mut self, piece: Piece, out: &mut Vec<Event>) {
        match piece {
            Piece::Text(text) => {
                self.session.push_text(&text);
                self.relay.text(&self.session.text, text.len());
                push_text(out, &text, false);
            }
            Piece::Calls(calls) => {
                self.drafts.clear();
                let mut json = String::new();
                write_calls(&mut json, calls.iter());
                out.push(Event::Calls(json));
                self.relay.calls(&calls);
                self.session.push_calls(calls);
            }
        }
    }

    /// 上下文预算：除本条回复外已占用的 token 与上限。
    pub fn set_budget(&mut self, base: f64, limit: f64) {
        self.relay.set_budget(base, limit);
    }

    /// 加上正在生成的内容后，上下文是否已到上限。
    pub fn over_budget(&self) -> bool {
        self.relay
            .over_budget(self.native.pending(), self.meter.input())
    }

    /// 新出现的工具返回处：可以在此中止并接续。每处只报告一次。
    pub fn boundary(&mut self) -> Option<Boundary> {
        if self.native.has_pending() {
            return None;
        }
        self.relay.scan(
            &self.session.text,
            self.session.awaiting_receipt(),
            self.session.receipt_end,
        )
    }

    /// 正在等待工具执行；期间没有数据属于正常。
    pub fn awaiting_tool(&self) -> bool {
        self.session.awaiting_receipt() || relay::ends_with_request(&self.session.text)
    }

    pub fn usage(&self) -> Option<&Usage> {
        self.usage.usage()
    }

    /// 回复结束后交给主进程的事实：`"usage":…,"lastUsage":…,"finishReason":…,"model":…,"pressure":…`，没有的省略。
    pub fn write_facts(&self, out: &mut String) {
        for (key, usage) in [
            ("usage", self.usage.first()),
            ("lastUsage", self.usage.last()),
        ] {
            if let Some(usage) = usage {
                out.push_str(&format!(",\"{key}\":"));
                usage.write(out);
            }
        }
        for (key, value) in [("finishReason", &self.finish), ("model", &self.model)] {
            if let Some(value) = value {
                out.push_str(&format!(",\"{key}\":"));
                write_str(out, &u(value));
            }
        }
        self.meter.write_facts(out);
    }

    /// 把 `"content":…`（以及需要时的 `"assistantSegments":…`）写入消息对象。
    /// 中断与出错时已收到内容的取舍沿用旧 JS 终稿的规则。
    /// 可在生成途中调用（写恢复日志），不改变解析状态。
    pub fn write_content(&self, out: &mut String, outcome: Outcome) {
        self.write_attributed(out, outcome, None);
    }

    pub fn write_attributed(&self, out: &mut String, outcome: Outcome, speaker: Option<&str>) {
        let draft = !self.drafts.is_empty();
        let segmented = self.session.segments.is_some() || draft;
        let blank = trim(&self.session.text).is_empty();
        // 停在代理对中间时，落单的一半没有意义，还会让严格的 JSON 解析失败。
        let whole_text = whole(&self.session.text);
        let mut content = whole_text.to_vec();
        let mut tail = None;
        match outcome {
            Outcome::Cancelled if blank && !segmented => content = u("用户已中止消息"),
            Outcome::Failed(error) if blank && !segmented => {
                content = u(&format!("[系统错误] {error}"))
            }
            // 工具预算告警正文已由服务器给出，不再把整段告警重复拼进中断说明。
            Outcome::Failed(_) if self.server_warning => {}
            Outcome::Failed(error) => {
                let warning = u(&format!(
                    "\n\n> [!WARNING]\n> **流式响应中断**: {error}。已保存已接收的部分内容。"
                ));
                content.extend_from_slice(&warning);
                tail = Some(warning);
            }
            _ => {}
        }
        out.push_str("\"content\":");
        let prefix = speaker
            .map(|name| u(&format!("[{name}的发言]")))
            .filter(|p| !blank && !content.starts_with(p))
            .map(|mut p| {
                p.extend(u(":\n"));
                p
            });
        if let Some(p) = &prefix {
            content.splice(..0, p.iter().copied());
        }
        write_str(out, &content);
        if !segmented {
            return;
        }
        out.push_str(",\"assistantSegments\":[");
        let whole = [Segment::Content {
            start: 0,
            end: whole_text.len(),
            receipt: false,
        }];
        let segments: &[Segment] = match &self.session.segments {
            Some(segments) => segments,
            None if self.session.text.is_empty() => &[],
            None => &whole,
        };
        let from = out.len();
        let separate = |out: &mut String| {
            if out.len() > from {
                out.push(',');
            }
        };
        if let Some(p) = prefix {
            out.push_str("{\"content\":");
            write_str(out, &p);
            out.push('}');
        }
        for segment in segments {
            separate(out);
            self.session.write_segment(out, segment);
        }
        if draft {
            separate(out);
            self.drafts.write_segment(out);
        }
        if let Some(warning) = tail {
            separate(out);
            out.push_str("{\"content\":");
            write_str(out, &warning);
            out.push('}');
        }
        out.push(']');
    }

    /// 流结束时尚未闭合的调用；完整则成为正式调用，不完整则丢弃。
    pub fn settle(&mut self, out: &mut Vec<Event>) {
        if let Ok(Some(piece)) = self.native.flush() {
            self.push(piece, out);
        }
    }
}

/// 去掉末尾落单的高位代理。
fn whole(text: &[u16]) -> &[u16] {
    match text.last() {
        Some(0xd800..=0xdbff) => &text[..text.len() - 1],
        _ => text,
    }
}

fn push_text(out: &mut Vec<Event>, text: &[u16], reasoning: bool) {
    match (out.last_mut(), reasoning) {
        (Some(Event::Text(last)), false) | (Some(Event::Reasoning(last)), true) => {
            last.extend_from_slice(text)
        }
        (_, false) => out.push(Event::Text(text.to_vec())),
        (_, true) => out.push(Event::Reasoning(text.to_vec())),
    }
}

fn incomplete(chunk: &Value) -> Option<String> {
    let stage = get(chunk.get("vcp_context_budget"), "stage").and_then(Value::as_str);
    let tool_limit = stage.is_some_and(|stage| js::eq(stage, "tool_loop"));
    if !tool_limit && !chunk.get("vcp_incomplete").is_some_and(Value::truthy) {
        return None;
    }
    let detail = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .map(trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                String::from_utf16_lossy(&s[..s.len().min(240)])
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
    };
    if tool_limit {
        let first = chunk.get("choices").and_then(Value::first);
        let hint = detail(get(get(first, "delta"), "content"));
        return Some(
            hint.map(|s| s.trim_start_matches("> [!WARNING] > ").to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "工具循环超过上下文上限".into()),
        );
    }
    let mut error =
        detail(chunk.get("vcp_incomplete_reason")).unwrap_or_else(|| "本轮回复不完整".into());
    let status = chunk.get("upstream_status");
    if let Some(code) = status
        .and_then(Value::as_num)
        .or_else(|| detail(status)?.parse().ok())
        .filter(|n| n.fract() == 0.0 && (100.0..=599.0).contains(n))
    {
        error.push_str(&format!("（HTTP {code}）"));
    }
    Some(error)
}

/// 流内错误，规则与 `chatRequestError.js` 的 `chatResponseError` 相同。
fn refusal(chunk: &Value) -> Option<String> {
    let budget = get(chunk.get("vcp_context_budget"), "stage").and_then(Value::as_str);
    if budget.is_some_and(|stage| js::eq(stage, "outbound")) {
        let first = chunk.get("choices").and_then(Value::first);
        let text = js::nullish(
            get(get(first, "delta"), "content"),
            get(get(first, "message"), "content"),
        )
        .and_then(Value::as_str)
        .map(String::from_utf16_lossy)
        .unwrap_or_default();
        let text = text.trim();
        let text = text.strip_prefix("[ERROR]").unwrap_or(text).trim();
        return Some(if text.is_empty() {
            "请求超过上下文上限，未发送给模型。".into()
        } else {
            text.into()
        });
    }
    chunk
        .get("error")
        .is_some_and(Value::truthy)
        .then(|| describe_error(Some(chunk), None))
}

/// 规则与 `describeChatRequestError` 相同。
pub fn describe_error(payload: Option<&Value>, http_status: Option<u16>) -> String {
    let nested = get(payload, "error");
    let number = |value: Option<&Value>| {
        value
            .and_then(Value::as_num)
            .filter(|n| n.fract() == 0.0 && (400.0..=599.0).contains(n))
            .map(|n| n as u16)
    };
    let status = http_status
        .filter(|status| (400..=599).contains(status))
        .or_else(|| number(get(nested, "status")))
        .or_else(|| number(get(payload, "status")));
    let detail = [
        get(nested, "message"),
        get(payload, "message"),
        nested,
        payload,
    ]
    .into_iter()
    .filter_map(|value| value.and_then(Value::as_str))
    .map(String::from_utf16_lossy)
    .find(|text| !text.trim().is_empty() && text.trim() != "[object Object]")
    .unwrap_or_else(|| "服务端未提供错误说明".into());
    let message: String = detail
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect();
    match status {
        Some(status) => format!("HTTP {status}：{message}"),
        None => message,
    }
}

#[cfg(test)]
mod tests;
