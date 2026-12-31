//! 随请求体交给核心的两个 token 估算：`prefixEstimate`（回复之前的历史，随用量一起保存）
//! 与工具往返接力用的 `budget`。对应 `chat/contextCompactionService.js` 的
//! `estimateHistoryPrefixTokens`、`measureContextTokens`。
//! 估的是历史文件与 Agent 原始提示词，不是组装出来的请求体；结果要与 JS 写进历史的旧锚点可比，规则照抄。

use super::content::strip_hidden_window;
use super::jsx::{is, is_true, number_of, starts_ci, string_of, text_of, truthy, write_value};
use super::{select, Inputs, SurfaceCompaction};
use crate::core::reply::js::{trim, u, Value};

const CHAR_DIVISOR: u64 = 3;
const IMAGE_TOKENS: u64 = 765;
const ATTACHMENTS_HIDDEN: &str = "(用户消息中的附件已从上下文隐藏)";

#[derive(Debug, PartialEq)]
pub struct Estimate {
    pub prefix_estimate: u64,
    pub budget: Option<Budget>,
}

#[derive(Debug, PartialEq)]
pub struct Budget {
    pub base: f64,
    pub limit: f64,
}

pub fn estimate(inputs: &Inputs) -> Estimate {
    // 将被换掉的消息不在这次请求里，也不算进锚点。
    let history = super::readable(inputs);
    let messages = select::effective(&history);
    let estimates: Vec<u64> = messages
        .iter()
        .map(|message| message_tokens(message))
        .collect();
    let prefix_estimate = estimates.iter().sum();
    let disabled = inputs
        .request
        .options
        .surface
        .as_ref()
        .is_some_and(|surface| surface.compaction == SurfaceCompaction::Disabled);
    let prompt_override = inputs
        .request
        .options
        .surface
        .as_ref()
        .and_then(|surface| surface.system_prompt.as_deref());
    let limit_override = inputs
        .request
        .options
        .surface
        .as_ref()
        .and_then(|surface| surface.model_params.as_ref())
        .and_then(|mp| mp.context_token_limit);
    let budget = if disabled {
        None
    } else {
        budget(
            &inputs.settings,
            &inputs.config,
            prompt_override,
            limit_override,
            &messages,
            &estimates,
        )
    };
    Estimate {
        prefix_estimate,
        budget,
    }
}

/// 只有开了压缩、设了上限、且不可压缩的部分还没超限时才有。
fn budget(
    settings: &Value,
    config: &Value,
    prompt_override: Option<&[u16]>,
    limit_override: Option<f64>,
    messages: &[&Value],
    estimates: &[u64],
) -> Option<Budget> {
    if !is_true(settings.get("enableContextCompaction")) {
        return None;
    }
    let limit = limit_override.unwrap_or_else(|| number_of(config.get("contextTokenLimit")));
    if !(limit > 0.0 && limit.is_finite()) {
        return None;
    }
    let prompt = match prompt_override {
        Some(prompt) => text_tokens(prompt),
        None => {
            let prompt = config.get("systemPrompt").filter(|prompt| prompt.truthy());
            prompt.map_or(0, |prompt| text_tokens(&string_of(Some(prompt))))
        }
    };
    let (base, fixed) = measure(messages, estimates, prompt as f64);
    (fixed < limit).then_some(Budget { base, limit })
}

/// `measureContextTokens(history, systemPrompt)`：`anchored` 即 `source === 'provider_usage'`。
pub struct Measured {
    pub total: f64,
    pub fixed: f64,
    pub anchored: bool,
}

pub fn measure_history(history: &[Value], config: &Value) -> Measured {
    let messages = select::effective(history);
    let estimates: Vec<u64> = messages
        .iter()
        .map(|message| message_tokens(message))
        .collect();
    let prompt = config.get("systemPrompt").filter(|prompt| prompt.truthy());
    let prompt = prompt.map_or(0, |prompt| text_tokens(&string_of(Some(prompt))));
    let (total, fixed) = measure(&messages, &estimates, prompt as f64);
    Measured {
        total,
        fixed,
        anchored: messages.iter().any(|message| usage(message).is_some()),
    }
}

