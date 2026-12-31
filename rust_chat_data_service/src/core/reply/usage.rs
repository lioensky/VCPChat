//! 首轮用量，规则与 `modelTrajectory.js` 的 `accumulateFirstRoundUsage` 相同：
//! 后续轮次的输入已包含本条回复的前半段，只取第一轮，避免重复计数。

use std::fmt::Write;

use super::js::{get, nullish, Value};

/// 与 `normalizeUsage` 的结果同形。
#[derive(Clone, Debug, PartialEq)]
pub struct Usage {
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub total: f64,
    pub cached: Option<f64>,
    pub reasoning: Option<f64>,
}

impl Usage {
    /// `{"inputTokens":…,"outputTokens":…,"totalTokens":…,"cachedInputTokens":…,"reasoningTokens":…}`，没有的省略。
    pub fn write(&self, out: &mut String) {
        out.push('{');
        for (key, value) in [("inputTokens", self.input), ("outputTokens", self.output)] {
            if let Some(value) = value {
                let _ = write!(out, "\"{key}\":{value},");
            }
        }
        let _ = write!(out, "\"totalTokens\":{}", self.total);
        for (key, value) in [
            ("cachedInputTokens", self.cached),
            ("reasoningTokens", self.reasoning),
        ] {
            if let Some(value) = value.filter(|value| *value > 0.0) {
                let _ = write!(out, ",\"{key}\":{value}");
            }
        }
        out.push('}');
    }
}

#[derive(Default)]
pub struct FirstRound {
    usage: Option<Usage>,
    /// 流里最后一次报告的用量；多轮工具调用时与首轮不同。
    last: Option<Usage>,
    sealed: bool,
    finished: bool,
}

impl FirstRound {
    /// 首轮用量；输入为零的不可用于上下文估算。
    pub fn usage(&self) -> Option<&Usage> {
        self.usage
            .as_ref()
            .filter(|usage| usage.input.is_some_and(|input| input > 0.0))
    }

    pub fn first(&self) -> Option<&Usage> {
        self.usage.as_ref()
    }

    /// 首轮之后又报告过的用量。
    pub fn last(&self) -> Option<&Usage> {
        self.last
            .as_ref()
            .filter(|last| self.usage.as_ref() != Some(last))
    }

    pub fn observe(&mut self, chunk: &Value) {
        let choice = chunk.get("choices").and_then(Value::first);
        let delta = get(choice, "delta");
        let generating = ["content", "reasoning_content", "reasoning"]
            .iter()
            .any(|key| get(delta, key).is_some_and(Value::truthy))
            || get(delta, "tool_calls")
                .and_then(Value::as_arr)
                .is_some_and(|calls| !calls.is_empty());
        if generating && self.finished && self.usage.is_some() {
            self.sealed = true;
        }
        if let Some(next) = read(chunk.get("usage")) {
            if !self.sealed {
                self.merge(next.clone());
            }
            self.last = if self.sealed {
                Some(next)
            } else {
                self.usage.clone()
            };
        }
        if get(choice, "finish_reason").is_some_and(Value::truthy) {
            self.finished = true;
        }
    }

    fn merge(&mut self, next: Usage) {
        let Some(prev) = &self.usage else {
            self.usage = Some(next);
            return;
        };
        if let Some(merged) = merge_pair(prev, &next) {
            self.usage = Some(merged);
        } else {
            self.sealed = true;
        }
    }
}

/// 逐轮用量追踪（供主进程调用轨迹使用），切轮规则与 `modelTrajectory.js` 保持一致。
#[derive(Default)]
pub struct RoundTracker {
    round: usize,
    current: Option<Usage>,
    round_closed: bool,
    active_tools: bool,
    hosted_batches: usize,
    in_hosted_batch: bool,
    marker_tail: Vec<u16>,
}

impl RoundTracker {
    /// 处理单帧响应；有合法用量时返回 `(轮次索引, 该轮合并后用量)`。
    pub fn observe(&mut self, chunk: &Value, full_text: &[u16]) -> Option<(usize, Usage)> {
        let choice = chunk.get("choices").and_then(Value::first);
        let delta = get(choice, "delta");
        let content = get(delta, "content").and_then(Value::as_str);
        let has_text = content.is_some_and(|text| !text.is_empty());
        let has_reasoning = ["reasoning_content", "reasoning"].iter().any(|key| {
            get(delta, key)
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty())
        });
        let has_tools = get(delta, "tool_calls")
            .and_then(Value::as_arr)
            .is_some_and(|calls| !calls.is_empty());
        let has_generation = has_text || has_reasoning || has_tools;

