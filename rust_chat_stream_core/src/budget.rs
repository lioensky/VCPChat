//! 上下文估算：`contextCompactionService.js` 与 `contextCompactionState.js` 中的计数规则。

use crate::js::{eq, get, is_ws, nullish, round, stringify, trim, trim_start, truthy, Value};

const IMAGE_TOKENS: f64 = 765.0;

/// 汉字按 2 个字符，其余按 1 个 UTF-16 单元。
pub fn weight(text: &[u16]) -> u64 {
    text.len() as u64 + text.iter().filter(|c| matches!(c, 0x4e00..=0x9fff)).count() as u64
}

pub fn weight_str(text: &str) -> u64 {
    text.chars().map(|c| c.len_utf16() as u64 + u64::from(matches!(c, '\u{4e00}'..='\u{9fff}'))).sum()
}

pub fn tokens(weight: u64) -> f64 {
    weight.div_ceil(3) as f64
}

fn weight_of(value: &Value) -> u64 {
    match value {
        Value::Str(text) => weight(text),
        other => weight(&other.to_js_string()),
    }
}

fn starts_ci(text: &[u16], prefix: &str) -> bool {
    text.len() >= prefix.len()
        && prefix.bytes().zip(text).all(|(p, &c)| u8::try_from(c).is_ok_and(|c| c.eq_ignore_ascii_case(&p)))
}

fn checkpoint(message: &Value) -> Option<&[u16]> {
    let state = message.get("contextCompaction");
    let text = |v: Option<&Value>, s: &str| v.and_then(Value::as_str).is_some_and(|v| eq(v, s));
    (text(message.get("role"), "user")
        && text(get(state, "kind"), "vchat-context-checkpoint")
        && get(state, "version") == Some(&Value::Num(1.0)))
    .then(|| get(state, "checkpoint").and_then(Value::as_str))?
}

/// 压缩模型返回的是空文本或上游错误信封。
fn is_broken(checkpoint: &[u16]) -> bool {
    let text = trim_start(checkpoint);
    if trim(text).is_empty() || starts_ci(text, "[UPSTREAM_ERROR]") {
        return true;
    }
    const STALLED: &str = "upstream_stalled";
    if starts_ci(text, STALLED) {
        return text.get(STALLED.len()).is_none_or(|&c| is_ws(c) || c == u16::from(b':') || c == '：' as u16);
    }
    let error = "\"error\"";
    text.strip_prefix(&[u16::from(b'{')]).map(trim_start).is_some_and(|rest| {
        rest.len() >= error.len()
            && eq(&rest[..error.len()], error)
            && trim_start(&rest[error.len()..]).first() == Some(&u16::from(b':'))
    })
}

fn effective(history: &[Value]) -> Vec<&Value> {
    let start = history.iter().rposition(|m| checkpoint(m).is_some_and(|c| !is_broken(c))).unwrap_or(0);
    history[start..]
        .iter()
        .filter(|m| m.truthy() && !m.get("isThinking").is_some_and(Value::truthy) && !checkpoint(m).is_some_and(is_broken))
        .collect()
}

fn call_tokens(calls: Option<&Value>) -> f64 {
    match calls {
        Some(calls @ Value::Arr(items)) if !items.is_empty() => tokens(weight_str(&stringify(calls))),
        _ => 0.0,
    }
}

pub fn message_tokens(message: &Value) -> f64 {
    let mut text = 0;
    let mut images = 0;
    match message.get("content") {
        None | Some(Value::Null) => {}
        Some(Value::Str(content)) => text += weight(content),
        Some(Value::Arr(parts)) => {
            for part in parts {
                let kind = part.get("type").and_then(Value::as_str);
                if let Some(part) = part.as_str() {
                    text += weight(part);
                } else if kind.is_some_and(|k| eq(k, "text")) {
                    text += nullish(part.get("text"), None).map_or(0, weight_of);
                } else if kind.is_some_and(|k| eq(k, "image_url")) {
                    images += 1;
                }
            }
        }
        Some(other) => text += weight_str(&stringify(other)),
    }
    text += truthy(get(message.get("contextCompaction"), "checkpoint")).map_or(0, weight_of);

    let direct = message.get("tool_calls");
    let mut calls = call_tokens(direct);
    if direct.and_then(Value::as_arr).is_none() {
        for segment in message.get("assistantSegments").and_then(Value::as_arr).unwrap_or_default() {
            calls += call_tokens(segment.get("tool_calls"));
        }
    }
    for attachment in message.get("attachments").and_then(Value::as_arr).unwrap_or_default() {
        let data = truthy(attachment.get("_fileManagerData")).unwrap_or(attachment);
        text += truthy(attachment.get("name")).map_or(0, weight_of);
        text += truthy(data.get("extractedText")).or(truthy(attachment.get("extractedText"))).map_or(0, weight_of);
        let frames = truthy(data.get("imageFrames")).or(attachment.get("imageFrames"));
        let kind = truthy(attachment.get("type")).or(truthy(data.get("type")));
        match frames.and_then(Value::as_arr) {
            Some(frames) if !frames.is_empty() => images += frames.len(),
            _ => images += usize::from(kind.is_some_and(|k| starts_ci(&k.to_js_string(), "image/"))),
        }
    }
    tokens(text) + calls + images as f64 * IMAGE_TOKENS
}

/// `estimateHistoryPrefixTokens(history, index)`，传入的是前缀本身。
pub fn prefix_tokens(prefix: &[Value]) -> f64 {
    effective(prefix).into_iter().map(message_tokens).sum()
}

pub struct Measure {
    pub total: f64,
    /// 压缩无法缩小的部分。
    pub fixed: f64,
}

pub fn measure(history: &[Value], system_prompt: Option<&Value>) -> Measure {
    let messages = effective(history);
    let estimates: Vec<f64> = messages.iter().map(|m| message_tokens(m)).collect();
    let anchor = messages.iter().enumerate().rev().find_map(|(index, message)| {
        message.get("role").and_then(Value::as_str).filter(|role| eq(role, "assistant"))?;
        let usage = message.get("contextUsage");
        let input = get(usage, "inputTokens")?.as_num().filter(|n| n.is_finite() && *n > 0.0)?;
        let prefix = get(usage, "prefixEstimate").and_then(Value::as_num).filter(|n| n.is_finite() && *n >= 0.0);
        Some((index, input, prefix))
    });
    let Some((index, input, prefix)) = anchor else {
        let fixed = truthy(system_prompt).map_or(0.0, |prompt| tokens(weight_of(prompt)));
        return Measure { total: fixed + estimates.iter().sum::<f64>(), fixed };
    };
    let covered_now: f64 = estimates[..index].iter().sum();
    let later: f64 = estimates[index..].iter().sum();
    let covered = prefix.unwrap_or(covered_now);
    if covered > 0.0 && input < covered {
        return Measure { total: round(covered_now * (input / covered)) + later, fixed: 0.0 };
    }
    let fixed = (input - covered).max(0.0);
    Measure { total: fixed + covered_now + later, fixed }
}
