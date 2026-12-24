//! JSON 与字符串的 JS 语义。文本一律按 UTF-16 保存：偏移、长度要与 JS 相同，
//! 而且代理对可能被上游拆到两个分片里，单独一半无法用 `str` 表示。

pub type JsStr = Vec<u16>;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(JsStr),
    Arr(Vec<Value>),
    Obj(Vec<(JsStr, Value)>),
}

pub fn u(text: &str) -> JsStr {
    if text.is_ascii() {
        text.bytes().map(u16::from).collect()
    } else {
        text.encode_utf16().collect()
    }
}

pub fn eq(units: &[u16], text: &str) -> bool {
    text.encode_utf16().eq(units.iter().copied())
}

/// JS `\s` 与 `trim()` 的空白集合。
pub fn is_ws(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

pub fn trim_start(s: &[u16]) -> &[u16] {
    &s[s.iter().position(|&c| !is_ws(c)).unwrap_or(s.len())..]
}

pub fn trim(s: &[u16]) -> &[u16] {
    let s = trim_start(s);
    &s[..s.iter().rposition(|&c| !is_ws(c)).map_or(0, |i| i + 1)]
}

impl Value {
    /// `value?.[key]`：只有对象自有属性；数组和字符串的 `length` 用 [`length_truthy`]。
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Obj(entries) => entries.iter().find(|(k, _)| eq(k, key)).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn first(&self) -> Option<&Value> {
        match self {
            Value::Arr(items) => items.first(),
            other => other.get("0"),
        }
    }

    pub fn as_str(&self) -> Option<&[u16]> {
        match self {
            Value::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_arr(&self) -> Option<&[Value]> {
        match self {
            Value::Arr(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            Value::Num(n) => Some(*n),
            _ => None,
        }
    }

    pub fn truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::Str(s) => !s.is_empty(),
            _ => true,
        }
    }

    pub fn length_truthy(&self) -> bool {
        match self {
            Value::Arr(items) => !items.is_empty(),
            Value::Str(s) => !s.is_empty(),
            other => other.get("length").is_some_and(Value::truthy),
        }
    }

    /// `String(value)`
    pub fn to_js_string(&self) -> JsStr {
        match self {
            Value::Null => u("null"),
            Value::Bool(b) => u(if *b { "true" } else { "false" }),
            Value::Num(n) => u(&number_to_string(*n)),
            Value::Str(s) => s.clone(),
            Value::Arr(items) => {
                let mut out = Vec::new();
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(u16::from(b','));
                    }
                    if *item != Value::Null {
                        out.extend(item.to_js_string());
                    }
                }
                out
            }
            Value::Obj(_) => u("[object Object]"),
        }
    }

    /// `Number(value)`
    pub fn to_number(&self) -> f64 {
        match self {
            Value::Null => 0.0,
            Value::Bool(b) => f64::from(u8::from(*b)),
            Value::Num(n) => *n,
            Value::Obj(_) => f64::NAN,
            other => string_to_number(&other.to_js_string()),
        }
    }
}

/// `a ?? b`
pub fn nullish<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        None | Some(Value::Null) => b,
        some => some,
    }
}

pub fn get<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|v| v.get(key))
}

pub fn truthy(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| v.truthy())
}

fn string_to_number(text: &[u16]) -> f64 {
    let text = String::from_utf16_lossy(trim(text));
    if text.is_empty() {
        return 0.0;
    }
    let lower = text.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16u32), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits
                .chars()
                .fold(0.0, |n, c| n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap()));
        }
    }
    match text.as_str() {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Rust 另外接受 "inf"、"nan" 等写法，JS 不接受。
    if text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'.' | b'+' | b'-' | b'e' | b'E')) {
        text.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// `Number.prototype.toString()`
pub fn number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    if value.is_infinite() {
        return format!("{sign}Infinity");
    }
    let sci = format!("{:e}", value.abs());
    let (mantissa, exponent) = sci.split_once('e').unwrap();
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().unwrap() + 1;
    let body = if k <= n && n <= 21 {
        digits + &"0".repeat((n - k) as usize)
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(-n as usize))
    } else {
        let fraction = if k > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{fraction}e{}{}", &digits[..1], if n > 0 { "+" } else { "-" }, (n - 1).abs())
    };
    format!("{sign}{body}")
}

/// `Math.round(value)`，仅用于非负数。
pub fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

// ---- JSON.parse ----

/// 超过这个嵌套层数按坏 JSON 处理，避免占满共享线程的栈；V8 没有这个上限。
pub const MAX_DEPTH: usize = 1000;

struct Parser<'a> {
    s: &'a [u16],
    i: usize,
}

pub fn parse(source: &[u16]) -> Option<Value> {
    let mut p = Parser { s: source, i: 0 };
    p.space();
    let value = p.value(0)?;
    p.space();
    (p.i == source.len()).then_some(value)
}

