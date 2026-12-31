//! 原生函数调用：`nativeToolCallStream.js` 的拼装，以及 `vcp_fc_preview` 草稿。

use super::js::{eq, get, nullish, parse, write_str, JsStr, ParseError, Value};
use std::fmt::Write;

#[derive(Clone, Default)]
pub struct Call {
    pub id: JsStr,
    pub kind: JsStr,
    pub name: JsStr,
    pub arguments: JsStr,
}

impl Call {
    pub fn write(&self, out: &mut String) {
        out.push_str("{\"id\":");
        write_str(out, &self.id);
        out.push_str(",\"type\":");
        write_str(out, &self.kind);
        out.push_str(",\"function\":{\"name\":");
        write_str(out, &self.name);
        out.push_str(",\"arguments\":");
        write_str(out, &self.arguments);
        out.push_str("}}");
    }
}

pub fn write_calls<'a>(out: &mut String, calls: impl Iterator<Item = &'a Call>) {
    out.push('[');
    for (i, call) in calls.enumerate() {
        if i > 0 {
            out.push(',');
        }
        call.write(out);
    }
    out.push(']');
}

pub enum Piece {
    Text(JsStr),
    Calls(Vec<Call>),
}

#[derive(Debug)]
pub enum Reject {
    /// JS 会在这里抛 TypeError，`sendStreamPayload` 记日志后丢掉整片。
    Malformed,
    /// 参数嵌套超过这里的上限。JS 没有这个上限，不能当作无效调用丢掉。
    TooDeep,
}

#[derive(Default)]
pub struct CallAssembler {
    pending: Vec<(u32, Call)>,
    invalid: bool,
}

fn slot(value: Option<&Value>) -> Option<u32> {
    let n = value?.as_num()?;
    (n.fract() == 0.0 && (0.0..1024.0).contains(&n)).then_some(n as u32)
}

impl CallAssembler {
    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty() || self.invalid
    }

    pub fn pending(&self) -> impl Iterator<Item = &Call> {
        self.pending.iter().map(|(_, call)| call)
    }

    pub fn flush(&mut self) -> Result<Option<Piece>, Reject> {
        let mut entries = std::mem::take(&mut self.pending);
        entries.sort_by_key(|(index, _)| *index);
        let calls: Vec<Call> = entries.into_iter().map(|(_, call)| call).collect();
        let unique = calls
            .iter()
            .enumerate()
            .all(|(i, a)| calls[..i].iter().all(|b| a.id != b.id));
        let mut valid = !std::mem::take(&mut self.invalid)
            && !calls.is_empty()
            && unique
            && calls.iter().all(|call| {
                !call.id.is_empty() && eq(&call.kind, "function") && !call.name.is_empty()
            });
        for call in &calls {
            valid = valid
                && match parse(&call.arguments) {
                    Err(ParseError::TooDeep) => return Err(Reject::TooDeep),
                    parsed => matches!(parsed, Ok(Value::Obj(_))),
                };
        }
        Ok(valid.then_some(Piece::Calls(calls)))
    }

    fn append(&mut self, parts: &[Value], complete: bool) {
        for (position, part) in parts.iter().enumerate() {
            let index = match nullish(part.get("index"), None) {
                None => u32::try_from(position).ok().filter(|&i| i < 1024),
                given => slot(given),
            };
            let (true, Some(index)) = (part.truthy(), index) else {
                self.invalid = true;
                continue;
            };
            let at = self
                .pending
                .iter()
                .position(|(i, _)| *i == index)
                .unwrap_or_else(|| {
                    self.pending.push((index, Call::default()));
                    self.pending.len() - 1
                });
            let call = &mut self.pending[at].1;
            for (key, target) in [("id", &mut call.id), ("type", &mut call.kind)] {
                match part.get(key) {
                    None => {}
                    Some(Value::Str(s)) if target.is_empty() || target == s => target.clone_from(s),
                    Some(_) => self.invalid = true,
                }
            }
            for (key, target) in [("name", &mut call.name), ("arguments", &mut call.arguments)] {
                match get(part.get("function"), key) {
                    None => {}
                    Some(Value::Str(s)) if complete => target.clone_from(s),
                    Some(Value::Str(s)) => target.extend_from_slice(s),
                    Some(_) => self.invalid = true,
                }
            }
        }
    }

    pub fn push(&mut self, chunk: &Value) -> Result<Vec<Piece>, Reject> {
        let choices = chunk.get("choices");
        let found = match choices {
            Some(Value::Arr(items)) => items.iter().enumerate().find(|(_, choice)| {
                matches!(
                    nullish(choice.get("index"), None),
                    None | Some(Value::Num(0.0))
                )
            }),
            // 对象自带 find 字段时 `choices.find?.()` 是在调用非函数。
            Some(other) if !matches!(nullish(other.get("find"), None), None) => {
                return Err(Reject::Malformed)
            }
            _ => None,
        };
        let choice = found
            .map(|(_, choice)| choice)
            .filter(|choice| choice.truthy());
        let text = match found {
            Some((at, _)) if choice.is_some() && at > 0 => {
                get(get(choice, "delta"), "content").and_then(Value::as_str)
            }
            _ if choice.is_none() && choices.is_some_and(Value::length_truthy) => None,
            _ => normalize_chunk(chunk),
        }
        .filter(|text| !text.is_empty());

        let calls = nullish(
            get(get(choice, "message"), "tool_calls"),
            get(get(choice, "delta"), "tool_calls"),
        );
        let mut out = Vec::new();
        if let Some(text) = text {
            // 即使上游省略 finish_reason，后续正文也是上一轮调用的边界。
            if !calls.is_some_and(Value::length_truthy) {
                out.extend(self.flush()?);
            }
            out.push(Piece::Text(text.to_vec()));
        }
        if let Some(parts) = calls.and_then(Value::as_arr) {
            self.append(parts, get(choice, "message").is_some_and(Value::truthy));
        }
        let finish = get(choice, "finish_reason").and_then(Value::as_str);
        if get(get(choice, "delta"), "vcp_tool_calls_complete") == Some(&Value::Bool(true))
            || get(get(choice, "message"), "tool_calls").is_some_and(Value::truthy)
            || finish.is_some_and(|f| eq(f, "tool_calls") || eq(f, "stop"))
        {
            out.extend(self.flush()?);
        }
        Ok(out)
    }
}

