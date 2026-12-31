//! 上下文读数要的三样：最近一次请求的用量、这次请求的输入来源明细、后端存档生效的通知。
//! 规则与窗口的 `contextPressureReport.js`（`accept`、`sanitizeAudit`、`checkpoint`）相同：
//! 多轮工具调用时只认最后一次请求，不累加。它们只给视图，不进历史。

use std::fmt::Write;

use super::{
    js::{eq, get, nullish, write_str, Value},
    Event,
};

const KINDS: [&str; 6] = ["system", "archive", "message", "tool", "image", "other"];
const MAX_ITEMS: usize = 200;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Default)]
pub struct Meter {
    /// 最近一次请求的输入与输出。
    round: Option<(f64, f64)>,
    audit: Option<String>,
    checkpoint: Option<String>,
}

impl Meter {
    pub(super) fn input(&self) -> f64 {
        self.round.map_or(0.0, |(input, _)| input)
    }

    /// `at`：此刻这条回复已有正文的长度（UTF-16 单元），窗口据此只把之后的正文算作增量。
    pub fn observe(&mut self, chunk: &Value, at: usize, out: &mut Vec<Event>) {
        let checkpoint = checkpoint(chunk.get("vcp_checkpoint"));
        let usage = chunk.get("usage");
        let estimated = get(usage, "estimated").is_some_and(Value::truthy);
        let pick = |keys: [&str; 3]| keys.iter().map(|key| get(usage, key)).fold(None, nullish);
        let raw_input = pick(["prompt_tokens", "input_tokens", "inputTokens"]);
        let raw_output = count(pick(["completion_tokens", "output_tokens", "outputTokens"]));
        let fresh = count(raw_input).filter(|input| *input > 0.0 && !estimated);
        // 尾帧只带输出、输入省略或以 0 占位的适配器：仍是同一次请求。
        let tail = match (fresh, self.round) {
            (None, Some((input, output)))
                if !estimated && matches!(raw_input, None | Some(Value::Num(0.0))) =>
            {
                raw_output.map(|next| (input, output.max(next)))
            }
            _ => None,
        };
        let noticed = checkpoint
            .as_ref()
            .filter(|next| self.checkpoint.as_ref() != Some(next))
            .cloned();
        let Some((input, output)) = fresh
            .map(|input| (input, raw_output.unwrap_or(0.0)))
            .or(tail)
        else {
            // 只有存档通知：读数改用存档后的估算，此前那次请求的用量与明细作废。
            if let Some(notice) = noticed {
                (self.round, self.audit) = (None, None);
                self.checkpoint = Some(notice.clone());
                out.push(Event::Checkpoint(notice));
            }
            return;
        };
        let same = tail.is_some()
            || (checkpoint.is_none() && self.round.is_some_and(|(previous, _)| previous == input));
        let audit =
            audit(chunk.get("vcp_input_audit")).or_else(|| self.audit.clone().filter(|_| same));
        if let Some(notice) = noticed {
            self.checkpoint = Some(notice.clone());
            out.push(Event::Checkpoint(notice));
        }
        if audit != self.audit {
            out.push(Event::InputAudit(audit.clone()));
        }
        out.push(Event::Usage { input, output, at });
        (self.round, self.audit) = (Some((input, output)), audit);
    }

    /// 回复结束时的读数，交给主进程：`,"pressure":{"usage":…,"inputAudit":…,"checkpoint":…}`，没有的省略。
    pub fn write_facts(&self, out: &mut String) {
        let usage = self
            .round
            .map(|(input, output)| usage_json(input, output, None));
        let fields: Vec<_> = [
            ("usage", &usage),
            ("inputAudit", &self.audit),
            ("checkpoint", &self.checkpoint),
        ]
        .into_iter()
        .filter_map(|(key, value)| value.as_ref().map(|value| format!("\"{key}\":{value}")))
        .collect();
        if !fields.is_empty() {
            let _ = write!(out, ",\"pressure\":{{{}}}", fields.join(","));
        }
    }
}

pub fn usage_json(input: f64, output: f64, at: Option<usize>) -> String {
    let at = at.map(|at| format!(",\"at\":{at}")).unwrap_or_default();
    format!("{{\"inputTokens\":{input},\"outputTokens\":{output}{at}}}")
}