/// 组装好的一条消息按 `estimateMessageTokens` 估：只算文字与工具调用，图片段已被滤掉。
/// 组装后的消息不带快照标记，所以快照正文也会剥一遍隐藏块，与 JS 相同。
pub fn assembled_tokens(message: &super::body::Message) -> u64 {
    let mut body = Vec::new();
    match &message.content {
        Value::Str(content) => body = content.clone(),
        Value::Arr(parts) => {
            for part in parts.iter().filter(|part| is(part.get("type"), "text")) {
                body.extend(text_of(part.get("text")));
            }
        }
        _ => {}
    }
    if !body.is_empty() {
        body = strip_hidden_window(&body);
    }
    text_tokens(&body) + call_tokens(message.tool_calls.as_ref())
}

/// 汉字按 2 个字符、其余按 1 个计（长度按 UTF-16），再除以 3 向上取整。
pub fn text_tokens(text: &[u16]) -> u64 {
    let chinese = text
        .iter()
        .filter(|unit| (0x4e00..=0x9fff).contains(*unit))
        .count();
    ((chinese + text.len()) as u64).div_ceil(CHAR_DIVISOR)
}

fn json_tokens(value: &Value) -> u64 {
    let mut out = String::new();
    write_value(&mut out, value);
    text_tokens(&u(&out))
}

fn call_tokens(calls: Option<&Value>) -> u64 {
    match calls {
        Some(calls @ Value::Arr(items)) if !items.is_empty() => json_tokens(calls),
        _ => 0,
    }
}

/// `a?.key || b?.key`
fn either<'a>(a: Option<&'a Value>, b: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    let field = |object: Option<&'a Value>| object.and_then(|o| o.get(key)).filter(|v| v.truthy());
    field(a).or_else(|| field(b))
}

/// `estimateMessageTokens`
pub fn message_tokens(message: &Value) -> u64 {
    let mut body = Vec::new();
    let mut images = 0;
    match message.get("content") {
        Some(Value::Str(content)) => body = content.clone(),
        Some(Value::Arr(parts)) => {
            for part in parts {
                if let Value::Str(part) = part {
                    body.extend_from_slice(part);
                } else if is(part.get("type"), "text") {
                    body.extend(text_of(part.get("text")));
                } else if is(part.get("type"), "image_url") {
                    images += 1;
                }
            }
        }
        None | Some(Value::Null) => {}
        Some(other) => {
            let mut out = String::new();
            write_value(&mut out, other);
            body = u(&out);
        }
    }
    if !body.is_empty() && !select::is_checkpoint(message) {
        body = strip_hidden_window(&body);
    }
    let checkpoint = message
        .get("contextCompaction")
        .and_then(|state| state.get("checkpoint"));
    if let Some(checkpoint) =
        checkpoint.filter(|v| v.truthy() && (body.is_empty() || !select::is_checkpoint(message)))
    {
        body.extend(string_of(Some(checkpoint)));
    }

    let mut calls = call_tokens(message.get("tool_calls"));
    if !matches!(message.get("tool_calls"), Some(Value::Arr(_))) {
        let segments = message
            .get("assistantSegments")
            .and_then(Value::as_arr)
            .unwrap_or_default();
        calls += segments
            .iter()
            .map(|segment| call_tokens(segment.get("tool_calls")))
            .sum::<u64>();
    }

    let attachments = message
        .get("attachments")
        .and_then(Value::as_arr)
        .unwrap_or_default();
    let mut visible = false;
    for attachment in attachments {
        let data = attachment
            .get("_fileManagerData")
            .filter(|v| v.truthy())
            .unwrap_or(attachment);
        if is_true(attachment.get("hiddenInContext")) || is_true(data.get("hiddenInContext")) {
            continue;
        }
        visible = true;
        for value in [
            attachment.get("name").filter(|v| v.truthy()),
            either(Some(data), Some(attachment), "extractedText"),
        ] {
            if let Some(value) = value {
                body.extend(string_of(Some(value)));
            }
        }
        match either(Some(data), Some(attachment), "imageFrames") {
            Some(Value::Arr(frames)) if !frames.is_empty() => images += frames.len() as u64,
            _ => {
                let kind = either(Some(attachment), Some(data), "type");
                if kind.is_some_and(|kind| starts_ci(&string_of(Some(kind)), "image/")) {
                    images += 1;
                }
            }
        }
    }
    if trim(&body).is_empty()
        && images == 0
        && !attachments.is_empty()
        && !visible
        && is(message.get("role"), "user")
    {
        body = u(ATTACHMENTS_HIDDEN);
    }
    text_tokens(&body) + calls + images * IMAGE_TOKENS
}