/// `contentRuntime.js` 的 `normalizeStreamChunk`；JS 的空串在这里也可能是 None。
fn normalize_chunk(chunk: &Value) -> Option<&[u16]> {
    let error = chunk.get("error");
    if error
        .and_then(Value::as_str)
        .is_some_and(|e| eq(e, "json_parse_error"))
    {
        return None;
    }
    let first = chunk.get("choices").and_then(Value::first);
    get(get(first, "delta"), "content")
        .and_then(Value::as_str)
        .or_else(|| get(chunk.get("delta"), "content").and_then(Value::as_str))
        .or_else(|| chunk.get("content").and_then(Value::as_str))
        .or_else(|| chunk.as_str())
        .or_else(|| {
            chunk
                .get("raw")
                .and_then(Value::as_str)
                .filter(|_| !error.is_some_and(Value::truthy))
        })
}

#[derive(Default)]
pub struct Drafts(Vec<(u32, JsStr, JsStr, Option<JsStr>)>);

impl Drafts {
    pub fn clear(&mut self) {
        self.0.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn update(&mut self, preview: &Value) {
        if *preview == Value::Null {
            return self.clear();
        }
        let replace = preview.get("replace").is_some_and(Value::truthy);
        for part in preview
            .get("parts")
            .and_then(Value::as_arr)
            .unwrap_or_default()
        {
            let Some(index) = slot(part.get("index")) else {
                continue;
            };
            let at = self
                .0
                .iter()
                .position(|(i, ..)| *i == index)
                .unwrap_or_else(|| {
                    let at = self.0.partition_point(|(i, ..)| *i < index);
                    self.0.insert(at, (index, Vec::new(), Vec::new(), None));
                    at
                });
            let (_, name, arguments, id) = &mut self.0[at];
            if let Some(value) = part
                .get("id")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            {
                *id = Some(value.to_vec());
            }
            for (key, target) in [("name", name), ("arguments", arguments)] {
                if let Some(text) = part.get(key).and_then(Value::as_str) {
                    if replace {
                        target.clear();
                    }
                    target.extend_from_slice(text);
                }
            }
        }
    }

    /// 仅投影渲染器能消费的字段，保留字段缺省、空串、槽位与 UTF-16 半代理。
    pub fn packet(preview: &Value) -> String {
        let mut out = String::from(if preview.get("replace").is_some_and(Value::truthy) {
            r#"{"replace":true,"parts":["#
        } else {
            r#"{"parts":["#
        });
        for part in preview
            .get("parts")
            .and_then(Value::as_arr)
            .unwrap_or_default()
        {
            let Some(index) = slot(part.get("index")) else {
                continue;
            };
            if !out.ends_with('[') {
                out.push(',');
            }
            write!(out, "{{\"index\":{index}").unwrap();
            for key in ["id", "name", "arguments"] {
                if let Some(text) = part.get(key).and_then(Value::as_str) {
                    write!(out, ",\"{key}\":").unwrap();
                    write_str(&mut out, text);
                }
            }
            out.push('}');
        }
        out.push_str("]}");
        out
    }

    /// 终稿里的草稿段。
    pub fn write_segment(&self, out: &mut String) {
        out.push_str("{\"tool_call_draft\":");
        self.write_parts(out);
        out.push_str(",\"status\":\"interrupted\"}");
    }

    pub fn json(&self) -> Option<String> {
        (!self.is_empty()).then(|| {
            let mut out = String::new();
            self.write_parts(&mut out);
            out
        })
    }

    fn write_parts(&self, out: &mut String) {
        out.push('[');
        for (i, (index, name, arguments, id)) in self.0.iter().enumerate() {
            write!(
                out,
                "{}{{\"index\":{index},\"name\":",
                if i > 0 { "," } else { "" }
            )
            .unwrap();
            write_str(out, name);
            out.push_str(",\"arguments\":");
            write_str(out, arguments);
            if let Some(value) = id {
                out.push_str(",\"id\":");
                write_str(out, value);
            }
            out.push('}');
        }
        out.push(']');
    }
}
