//! 选出这次请求要带的历史：快照截断、条数窗口、原生调用展开成多轮。
//! 对应 `contextCompactionState.js`、`chatContextPipeline.js` 的 `selectAgentContextHistory` 与 `hostedToolHistory.js`。

use super::content::batches;
use super::jsx::{blank, is, number_of, remove, set, starts, starts_ci, string_of, truthy, ws};
use crate::core::reply::js::{trim_start, JsStr, Value};

/// `isContextCheckpoint`
pub fn is_checkpoint(message: &Value) -> bool {
    let state = message.get("contextCompaction");
    is(message.get("role"), "user")
        && is(
            state.and_then(|s| s.get("kind")),
            "vchat-context-checkpoint",
        )
        && state.and_then(|s| s.get("version")).and_then(Value::as_num) == Some(1.0)
        && state
            .and_then(|s| s.get("checkpoint"))
            .and_then(Value::as_str)
            .is_some()
}

/// 压缩模型失败时留下的快照（`checkpointFailure`）。
fn broken(message: &Value) -> bool {
    if !is_checkpoint(message) {
        return false;
    }
    let value = message
        .get("contextCompaction")
        .and_then(|s| s.get("checkpoint"))
        .and_then(Value::as_str)
        .unwrap();
    let body = trim_start(value);
    if body.is_empty() || starts_ci(body, "[upstream_error]") {
        return true;
    }
    // `upstream_stalled(?=$|[\s:：])`
    if starts_ci(body, "upstream_stalled")
        && body
            .get(16)
            .is_none_or(|&c| ws(c) || c == 58 || c == 0xff1a)
    {
        return true;
    }
    // `^\{\s*"error"\s*:`
    let Some(rest) = body.strip_prefix(&[123]) else {
        return false;
    };
    let rest = trim_start(rest);
    starts(rest, "\"error\"") && trim_start(&rest[7..]).first() == Some(&58)
}

/// 发出的历史从最新的可用快照开始（`effectiveContextHistory`）。
pub fn effective(history: &[Value]) -> Vec<&Value> {
    let start = history
        .iter()
        .rposition(|message| is_checkpoint(message) && !broken(message))
        .unwrap_or(0);
    history[start..]
        .iter()
        .filter(|message| {
            message.truthy() && !truthy(message.get("isThinking")) && !broken(message)
        })
        .collect()
}

/// `normalizeAgentContextWindowSize(...) !== null`：Agent 设了有效的条数窗口。
pub fn windowed(config: &Value) -> bool {
    let size = match config.get("contextMessageWindowSize") {
        Some(Value::Str(text)) if text.is_empty() => return false,
        value @ Some(Value::Num(_) | Value::Str(_)) => number_of(value),
        _ => return false,
    };
    size.fract() == 0.0 && (1.0..=10000.0).contains(&size)
}

/// Agent 设置的条数窗口（`selectAgentContextHistory`）；不能从孤立的工具结果开始。
pub fn window<'a>(history: Vec<&'a Value>, config: &Value) -> Vec<&'a Value> {
    let size = match config.get("contextMessageWindowSize") {
        Some(Value::Str(text)) if text.is_empty() => return history,
        value @ Some(Value::Num(_) | Value::Str(_)) => number_of(value),
        _ => return history,
    };
    if size.fract() != 0.0 || !(1.0..=10000.0).contains(&size) || history.len() <= size as usize {
        return history;
    }
    let mut start = history.len() - size as usize;
    while history
        .get(start)
        .is_some_and(|m| is(m.get("role"), "tool") || truthy(m.get("tool_call_id")))
    {
        start += 1;
    }
    history[start..].to_vec()
}

struct Receipt {
    receipt: JsStr,
    rest: JsStr,
}

/// `splitLeadingReceipt`：开头紧跟一份完整回执时把它切出来。
fn leading_receipt(source: &[u16]) -> Option<Receipt> {
    const OPEN: &str = "<<<[ROLE_DIVIDE_USER]>>>";
    const CLOSE: &str = "<<<[END_ROLE_DIVIDE_USER]>>>";
    let body = trim_start(source);
    let wrapped = starts(body, OPEN);
    let body = if wrapped {
        trim_start(&body[OPEN.len()..])
    } else {
        body
    };
    let start = source.len() - body.len();
    if !starts(body, "<<<[VCP_TOOL_BATCH_START:") {
        return None;
    }
    let batch = batches(source)
        .into_iter()
        .next()
        .filter(|batch| batch.closed && batch.start == start)?;
    let mut end = batch.end;
    if wrapped {
        // `^\s*<<<[END_ROLE_DIVIDE_USER]>>>[ \t]*(?:\r?\n|$)`，没有 m 标志。
        let tail = trim_start(&source[batch.end..]);
        if !starts(tail, CLOSE) {
            return None;
        }
        let mut at = source.len() - tail.len() + CLOSE.len();
        at += source[at..]
            .iter()
            .take_while(|&&c| c == 32 || c == 9)
            .count();
        end = match (source.get(at), source.get(at + 1)) {
            (None, _) => at,
            (Some(&10), _) => at + 1,
            (Some(&13), Some(&10)) => at + 2,
            _ => return None,
        };
    }
    Some(Receipt {
        receipt: source[batch.start..batch.end].to_vec(),
        rest: source[end..].to_vec(),
    })
}