        if (has_text || has_reasoning) && !has_tools && self.active_tools {
            self.active_tools = false;
            self.commit();
            self.round_closed = false;
        }
        if has_generation && self.round_closed {
            self.commit();
            self.round_closed = false;
        }
        // 文本协议工具循环没有原生 tool_calls 与中间 finish_reason，行首非围栏的工具结果批次起点直接标示新轮界线。
        if content.is_some_and(|text| !text.is_empty() && self.detect_hosted_batch(text, full_text))
        {
            self.active_tools = false;
            self.commit();
            self.round_closed = false;
        }
        if has_tools {
            self.active_tools = true;
        }
        if get(choice, "finish_reason").is_some_and(Value::truthy) {
            self.round_closed = true;
            self.active_tools = false;
        }

        let next = read(chunk.get("usage"))?;
        let updated = match &self.current {
            None => next,
            Some(prev) => match merge_pair(prev, &next) {
                Some(merged) => merged,
                None => {
                    self.commit();
                    next
                }
            },
        };
        self.current = Some(updated.clone());
        Some((self.round, updated))
    }

    fn commit(&mut self) {
        if self.current.take().is_some() {
            self.round += 1;
        }
    }

    /// 仅在滑窗出现批次起止标记时重扫完整正文，跳过工具回执内部与合法代码围栏。
    fn detect_hosted_batch(&mut self, delta: &[u16], full_text: &[u16]) -> bool {
        let mut window = Vec::with_capacity(self.marker_tail.len() + delta.len());
        window.extend_from_slice(&self.marker_tail);
        window.extend_from_slice(delta);
        let keep = super::regions::BATCH_START.len();
        let start = window.len().saturating_sub(keep);
        self.marker_tail.clear();
        self.marker_tail.extend_from_slice(&window[start..]);

        let trigger = if self.in_hosted_batch {
            super::regions::find(&window, &super::regions::MARKER_CLOSE, 0).is_some()
        } else {
            super::regions::find(&window, &super::regions::BATCH_START, 0).is_some()
        };
        if !trigger {
            return false;
        }
        let (count, has_open) = scan_hosted_batches(full_text);
        self.in_hosted_batch = has_open;
        if count > self.hosted_batches {
            self.hosted_batches = count;
            true
        } else {
            false
        }
    }
}

fn scan_hosted_batches(text: &[u16]) -> (usize, bool) {
    const LF: u16 = 10;
    const CR: u16 = 13;
    const TICK: u16 = b'`' as u16;
    const TILDE: u16 = b'~' as u16;
    let mut count = 0usize;
    let mut has_open = false;
    let mut fence: Option<(u16, usize)> = None;
    let mut cursor = 0usize;
    while cursor <= text.len() {
        let nl = text[cursor..]
            .iter()
            .position(|&c| c == LF)
            .map(|i| cursor + i);
        let line_end = nl.unwrap_or(text.len());
        let line = &text[cursor..line_end];
        let trimmed_end = line.strip_suffix(&[CR]).unwrap_or(line);
        if let Some((marker, open_len)) = fence {
            if closes_fence(trimmed_end, marker, open_len) {
                fence = None;
            }
        } else if let Some(opened) = opens_fence(trimmed_end, TICK, TILDE) {
            fence = Some(opened);
        } else if line.starts_with(&super::regions::BATCH_START) {
            let id_start = cursor + super::regions::BATCH_START.len();
            let id_end = id_start
                + text[id_start..line_end]
                    .iter()
                    .take_while(|&&c| c != u16::from(b']') && c != CR && c != LF)
                    .count();
            if id_end > id_start && text[id_end..].starts_with(&super::regions::MARKER_CLOSE) {
                count += 1;
                let end_token = [
                    &super::regions::BATCH_END[..],
                    &text[id_start..id_end],
                    &super::regions::MARKER_CLOSE[..],
                ]
                .concat();
                let body_start = id_end + super::regions::MARKER_CLOSE.len();
                match super::regions::find(text, &end_token, body_start) {
                    Some(end_idx) => {
                        cursor = end_idx + end_token.len();
                        continue;
                    }
                    None => {
                        has_open = true;
                        break;
                    }
                }
            } else if nl.is_none() {
                // 长批次头跨 chunk 劈开、尚未收到 ]>>> 时，暂记为开放批次待后续重扫；
                // 已换行的畸形批次头按普通行跳过，不屏蔽后续真实批次。
                has_open = true;
                break;
            }
        }
        match nl {
            Some(pos) => cursor = pos + 1,
            None => break,
        }
    }
    (count, has_open)
}