/// 上游随回复报回的用量：实际计费的输入，以及当时本地对它覆盖的消息的估算。
struct Usage {
    input: f64,
    prefix: Option<f64>,
}

fn usage(message: &Value) -> Option<Usage> {
    if !is(message.get("role"), "assistant") {
        return None;
    }
    let usage = message.get("contextUsage").filter(|v| truthy(Some(v)))?;
    let finite = |key: &str| {
        usage
            .get(key)
            .and_then(Value::as_num)
            .filter(|n| n.is_finite())
    };
    Some(Usage {
        input: finite("inputTokens").filter(|&n| n > 0.0)?,
        prefix: finite("prefixEstimate").filter(|&n| n >= 0.0),
    })
}

/// `measureContextTokens` 的 `(total, fixed)`；`prompt` 是系统提示词的估算。
fn measure(messages: &[&Value], estimates: &[u64], prompt: f64) -> (f64, f64) {
    let sum = |list: &[u64]| list.iter().sum::<u64>() as f64;
    let Some((index, anchor)) = messages
        .iter()
        .enumerate()
        .rev()
        .find_map(|(i, m)| Some((i, usage(m)?)))
    else {
        return (prompt + sum(estimates), prompt);
    };
    let covered_now = sum(&estimates[..index]);
    let covered = anchor.prefix.unwrap_or(covered_now);
    let rest = sum(&estimates[index..]);
    if !(covered > 0.0 && anchor.input < covered) {
        let fixed = (anchor.input - covered).max(0.0);
        return (fixed + covered_now + rest, fixed);
    }
    // 上游收到的比本地估的少（服务端缩短过旧的工具结果，或本地估高了）：
    // 保住能证实的固定开销（当前提示词，或更早一个未缩水的锚点），只按比例缩消息部分。
    let mut prior = 0.0;
    for i in (0..index).rev() {
        let Some(earlier) = usage(messages[i]) else {
            continue;
        };
        let earlier_covered = earlier.prefix.unwrap_or_else(|| sum(&estimates[..i]));
        if earlier.input >= earlier_covered {
            let candidate = earlier.input - earlier_covered;
            if candidate <= anchor.input - earlier_covered.min(covered) {
                prior = candidate;
            }
            break;
        }
    }
    let fixed = anchor.input.min(prompt).max(prior);
    let budget = (anchor.input - fixed).max(0.0);
    let scaled = if covered_now >= covered {
        budget + (covered_now - covered)
    } else {
        // 非负数上 `round` 与 `Math.round` 一致。
        (covered_now * (budget / covered)).round()
    };
    (fixed + scaled + rest, fixed)
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use crate::core::context::{inputs, Request};
    use crate::core::reply::js::parse;

    fn json(path: &Path) -> Value {
        let source = std::fs::read_to_string(path)
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        parse(&u(&source)).unwrap_or_else(|error| panic!("{}: {error:?}", path.display()))
    }

    fn budget_of(value: Option<&Value>) -> Option<Budget> {
        let number = |key: &str| value?.get(key)?.as_num();
        value.map(|_| Budget {
            base: number("base").unwrap(),
            limit: number("limit").unwrap(),
        })
    }

    fn expected(value: &Value) -> Estimate {
        Estimate {
            prefix_estimate: value.get("prefixEstimate").and_then(Value::as_num).unwrap() as u64,
            budget: budget_of(value.get("budget")),
        }
    }

    #[test]
    fn estimates_match_the_recorded_fixtures() {
        let fixtures =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/core-request/fixtures");
        let (mut checked, mut budgets, mut failed) = (0, 0, Vec::new());
        for entry in std::fs::read_dir(&fixtures)
            .expect("找不到夹具目录")
            .filter_map(Result::ok)
        {
            let dir = entry.path();
            if !dir.join("fixture.json").is_file() {
                continue;
            }
            // 在旧链路（record-base.mjs）上录的夹具只有请求体，没有随请求交给核心的估算。
            let meta = json(&dir.join("expected.meta.json"));
            if meta.get("prefixEstimate").is_none() {
                continue;
            }
            let fixture = json(&dir.join("fixture.json"));
            let topic = fixture
                .get("request")
                .and_then(|request| request.get("topic"))
                .unwrap();
            let id = |key: &str| {
                String::from_utf16_lossy(topic.get(key).and_then(Value::as_str).unwrap())
            };
            let request = Request {
                owner_id: id("ownerId"),
                topic_id: id("topicId"),
                id: "reply_x".into(),
                answers: None,
                automatic: false,
                continuation: false,
                prompt: None,
                replaces: Vec::new(),
                options: Default::default(),
            };
            let actual = estimate(&inputs::load(&dir.join("app-data"), request).unwrap());
            let expected = expected(&meta);
            checked += 1;
            budgets += usize::from(expected.budget.is_some());
            if actual != expected {
                failed.push(format!(
                    "{}: 期望 {expected:?}，实际 {actual:?}",
                    entry.file_name().to_string_lossy()
                ));
            }
        }
        println!("估算核对 {checked} 份夹具，其中带 budget 的 {budgets} 份");
        assert!(checked >= 32, "夹具不全：只找到 {checked} 份");
        assert!(
            failed.is_empty(),
            "估算与 JS 不一致：\n{}",
            failed.join("\n")
        );
    }

    /// 夹具没有覆盖到的分支（用量锚点、缩放、附件、工具调用等）；期望值由 JS 原函数算出。
    #[test]
    fn estimates_match_the_js_cases() {
        let cases = json(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/core/context/estimate.cases.json"),
        );
        let mut failed = Vec::new();
        for (index, case) in cases.as_arr().unwrap().iter().enumerate() {
            let inputs = Inputs {
                request: Request {
                    owner_id: String::new(),
                    topic_id: String::new(),
                    id: String::new(),
                    answers: None,
                    automatic: false,
                    continuation: false,
                    prompt: None,
                    replaces: Vec::new(),
                    options: Default::default(),
                },
                settings: case.get("settings").unwrap().clone(),
                config: case.get("config").unwrap().clone(),
                history: case.get("history").unwrap().clone(),
                extra: Vec::new(),
                rules_user: None,
                rules_official: None,
                songlist: None,
                guest: None,
            };
            let (actual, expected) = (estimate(&inputs), expected(case.get("expected").unwrap()));
            if actual != expected {
                let name =
                    String::from_utf16_lossy(case.get("name").and_then(Value::as_str).unwrap());
                failed.push(format!(
                    "#{index} {name}: 期望 {expected:?}，实际 {actual:?}"
                ));
            }
        }
        assert!(
            failed.is_empty(),
            "{} 例与 JS 不一致：\n{}",
            failed.len(),
            failed
                .iter()
                .take(20)
                .cloned()
                .collect::<Vec<_>>()
                .join("\n")
        );
    }
}