struct Turn {
    content: JsStr,
    /// 这一轮以原生调用结束时，随后的回执。
    receipt: Option<JsStr>,
}

/// `splitHostedAssistantTurns`
fn turns(segments: &[Value]) -> Vec<Turn> {
    let mut out = Vec::new();
    let mut content: JsStr = Vec::new();
    let mut pending = false;
    for segment in segments {
        if segment
            .get("tool_calls")
            .and_then(Value::as_arr)
            .is_some_and(|calls| !calls.is_empty())
        {
            // 上一组调用没等到回执：它前面的正文单独成一轮。调用之前的正文则留给这一组。
            if pending {
                if !blank(&content) {
                    out.push(Turn {
                        content: std::mem::take(&mut content),
                        receipt: None,
                    });
                }
                content.clear();
            }
            pending = true;
            continue;
        }
        let Some(piece) = segment.get("content").and_then(Value::as_str) else {
            continue;
        };
        if !pending {
            content.extend_from_slice(piece);
            continue;
        }
        pending = false;
        match leading_receipt(piece) {
            Some(sealed) => {
                out.push(Turn {
                    content: std::mem::replace(&mut content, sealed.rest),
                    receipt: Some(sealed.receipt),
                });
            }
            None => {
                if !blank(&content) {
                    out.push(Turn {
                        content: std::mem::take(&mut content),
                        receipt: None,
                    });
                }
                // 带角色包裹或批次开头的是没收完的回执，不当作正文重放。
                let body = trim_start(piece);
                let partial = starts(body, "<<<[ROLE_DIVIDE_USER")
                    || starts(body, "<<<[VCP_TOOL_BATCH_START");
                content = if partial { Vec::new() } else { piece.to_vec() };
            }
        }
    }
    if !blank(&content) {
        out.push(Turn {
            content,
            receipt: None,
        });
    }
    out
}

/// 一条分段保存的助手消息展开成“助手正文 / 用户回执”多轮（`expandHostedHistoryMessage`）。
pub fn expand_hosted(message: &Value) -> Vec<Value> {
    let Some(segments) = message
        .get("assistantSegments")
        .and_then(Value::as_arr)
        .filter(|_| is(message.get("role"), "assistant"))
    else {
        return vec![message.clone()];
    };
    let mut base = message.clone();
    for key in [
        "assistantSegments",
        "tool_calls",
        "tool_call_id",
        "function_call",
    ] {
        remove(&mut base, key);
    }
    let flat: JsStr = segments
        .iter()
        .flat_map(|segment| match segment.get("content") {
            None | Some(Value::Null) => Vec::new(),
            some => string_of(some),
        })
        .collect();
    if base
        .get("content")
        .and_then(Value::as_str)
        .is_some_and(|content| content != flat)
    {
        return vec![base];
    }
    let with = |content: JsStr, clear: bool| {
        let mut entry = base.clone();
        set(&mut entry, "content", Value::Str(content));
        if clear {
            set(&mut entry, "attachments", Value::Arr(Vec::new()));
        }
        entry
    };
    let has_attachments = base.get("attachments").is_some_and(Value::length_truthy);
    let mut projected = Vec::new();
    let mut has_assistant = false;
    for turn in turns(segments) {
        if !blank(&turn.content) || (!has_assistant && has_attachments) {
            projected.push(with(turn.content, has_assistant));
            has_assistant = true;
        }
        if let Some(receipt) = turn.receipt {
            projected.push(super::jsx::obj(vec![
                ("role", super::jsx::text("user")),
                ("content", Value::Str(receipt)),
            ]));
        }
    }
    if !has_assistant && has_attachments {
        projected.insert(0, with(Vec::new(), false));
    }
    projected
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::reply::js::u;

    #[test]
    fn a_receipt_needs_its_closing_line() {
        let batch = "<<<[VCP_TOOL_BATCH_START:a]>>>\nx\n<<<[VCP_TOOL_BATCH_END:a]>>>";
        let wrapped =
            format!("\n<<<[ROLE_DIVIDE_USER]>>>\n{batch}\n<<<[END_ROLE_DIVIDE_USER]>>>\n后文");
        let sealed = leading_receipt(&u(&wrapped)).unwrap();
        assert_eq!(String::from_utf16(&sealed.receipt).unwrap(), batch);
        assert_eq!(String::from_utf16(&sealed.rest).unwrap(), "后文");
        assert!(leading_receipt(&u(&wrapped.replace(">>>\n后文", ">>>后文"))).is_none());
        assert!(leading_receipt(&u(&format!("正文{batch}"))).is_none());
    }
}