impl Parser<'_> {
    fn peek(&self) -> u16 {
        self.s.get(self.i).copied().unwrap_or(0)
    }

    fn space(&mut self) {
        while matches!(self.peek(), 9 | 10 | 13 | 32) {
            self.i += 1;
        }
    }

    fn eat(&mut self, c: u8) -> Option<()> {
        (self.peek() == u16::from(c)).then(|| self.i += 1)
    }

    fn word(&mut self, text: &str, value: Value) -> Option<Value> {
        text.bytes().try_for_each(|c| self.eat(c))?;
        Some(value)
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > MAX_DEPTH {
            return None;
        }
        match u8::try_from(self.peek()).ok()? {
            b'"' => self.string().map(Value::Str),
            b'{' => self.object(depth),
            b'[' => {
                self.i += 1;
                let mut items = Vec::new();
                self.space();
                if self.eat(b']').is_some() {
                    return Some(Value::Arr(items));
                }
                loop {
                    self.space();
                    items.push(self.value(depth + 1)?);
                    self.space();
                    if self.eat(b',').is_none() {
                        self.eat(b']')?;
                        return Some(Value::Arr(items));
                    }
                }
            }
            b't' => self.word("true", Value::Bool(true)),
            b'f' => self.word("false", Value::Bool(false)),
            b'n' => self.word("null", Value::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn object(&mut self, depth: usize) -> Option<Value> {
        self.i += 1;
        let mut entries: Vec<(JsStr, Value)> = Vec::new();
        self.space();
        if self.eat(b'}').is_some() {
            return Some(Value::Obj(entries));
        }
        let mut integer_keys = false;
        loop {
            self.space();
            let key = self.string()?;
            self.space();
            self.eat(b':')?;
            self.space();
            let value = self.value(depth + 1)?;
            integer_keys |= array_index(&key).is_some();
            entries.push((key, value));
            self.space();
            if self.eat(b',').is_none() {
                self.eat(b'}')?;
                break;
            }
        }
        dedupe(&mut entries);
        if integer_keys {
            // JS 枚举顺序：数组下标形式的键升序在前，其余按写入顺序。
            entries.sort_by_key(|(k, _)| array_index(k).map_or(u64::MAX, u64::from));
        }
        Some(Value::Obj(entries))
    }

    fn string(&mut self) -> Option<JsStr> {
        self.eat(b'"')?;
        let mut out = Vec::new();
        loop {
            let run = self.s[self.i..].iter().position(|&c| c == 34 || c == 92 || c < 32)?;
            out.extend_from_slice(&self.s[self.i..self.i + run]);
            self.i += run;
            let c = self.peek();
            self.i += 1;
            if c == 34 {
                return Some(out);
            }
            if c != 92 {
                return None;
            }
            let escape = u8::try_from(self.peek()).ok()?;
            self.i += 1;
            out.push(match escape {
                b'"' | b'\\' | b'/' => u16::from(escape),
                b'b' => 8,
                b'f' => 12,
                b'n' => 10,
                b'r' => 13,
                b't' => 9,
                b'u' => {
                    let hex = self.s.get(self.i..self.i + 4)?;
                    self.i += 4;
                    hex.iter().try_fold(0u16, |n, &c| {
                        Some(n << 4 | char::from(u8::try_from(c).ok()?).to_digit(16)? as u16)
                    })?
                }
                _ => return None,
            });
        }
    }

    fn digits(&mut self) -> Option<()> {
        let start = self.i;
        while matches!(self.peek(), 48..=57) {
            self.i += 1;
        }
        (self.i > start).then_some(())
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.i;
        let _ = self.eat(b'-');
        if self.eat(b'0').is_none() {
            self.digits()?;
        }
        if self.eat(b'.').is_some() {
            self.digits()?;
        }
        if self.eat(b'e').or_else(|| self.eat(b'E')).is_some() {
            let _ = self.eat(b'+').or_else(|| self.eat(b'-'));
            self.digits()?;
        }
        let text: String = self.s[start..self.i].iter().map(|&c| char::from(c as u8)).collect();
        text.parse().ok().map(Value::Num)
    }
}

fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key[0] == 48 && key.len() > 1) {
        return None;
    }
    let n = key.iter().try_fold(0u64, |n, &c| matches!(c, 48..=57).then(|| n * 10 + u64::from(c - 48)))?;
    u32::try_from(n).ok().filter(|&n| n != u32::MAX)
}

/// 重复键：位置取第一次，值取最后一次。
fn dedupe(entries: &mut Vec<(JsStr, Value)>) {
    let duplicate = if entries.len() <= 16 {
        (1..entries.len()).any(|i| entries[..i].iter().any(|(k, _)| *k == entries[i].0))
    } else {
        true
    };
    if !duplicate {
        return;
    }
    let mut seen = std::collections::HashMap::new();
    let mut out: Vec<(JsStr, Value)> = Vec::with_capacity(entries.len());
    for (key, value) in entries.drain(..) {
        if let Some(&at) = seen.get(&key) {
            let slot: &mut (JsStr, Value) = &mut out[at];
            slot.1 = value;
        } else {
            seen.insert(key.clone(), out.len());
            out.push((key, value));
        }
    }
    *entries = out;
}

// ---- JSON.stringify ----

pub fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Num(n) => write_num(out, *n),
        Value::Str(s) => write_str(out, s),
        Value::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Obj(entries) => {
            out.push('{');
            for (i, (key, item)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_str(out, key);
                out.push(':');
                write_value(out, item);
            }
            out.push('}');
        }
    }
}

pub fn write_num(out: &mut String, n: f64) {
    if n.is_finite() {
        out.push_str(&number_to_string(n));
    } else {
        out.push_str("null");
    }
}

pub fn write_str(out: &mut String, s: &[u16]) {
    use std::fmt::Write;
    out.reserve(s.len() + 2);
    out.push('"');
    for unit in char::decode_utf16(s.iter().copied()) {
        match unit {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\t') => out.push_str("\\t"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\r') => out.push_str("\\r"),
            Ok(c) if c < ' ' => write!(out, "\\u{:04x}", c as u32).unwrap(),
            Ok(c) => out.push(c),
            Err(lone) => write!(out, "\\u{:04x}", lone.unpaired_surrogate()).unwrap(),
        }
    }
    out.push('"');
}

pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value);
    out
}
