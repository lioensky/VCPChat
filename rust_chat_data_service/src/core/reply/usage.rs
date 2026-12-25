//! 首轮用量，规则与 `modelTrajectory.js` 的 `accumulateFirstRoundUsage` 相同：
//! 后续轮次的输入已包含本条回复的前半段，只取第一轮，避免重复计数。

use super::js::{get, nullish, Value};

#[derive(Clone, Debug, PartialEq)]
pub struct Usage {
    pub input: f64,
    pub output: Option<f64>,
}

#[derive(Default)]
pub struct FirstRound {
    usage: Option<Usage>,
    sealed: bool,
    finished: bool,
}

impl FirstRound {
    pub fn usage(&self) -> Option<&Usage> {
        self.usage.as_ref().filter(|usage| usage.input > 0.0)
    }

    pub fn observe(&mut self, chunk: &Value) {
        let choice = chunk.get("choices").and_then(Value::first);
        let delta = get(choice, "delta");
        let generating = ["content", "reasoning_content", "reasoning"].iter().any(|key| get(delta, key).is_some_and(Value::truthy))
            || get(delta, "tool_calls").and_then(Value::as_arr).is_some_and(|calls| !calls.is_empty());
        if generating && self.finished && self.usage.is_some() {
            self.sealed = true;
        }
        if let (false, Some(next)) = (self.sealed, read(chunk.get("usage"))) {
            self.merge(next);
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
        let input_changed = prev.input > 0.0 && next.input > 0.0 && next.input != prev.input;
        let output_decreased = matches!((prev.output, next.output), (Some(a), Some(b)) if b < a);
        if input_changed || output_decreased {
            self.sealed = true;
            return;
        }
        self.usage = Some(Usage {
            input: if next.input > 0.0 { next.input } else { prev.input },
            output: next.output.or(prev.output),
        });
    }
}

fn read(usage: Option<&Value>) -> Option<Usage> {
    let count = |a: &str, b: &str| {
        nullish(get(usage, a), get(usage, b)).and_then(Value::as_num).filter(|n| n.is_finite() && *n >= 0.0).map(f64::round)
    };
    if get(usage, "estimated") == Some(&Value::Bool(true)) {
        return None;
    }
    let input = count("prompt_tokens", "input_tokens");
    let output = count("completion_tokens", "output_tokens");
    (input.is_some() || output.is_some()).then(|| Usage { input: input.unwrap_or(0.0), output })
}
