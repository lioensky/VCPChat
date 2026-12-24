//! `modules/chatRequestError.js`

use crate::js::{eq, get, is_ws, nullish, trim, trim_start, truthy, u, JsStr, Value};

pub struct Failure {
    pub error: JsStr,
    pub status: Option<u16>,
}

fn status(value: Option<&Value>) -> Option<u16> {
    let n = value?.as_num()?;
    (n.fract() == 0.0 && (400.0..=599.0).contains(&n)).then_some(n as u16)
}

pub fn describe(payload: Option<&Value>, http_status: Option<u16>, fallback: &str) -> Failure {
    let nested = get(payload, "error");
    let status = http_status
        .filter(|s| (400..=599).contains(s))
        .or_else(|| status(get(nested, "status")))
        .or_else(|| status(get(payload, "status")));
    let fallback = u(fallback);
    let detail = [get(nested, "message"), get(payload, "message"), nested, payload]
        .into_iter()
        .filter_map(|v| v?.as_str())
        .find(|text| !trim(text).is_empty() && !eq(trim(text), "[object Object]"))
        .unwrap_or(&fallback);
    let mut message = Vec::new();
    for &c in trim(detail) {
        if !is_ws(c) {
            message.push(c);
        } else if message.last() != Some(&32) {
            message.push(32);
        }
    }
    message.truncate(240);
    let error = match status {
        Some(code) => [u(&format!("HTTP {code}：")), message].concat(),
        None => message,
    };
    Failure { error, status }
}

/// 上游把错误放在普通数据块里时返回失败；它会结束整条流。
pub fn response_error(payload: &Value) -> Option<Failure> {
    let stage = get(payload.get("vcp_context_budget"), "stage").and_then(Value::as_str);
    if stage.is_some_and(|s| eq(s, "outbound")) {
        let choice = payload.get("choices").and_then(Value::first);
        let text = nullish(get(get(choice, "delta"), "content"), get(get(choice, "message"), "content"));
        let error = match text.and_then(Value::as_str).filter(|t| !trim(t).is_empty()) {
            Some(text) => {
                let body = trim_start(text);
                trim(body.strip_prefix(&u("[ERROR]")[..]).unwrap_or(body)).to_vec()
            }
            None => u("请求超过上下文上限，未发送给模型。"),
        };
        return Some(Failure { error, status: None });
    }
    truthy(payload.get("error"))?;
    Some(describe(Some(payload), None, "服务端未提供错误说明"))
}
