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
        for (key, value) in [("cachedInputTokens", self.cached), ("reasoningTokens", self.reasoning)] {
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
        self.usage.as_ref().filter(|usage| usage.input.is_some_and(|input| input > 0.0))
    }

    pub fn first(&self) -> Option<&Usage> {
        self.usage.as_ref()
    }

    /// 首轮之后又报告过的用量。
    pub fn last(&self) -> Option<&Usage> {
        self.last.as_ref().filter(|last| self.usage.as_ref() != Some(last))
    }

    pub fn observe(&mut self, chunk: &Value) {
        let choice = chunk.get("choices").and_then(Value::first);
        let delta = get(choice, "delta");
        let generating = ["content", "reasoning_content", "reasoning"].iter().any(|key| get(delta, key).is_some_and(Value::truthy))
            || get(delta, "tool_calls").and_then(Value::as_arr).is_some_and(|calls| !calls.is_empty());
        if generating && self.finished && self.usage.is_some() {
            self.sealed = true;
        }
        if let Some(next) = read(chunk.get("usage")) {
            if !self.sealed {
                self.merge(next.clone());
            }
            self.last = if self.sealed { Some(next) } else { self.usage.clone() };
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
        let positive = |count: Option<f64>| count.is_some_and(|count| count > 0.0);
        let input_changed = positive(prev.input) && positive(next.input) && next.input != prev.input;
        let output_decreased = matches!((prev.output, next.output), (Some(a), Some(b)) if b < a);
        // 尾帧省略输入或以 0 占位的适配器：总数变小不代表换了一轮。
        let input_omitted = !positive(next.input) && positive(prev.input);
        let total_decreased = !input_omitted && next.total < prev.total;
        if input_changed || output_decreased || total_decreased {
            self.sealed = true;
            return;
        }
        let input = if input_omitted { prev.input } else { next.input.or(prev.input) };
        let output = next.output.or(prev.output);
        let recomputed = input.unwrap_or(0.0) + output.unwrap_or(0.0);
        self.usage = Some(Usage {
            input,
            output,
            total: if input_omitted { next.total.max(recomputed) } else { next.total },
            cached: next.cached.or(prev.cached),
            reasoning: next.reasoning.or(prev.reasoning),
        });
    }
}

fn read(usage: Option<&Value>) -> Option<Usage> {
    let number = |value: Option<&Value>| value.and_then(Value::as_num).filter(|n| n.is_finite() && *n >= 0.0).map(f64::round);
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
    let reasoning = nullish(detail("completion_tokens_details", "reasoning_tokens"), detail("output_tokens_details", "reasoning_tokens"));
    Some(Usage {
        input,
        output,
        total: total.unwrap_or(input.unwrap_or(0.0) + output.unwrap_or(0.0)),
        cached: number(cached),
        reasoning: number(reasoning),
    })
}