fn opens_fence(line: &[u16], tick: u16, tilde: u16) -> Option<(u16, usize)> {
    let indent = line.iter().take_while(|&&c| c == 32 || c == 9).count();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let &marker = rest.first()?;
    if marker != tick && marker != tilde {
        return None;
    }
    let len = rest.iter().take_while(|&&c| c == marker).count();
    if len < 3 {
        return None;
    }
    // 同行后续再含反引号属于单行行内代码（如 ```foo```），不开启多行代码围栏。
    if marker == tick && rest[len..].contains(&tick) {
        return None;
    }
    Some((marker, len))
}

fn closes_fence(line: &[u16], marker: u16, open_len: usize) -> bool {
    let indent = line.iter().take_while(|&&c| c == 32 || c == 9).count();
    if indent > 3 {
        return false;
    }
    let rest = &line[indent..];
    let len = rest.iter().take_while(|&&c| c == marker).count();
    len >= open_len && rest[len..].iter().all(|&c| c == 32 || c == 9)
}

fn merge_pair(prev: &Usage, next: &Usage) -> Option<Usage> {
    let positive = |count: Option<f64>| count.is_some_and(|count| count > 0.0);
    let input_changed = positive(prev.input) && positive(next.input) && next.input != prev.input;
    let output_decreased = matches!((prev.output, next.output), (Some(a), Some(b)) if b < a);
    // 尾帧省略输入或以 0 占位的适配器：总数变小不代表换了一轮。
    let input_omitted = !positive(next.input) && positive(prev.input);
    let total_decreased = !input_omitted && next.total < prev.total;
    if input_changed || output_decreased || total_decreased {
        return None;
    }
    let input = if input_omitted {
        prev.input
    } else {
        next.input.or(prev.input)
    };
    let output = next.output.or(prev.output);
    let recomputed = input.unwrap_or(0.0) + output.unwrap_or(0.0);
    Some(Usage {
        input,
        output,
        total: if input_omitted {
            next.total.max(recomputed)
        } else {
            next.total
        },
        cached: next.cached.or(prev.cached),
        reasoning: next.reasoning.or(prev.reasoning),
    })
}

fn read(usage: Option<&Value>) -> Option<Usage> {
    let number = |value: Option<&Value>| {
        value
            .and_then(Value::as_num)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(f64::round)
    };
    let count = |a: &str, b: &str| number(nullish(get(usage, a), get(usage, b)));
    let detail = |group: &str, key: &str| get(get(usage, group), key);
    if get(usage, "estimated") == Some(&Value::Bool(true)) {
        return None;
    }
    let input = count("prompt_tokens", "input_tokens");
    let output = count("completion_tokens", "output_tokens");
    let total = number(get(usage, "total_tokens"));
    if input.is_none() && output.is_none() && total.is_none() {
        return None;
    }
    let cached = [
        detail("prompt_tokens_details", "cached_tokens"),
        detail("input_tokens_details", "cached_tokens"),
        get(usage, "cache_read_input_tokens"),
        get(usage, "prompt_cache_hit_tokens"),
    ]
    .into_iter()
    .fold(None, nullish);
    let reasoning = nullish(
        detail("completion_tokens_details", "reasoning_tokens"),
        detail("output_tokens_details", "reasoning_tokens"),
    );
    Some(Usage {
        input,
        output,
        total: total.unwrap_or(input.unwrap_or(0.0) + output.unwrap_or(0.0)),
        cached: number(cached).filter(|value| *value > 0.0),
        reasoning: number(reasoning).filter(|value| *value > 0.0),
    })
}