/// JS 的 `Number.isSafeInteger(n) && n >= 0`。
fn count(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_num)
        .filter(|n| n.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(n))
}

fn counts(out: &mut String, source: Option<&Value>, keys: &[&str], nonzero: bool) {
    for key in keys {
        if let Some(value) = count(get(source, key)).filter(|value| !nonzero || *value > 0.0) {
            let _ = write!(out, ",\"{key}\":{value}");
        }
    }
}

/// `{ tokensBefore, tokensAfter, triggerTokens?, waitTokens?, tokenParts? }`；两个必有的数不合法就不算通知。
fn checkpoint(raw: Option<&Value>) -> Option<String> {
    let (before, after) = (
        count(get(raw, "tokensBefore"))?,
        count(get(raw, "tokensAfter"))?,
    );
    let mut out = format!("{{\"tokensBefore\":{before},\"tokensAfter\":{after}");
    counts(&mut out, raw, &["triggerTokens", "waitTokens"], true);
    let parts = get(raw, "tokenParts");
    let keys = ["system", "archive", "retained", "tail"];
    if keys.iter().all(|key| count(get(parts, key)).is_some()) {
        let mut inner = String::new();
        counts(&mut inner, parts, &keys, false);
        let _ = write!(out, ",\"tokenParts\":{{{}}}", &inner[1..]);
    }
    Some(out + "}")
}

/// `{ items: [{ kind, round?, count?, chars?, tokensEstimate?, width?, height?, source?, name? }], truncated? }`；
/// 没有一项合法就当作没给。只留这些字段：明细来自后端，不把别的东西带进窗口。
fn audit(raw: Option<&Value>) -> Option<String> {
    let items = get(raw, "items")?.as_arr()?;
    let mut rows = vec![];
    for item in items.iter().take(MAX_ITEMS) {
        let Some(kind) = item.get("kind").and_then(Value::as_str) else {
            continue;
        };
        let Some(kind) = KINDS.iter().find(|known| eq(kind, known)) else {
            continue;
        };
        let mut row = format!("{{\"kind\":\"{kind}\"");
        counts(
            &mut row,
            Some(item),
            &[
                "round",
                "count",
                "chars",
                "tokensEstimate",
                "width",
                "height",
            ],
            false,
        );
        let text = |key: &str, accept: fn(&[u16]) -> bool| {
            item.get(key)
                .and_then(Value::as_str)
                .filter(|text| accept(text))
        };
        let named = text("name", is_tool_name).filter(|_| *kind == "tool");
        for (key, value) in [
            ("source", text("source", is_message_source)),
            ("name", named),
        ] {
            if let Some(value) = value {
                let _ = write!(row, ",\"{key}\":");
                write_str(&mut row, value);
            }
        }
        rows.push(row + "}");
    }
    if rows.is_empty() {
        return None;
    }
    let truncated = raw.and_then(|raw| raw.get("truncated")) == Some(&Value::Bool(true))
        || items.len() > MAX_ITEMS;
    Some(format!(
        "{{\"items\":[{}]{}}}",
        rows.join(","),
        if truncated { ",\"truncated\":true" } else { "" }
    ))
}

fn ascii(unit: u16, accept: impl Fn(u8) -> bool) -> bool {
    u8::try_from(unit).is_ok_and(accept)
}

/// `/^消息 \d{1,10}$/`
fn is_message_source(text: &[u16]) -> bool {
    let prefix: Vec<u16> = "消息 ".encode_utf16().collect();
    text.strip_prefix(prefix.as_slice()).is_some_and(|digits| {
        (1..=10).contains(&digits.len())
            && digits
                .iter()
                .all(|unit| ascii(*unit, |c| c.is_ascii_digit()))
    })
}

/// `/^[a-zA-Z_][\w-]{0,63}$/`
fn is_tool_name(text: &[u16]) -> bool {
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    match text.split_first() {
        Some((first, rest)) => {
            ascii(*first, |c| c.is_ascii_alphabetic() || c == b'_')
                && rest.len() <= 63
                && rest
                    .iter()
                    .all(|unit| ascii(*unit, |c| word(c) || c == b'-'))
        }
        None => false,
    }
}
