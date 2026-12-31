//! `core/reply/js.rs` 之外还要用到的 JS 语义：类型转换、数字的写法、`JSON.stringify`、字符串查找、日期。
//! 请求体要与 JS 逐字节相同，这里的每个函数都对应一个 JS 内建行为，不能按 Rust 的习惯简化。

use crate::core::reply::js::{is_ws, trim, u, write_str, JsStr, Value};

pub const LF: u16 = 10;

pub fn find(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return (from <= text.len()).then_some(from);
    }
    let mut at = from;
    while at + needle.len() <= text.len() {
        at += text[at..=text.len() - needle.len()]
            .iter()
            .position(|&c| c == needle[0])?;
        if text[at..].starts_with(needle) {
            return Some(at);
        }
        at += 1;
    }
    None
}

pub fn rfind(text: &[u16], needle: &[u16]) -> Option<usize> {
    (0..=text.len().checked_sub(needle.len())?)
        .rev()
        .find(|&at| text[at..].starts_with(needle))
}

pub fn has(text: &[u16], needle: &str) -> bool {
    find(text, &u(needle), 0).is_some()
}

/// 正则里 `^`、`$`（m 标志）认的行结束符。
pub fn is_line_end(c: u16) -> bool {
    matches!(c, 10 | 13 | 0x2028 | 0x2029)
}

fn lower(c: u16) -> u16 {
    if (65..=90).contains(&c) {
        c + 32
    } else {
        c
    }
}

/// 不带 u 标志的 i：只有 ASCII 字母互相匹配。`needle` 须为小写。
pub fn starts_ci(text: &[u16], needle: &str) -> bool {
    let mut rest = text.iter();
    needle
        .encode_utf16()
        .all(|n| rest.next().is_some_and(|&c| lower(c) == n))
}

pub fn starts(text: &[u16], needle: &str) -> bool {
    let mut rest = text.iter();
    needle.encode_utf16().all(|n| rest.next() == Some(&n))
}

/// `/\n{3,}/g` → `\n\n`
pub fn collapse_newlines(text: &[u16]) -> JsStr {
    let mut out = Vec::with_capacity(text.len());
    let mut run = 0;
    for &c in text {
        run = if c == LF { run + 1 } else { 0 };
        if run < 3 {
            out.push(c);
        }
    }
    out
}

pub fn blank(text: &[u16]) -> bool {
    trim(text).is_empty()
}

pub fn truthy(value: Option<&Value>) -> bool {
    value.is_some_and(Value::truthy)
}

/// `a === b`，只用于原始值（对象之间比较的是身份，这里一律不等）。
pub fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Num(a)), Some(Value::Num(b))) => a == b,
        (Some(Value::Str(a)), Some(Value::Str(b))) => a == b,
        _ => false,
    }
}

pub fn is(value: Option<&Value>, text: &str) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| crate::core::reply::js::eq(s, text))
}

pub fn is_true(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Bool(true)))
}

pub fn str_of(value: Option<&Value>) -> Option<&[u16]> {
    value.and_then(Value::as_str)
}

/// `String(value)`，也是模板字符串里的转换。
pub fn string_of(value: Option<&Value>) -> JsStr {
    match value {
        None => u("undefined"),
        Some(Value::Null) => u("null"),
        Some(Value::Bool(b)) => u(if *b { "true" } else { "false" }),
        Some(Value::Num(n)) => u(&number_text(*n)),
        Some(Value::Str(s)) => s.clone(),
        Some(Value::Arr(items)) => {
            let mut out = Vec::new();
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(44);
                }
                if !matches!(item, Value::Null) {
                    out.extend(string_of(Some(item)));
                }
            }
            out
        }
        Some(Value::Obj(_)) => u("[object Object]"),
    }
}

/// `typeof value === 'string' ? value : (value == null ? '' : String(value))`
pub fn text_of(value: Option<&Value>) -> JsStr {
    match value {
        None | Some(Value::Null) => Vec::new(),
        some => string_of(some),
    }
}

/// `Number(value)`
pub fn number_of(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Obj(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Num(n)) => *n,
        Some(Value::Str(s)) => number_of_str(s),
        some @ Some(Value::Arr(_)) => number_of_str(&string_of(some)),
    }
}

fn ascii(text: &[u16]) -> Option<String> {
    text.iter()
        .map(|&c| u8::try_from(c).ok().filter(u8::is_ascii).map(char::from))
        .collect()
}

/// 十进制字面量的最长前缀，整理成 Rust 能解析的写法。`whole` 要求用完全部字符。
fn decimal_prefix(text: &str, whole: bool) -> Option<f64> {
    let bytes = text.as_bytes();
    let mut at = 0;
    let negative = match bytes.first() {
        Some(b'-') => {
            at = 1;
            true
        }
        Some(b'+') => {
            at = 1;
            false
        }
        _ => false,
    };
    let sign = if negative { -1.0 } else { 1.0 };
    if text[at..].starts_with("Infinity") {
        return (!whole || at + 8 == bytes.len()).then_some(sign * f64::INFINITY);
    }
    let digits = |from: usize| {
        bytes[from..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count()
    };
    let int = digits(at);
    let mut end = at + int;
    let mut frac = 0;
    if bytes.get(end) == Some(&b'.') {
        frac = digits(end + 1);
        if int > 0 || frac > 0 {
            end += 1 + frac;
        }
    }
    if int == 0 && frac == 0 {
        return None;
    }
    let mantissa_end = end;
    let mut exponent = "";
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let signed = usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let size = digits(end + 1 + signed);
        if size > 0 {
            exponent = &text[end + 1..end + 1 + signed + size];
            end += 1 + signed + size;
        }
    }
    if whole && end != bytes.len() {
        return None;
    }
    let mantissa = &text[at..mantissa_end];
    let (int_part, frac_part) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let clean = format!(
        "{}.{}e{}",
        if int_part.is_empty() { "0" } else { int_part },
        if frac_part.is_empty() { "0" } else { frac_part },
        if exponent.is_empty() { "0" } else { exponent }
    );
    clean.parse::<f64>().ok().map(|n| sign * n)
}

/// `Number("...")`
pub fn number_of_str(text: &[u16]) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    let Some(text) = ascii(text) else {
        return f64::NAN;
    };
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return digits
                .chars()
                .try_fold(0.0, |n, c| {
                    c.to_digit(radix)
                        .map(|d| n * f64::from(radix) + f64::from(d))
                })
                .filter(|_| !digits.is_empty())
                .unwrap_or(f64::NAN);
        }
    }
    decimal_prefix(&text, true).unwrap_or(f64::NAN)
}

fn leading(text: &[u16]) -> String {
    let text = crate::core::reply::js::trim_start(text);
    text.iter()
        .map_while(|&c| u8::try_from(c).ok().filter(u8::is_ascii).map(char::from))
        .collect()
}

/// `Number.parseFloat(value)`
pub fn parse_float(value: Option<&Value>) -> f64 {
    decimal_prefix(&leading(&string_of(value)), false).unwrap_or(f64::NAN)
}

/// `Number.parseInt(value, 10)`
pub fn parse_int(value: Option<&Value>) -> f64 {
    let text = leading(&string_of(value));
    let (sign, digits) = match text.as_bytes().first() {
        Some(b'-') => (-1.0, &text[1..]),
        Some(b'+') => (1.0, &text[1..]),
        _ => (1.0, &text[..]),
    };
    let size = digits.bytes().take_while(u8::is_ascii_digit).count();
    if size == 0 {
        return f64::NAN;
    }
    digits[..size].parse::<f64>().map_or(f64::NAN, |n| sign * n)
}

/// `String(number)`
pub fn number_text(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    if n == 0.0 {
        return "0".into();
    }
    // Rust 的 `{:e}` 给出能还原该数的最短数字串，与 JS 的规定一致；JS 只是排版不同。
    let scientific = format!("{:e}", n.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap();
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let point = exponent.parse::<i32>().unwrap() + 1;
    let size = digits.len() as i32;
    let body = if size <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - size) as usize))
    } else if 0 < point && point <= 21 {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if size == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    if n < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// `JSON.stringify(value)`；对象的键按保存的顺序写出。
pub fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Num(n) if n.is_finite() => out.push_str(&number_text(*n)),
        Value::Num(_) => out.push_str("null"),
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

pub fn obj(entries: Vec<(&str, Value)>) -> Value {
    Value::Obj(
        entries
            .into_iter()
            .map(|(key, value)| (u(key), value))
            .collect(),
    )
}

pub fn text(value: &str) -> Value {
    Value::Str(u(value))
}

/// `object[key] = value`：已有的键留在原位。
pub fn set(object: &mut Value, key: &str, value: Value) {
    let Value::Obj(entries) = object else { return };
    let key = u(key);
    match entries.iter_mut().find(|(k, _)| *k == key) {
        Some(slot) => slot.1 = value,
        None => entries.push((key, value)),
    }
}

pub fn remove(object: &mut Value, key: &str) {
    if let Value::Obj(entries) = object {
        let key = u(key);
        entries.retain(|(k, _)| *k != key);
    }
}

/// `{ ...value }`：非对象展开后没有自有属性（字符串除外，按下标展开）。
pub fn spread(value: Option<&Value>) -> Vec<(JsStr, Value)> {
    match value {
        Some(Value::Obj(entries)) => entries.clone(),
        Some(Value::Arr(items)) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (u(&i.to_string()), v.clone()))
            .collect(),
        Some(Value::Str(s)) => s
            .iter()
            .enumerate()
            .map(|(i, &c)| (u(&i.to_string()), Value::Str(vec![c])))
            .collect(),
        _ => Vec::new(),
    }
}

/// `{ ...a, ...b }`
pub fn merge(a: Vec<(JsStr, Value)>, b: Vec<(JsStr, Value)>) -> Value {
    let mut out = Value::Obj(a);
    let Value::Obj(entries) = &mut out else {
        unreachable!()
    };
    for (key, value) in b {
        match entries.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = value,
            None => entries.push((key, value)),
        }
    }
    out
}

// ---- 替换串 ----

/// `text.replace(/literal/g, replacement)`：模式是不含分组的字面量，替换串里的 `$$`、`$&`、`` $` ``、`$'` 仍然生效。
pub fn replace_literal_all(text: &[u16], needle: &[u16], replacement: &[u16]) -> JsStr {
    let mut out = Vec::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(at) = find(text, needle, cursor).filter(|_| !needle.is_empty()) {
        out.extend_from_slice(&text[cursor..at]);
        let mut rest = replacement;
        while let Some((&c, tail)) = rest.split_first() {
            rest = tail;
            match (c, tail.first()) {
                (36, Some(36)) => out.push(36),
                (36, Some(38)) => out.extend_from_slice(needle),
                (36, Some(96)) => out.extend_from_slice(&text[..at]),
                (36, Some(39)) => out.extend_from_slice(&text[at + needle.len()..]),
                _ => {
                    out.push(c);
                    continue;
                }
            }
            rest = &tail[1..];
        }
        cursor = at + needle.len();
    }
    out.extend_from_slice(&text[cursor..]);
    out
}

// ---- 日期 ----

const DAY: f64 = 86_400_000.0;

/// 自 1970-01-01 起的天数 → (年, 月, 日)。
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `new Date(ms)` 的时间值；超出范围时无效。
pub fn time_clip(ms: f64) -> Option<f64> {
    (ms.is_finite() && ms.abs() <= 8.64e15).then(|| ms.trunc() + 0.0)
}

pub struct Fields {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    pub milli: u32,
}

pub fn fields(time: f64) -> Fields {
    let days = (time / DAY).floor();
    let rest = (time - days * DAY) as u32;
    let (year, month, day) = civil(days as i64);
    Fields {
        year,
        month,
        day,
        hour: rest / 3_600_000,
        minute: rest / 60_000 % 60,
        second: rest / 1000 % 60,
        milli: rest % 1000,
    }
}

/// `new Date(ms).toISOString()`；无效日期在 JS 里抛错。
pub fn iso_string(ms: f64) -> Option<String> {
    let f = fields(time_clip(ms)?);
    let year = if (0..=9999).contains(&f.year) {
        format!("{:04}", f.year)
    } else {
        format!("{}{:06}", if f.year < 0 { '-' } else { '+' }, f.year.abs())
    };
    Some(format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        f.month, f.day, f.hour, f.minute, f.second, f.milli
    ))
}

/// 日期字符串里的一个词：月份名、上下午、时区名、`T` 分隔符，其余都是无关的词。
#[derive(Clone, Copy, PartialEq)]
enum DateWord {
    Other,
    Month,
    AmPm,
    Zone,
    Separator,
}

#[derive(Clone, Copy, PartialEq)]
enum DateToken {
    End,
    /// 数值（只记前 9 位有效数字）与连同前导零在内的位数。
    Number(i64, usize),
    Symbol(u8),
    Word(DateWord, i64, usize),
    Space,
    Unknown,
}

/// V8 `DateStringTokenizer`：带一个预读的词法扫描。
struct DateScanner<'a> {
    text: &'a [u16],
    at: usize,
    ahead: DateToken,
}

impl DateScanner<'_> {
    fn ch(&self) -> u16 {
        self.text.get(self.at).copied().unwrap_or(0)
    }

    fn scan(&mut self) -> DateToken {
        let c = self.ch();
        if c == 0 {
            return DateToken::End;
        }
        let start = self.at;
        if (48..=57).contains(&c) {
            while self.ch() == 48 {
                self.at += 1;
            }
            let (mut n, mut digits) = (0i64, 0);
            while (48..=57).contains(&self.ch()) {
                if digits < 9 {
                    n = n * 10 + i64::from(self.ch() - 48);
                }
                digits += 1;
                self.at += 1;
            }
            return DateToken::Number(n, self.at - start);
        }
        if let Some(&symbol) = b":-+.)".iter().find(|&&symbol| u16::from(symbol) == c) {
            self.at += 1;
            return DateToken::Symbol(symbol);
        }
        if c >= 65 && !is_ws(c) {
            // 字母及其后的全部字符（含非 ASCII）都算词；只看小写后的前三个。
            let mut prefix = [0u16; 3];
            while self.ch() >= 65 && !is_ws(self.ch()) {
                if self.at - start < 3 {
                    prefix[self.at - start] = self.ch() | 0x20;
                }
                self.at += 1;
            }
            let size = self.at - start;
            let (word, value) = date_keyword(prefix, size);
            return DateToken::Word(word, value, size);
        }
        if is_ws(c) {
            self.at += 1;
            return DateToken::Space;
        }
        if c == 40 {
            // 括号里的文字整段跳过。
            let mut balance = 0;
            loop {
                match self.ch() {
                    41 => balance -= 1,
                    40 => balance += 1,
                    _ => {}
                }
                self.at += 1;
                if balance <= 0 || self.ch() == 0 {
                    break;
                }
            }
            return DateToken::Unknown;
        }
        self.at += 1;
        DateToken::Unknown
    }

    fn peek(&self) -> DateToken {
        self.ahead
    }

    fn next(&mut self) -> DateToken {
        let token = self.ahead;
        self.ahead = self.scan();
        token
    }

    fn skip(&mut self, symbol: u8) -> bool {
        let found = self.ahead == DateToken::Symbol(symbol);
        if found {
            self.ahead = self.scan();
        }
        found
    }
}

/// V8 `KeywordTable::Lookup`：比前三个字符；比关键字长的词只有月份名算数。
fn date_keyword(prefix: [u16; 3], size: usize) -> (DateWord, i64) {
    use DateWord::{AmPm, Month, Separator, Zone};
    const TABLE: [(&[u8; 3], DateWord, i64); 27] = [
        (b"jan", Month, 1),
        (b"feb", Month, 2),
        (b"mar", Month, 3),
        (b"apr", Month, 4),
        (b"may", Month, 5),
        (b"jun", Month, 6),
        (b"jul", Month, 7),
        (b"aug", Month, 8),
        (b"sep", Month, 9),
        (b"oct", Month, 10),
        (b"nov", Month, 11),
        (b"dec", Month, 12),
        (b"am\0", AmPm, 0),
        (b"pm\0", AmPm, 12),
        (b"ut\0", Zone, 0),
        (b"utc", Zone, 0),
        (b"z\0\0", Zone, 0),
        (b"gmt", Zone, 0),
        (b"cdt", Zone, -5),
        (b"cst", Zone, -6),
        (b"edt", Zone, -4),
        (b"est", Zone, -5),
        (b"mdt", Zone, -6),
        (b"mst", Zone, -7),
        (b"pdt", Zone, -7),
        (b"pst", Zone, -8),
        (b"t\0\0", Separator, 0),
    ];
    TABLE
        .iter()
        .find(|(key, word, _)| {
            (0..3).all(|i| u16::from(key[i]) == prefix[i]) && (size <= 3 || *word == Month)
        })
        .map_or((DateWord::Other, 0), |&(_, word, value)| (word, value))
}

/// V8 的 `DayComposer`、`TimeComposer`、`TimeZoneComposer` 合在一处。
#[derive(Default)]
struct DateParts {
    day: Vec<i64>,
    named_month: Option<i64>,
    /// 完整按 ISO 8601 读完：年月日不再猜顺序，两位数的年份不补世纪。
    iso: bool,
    time: Vec<i64>,
    hour_offset: Option<i64>,
    sign: Option<i64>,
    zone_hour: Option<i64>,
    zone_minute: Option<i64>,
}

impl DateParts {
    fn add_day(&mut self, n: i64) -> bool {
        let room = self.day.len() < 3;
        if room {
            self.day.push(n);
        }
        room
    }

    fn add_time(&mut self, n: i64) -> bool {
        let room = self.time.len() < 4;
        if room {
            self.time.push(n);
        }
        room
    }

    fn add_last_time(&mut self, n: i64) -> bool {
        let added = self.add_time(n);
        if added {
            self.time.resize(4, 0);
        }
        added
    }

    fn time_expects(&self, n: i64) -> bool {
        match self.time.len() {
            1 | 2 => (0..=59).contains(&n),
            3 => (0..=999).contains(&n),
            _ => false,
        }
    }

    fn zone_expects(&self, n: i64) -> bool {
        self.zone_hour.is_some() && self.zone_minute.is_none() && (0..=59).contains(&n)
    }

    fn set_zone(&mut self, hours: i64) {
        self.sign = Some(if hours < 0 { -1 } else { 1 });
        self.zone_hour = Some(hours.abs());
        self.zone_minute = Some(0);
    }

    fn is_utc(&self) -> bool {
        self.zone_hour == Some(0) && self.zone_minute == Some(0)
    }
}

fn is_zulu(token: DateToken) -> bool {
    token == DateToken::Word(DateWord::Zone, 0, 1)
}

/// 秒的小数部分只取前三位。
fn date_millis(number: i64, size: usize) -> i64 {
    match size {
        1 => number * 100,
        2 => number * 10,
        3 => number,
        size => number / 10i64.pow(size.min(9) as u32 - 3),
    }
}

/// V8 `ParseES5DateTime`：先按 ISO 8601 读。读完返回 `End`；读到一半不像 ISO 时返回下一个还没处理的词，
/// 已经读到的年月日留着，交给旧式写法的规则接着读；时间部分写错则整个无效（None）。
fn parse_es5_date(scan: &mut DateScanner, parts: &mut DateParts) -> Option<DateToken> {
    let fixed = |token: DateToken, size: usize| match token {
        DateToken::Number(n, length) if length == size => Some(n),
        _ => None,
    };
    if let DateToken::Symbol(sign @ (b'+' | b'-')) = scan.peek() {
        let sign_token = scan.next();
        let Some(year) = fixed(scan.peek(), 6) else {
            return Some(sign_token);
        };
        scan.next();
        if sign == b'-' && year == 0 {
            return Some(sign_token);
        }
        parts.add_day(if sign == b'-' { -year } else { year });
    } else if let Some(year) = fixed(scan.peek(), 4) {
        scan.next();
        parts.add_day(year);
    } else {
        return Some(scan.next());
    }
    if scan.skip(b'-') {
        let Some(month) = fixed(scan.peek(), 2).filter(|month| (1..=12).contains(month)) else {
            return Some(scan.next());
        };
        scan.next();
        parts.add_day(month);
        if scan.skip(b'-') {
            let Some(day) = fixed(scan.peek(), 2).filter(|day| (1..=31).contains(day)) else {
                return Some(scan.next());
            };
            scan.next();
            parts.add_day(day);
        }
    }
    if !matches!(scan.peek(), DateToken::Word(DateWord::Separator, ..)) {
        if scan.peek() != DateToken::End {
            return Some(scan.next());
        }
    } else {
        scan.next();
        let hour = fixed(scan.peek(), 2).filter(|hour| (0..=24).contains(hour))?;
        // 24:00[:00[.000]] 之外不接受 24 点。
        let sixty = |n: &i64| (0..=59).contains(n) && !(hour == 24 && *n > 0);
        scan.next();
        parts.add_time(hour);
        if !scan.skip(b':') {
            return None;
        }
        let minute = fixed(scan.peek(), 2).filter(sixty)?;
        scan.next();
        parts.add_time(minute);
        if scan.skip(b':') {
            let second = fixed(scan.peek(), 2).filter(sixty)?;
            scan.next();
            parts.add_time(second);
            if scan.skip(b'.') {
                let DateToken::Number(fraction, size) = scan.peek() else {
                    return None;
                };
                if hour == 24 && fraction > 0 {
                    return None;
                }
                scan.next();
                parts.add_time(date_millis(fraction, size));
            }
        }
        if is_zulu(scan.peek()) {
            scan.next();
            parts.set_zone(0);
        } else if let DateToken::Symbol(sign @ (b'+' | b'-')) = scan.peek() {
            scan.next();
            parts.sign = Some(if sign == b'+' { 1 } else { -1 });
            if let Some(packed) = fixed(scan.peek(), 4) {
                scan.next();
                if packed / 100 > 23 || packed % 100 > 59 {
                    return None;
                }
                (parts.zone_hour, parts.zone_minute) = (Some(packed / 100), Some(packed % 100));
            } else {
                let hours = fixed(scan.peek(), 2).filter(|hours| (0..=23).contains(hours))?;
                scan.next();
                parts.zone_hour = Some(hours);
                if !scan.skip(b':') {
                    return None;
                }
                let minutes = fixed(scan.peek(), 2).filter(|minutes| (0..=59).contains(minutes))?;
                scan.next();
                parts.zone_minute = Some(minutes);
            }
        }
        if scan.peek() != DateToken::End {
            return None;
        }
    }
    // 只有日期的写法按 UTC，带时间而没写时区的按本机时间。
    if parts.zone_hour.is_none() && parts.time.is_empty() {
        parts.set_zone(0);
    }
    parts.iso = true;
    Some(DateToken::End)
}

/// `new Date(text)` 的时间值，照 V8 的 `DateParser::Parse`：先按 ISO 8601，读不完的按旧式写法接着读
/// （`2026/09/21 22:15:00`、`2026-09-21 22:15:00`、`Mon, 21 Sep 2026 14:15:00 GMT`、`9/21/2026, 10:15:00 PM`、
/// `Date.prototype.toString()` 的输出等）。纯数字的毫秒串在 JS 里同样无效。
/// 没写时区的按本机时间解释，`offset` 给出某一时刻本机时间比 UTC 快的分钟数。
pub fn parse_iso(text: &[u16], offset: &dyn Fn(f64) -> i32) -> Option<f64> {
    let mut scan = DateScanner {
        text,
        at: 0,
        ahead: DateToken::End,
    };
    scan.ahead = scan.scan();
    let mut parts = DateParts::default();
    let mut token = parse_es5_date(&mut scan, &mut parts)?;
    let mut read_number = !parts.day.is_empty();
    while token != DateToken::End {
        match token {
            DateToken::Number(n, _) => {
                read_number = true;
                if scan.skip(b':') {
                    if scan.skip(b':') {
                        // `n::` 是时与零分。
                        if !parts.time.is_empty() {
                            return None;
                        }
                        parts.add_time(n);
                        parts.add_time(0);
                    } else {
                        if !parts.add_time(n) {
                            return None;
                        }
                        if scan.peek() == DateToken::Symbol(b'.') {
                            scan.next();
                        }
                    }
                } else if scan.skip(b'.') && parts.time_expects(n) {
                    parts.add_time(n);
                    let DateToken::Number(fraction, size) = scan.peek() else {
                        return None;
                    };
                    scan.next();
                    parts.add_last_time(date_millis(fraction, size));
                } else if parts.zone_expects(n) {
                    parts.zone_minute = Some(n);
                } else if parts.time_expects(n) {
                    parts.add_last_time(n);
                    // 时间读完后只能是结尾、空白、Z 或正负号。
                    let after = scan.peek();
                    if !matches!(
                        after,
                        DateToken::End | DateToken::Space | DateToken::Symbol(b'+' | b'-')
                    ) && !is_zulu(after)
                    {
                        return None;
                    }
                } else {
                    if !parts.add_day(n) {
                        return None;
                    }
                    scan.skip(b'-');
                }
            }
            DateToken::Word(word, value, _) => match word {
                DateWord::AmPm if !parts.time.is_empty() => parts.hour_offset = Some(value),
                DateWord::Month => {
                    parts.named_month = Some(value);
                    scan.skip(b'-');
                }
                DateWord::Zone if read_number => parts.set_zone(value),
                // 无关的词只能出现在第一个数字之前，且不能紧贴着数字。
                _ => {
                    if read_number || matches!(scan.peek(), DateToken::Number(..)) {
                        return None;
                    }
                }
            },
            DateToken::Symbol(sign @ (b'+' | b'-')) if parts.is_utc() || !parts.time.is_empty() => {
                // UTC 或时间之后的正负号开始一段时区偏移。
                parts.sign = Some(if sign == b'-' { -1 } else { 1 });
                let (mut n, mut size) = (0, 0);
                if let DateToken::Number(number, length) = scan.peek() {
                    scan.next();
                    (n, size) = (number, length);
                }
                read_number = true;
                (parts.zone_hour, parts.zone_minute) = match size {
                    _ if scan.peek() == DateToken::Symbol(b':') => (Some(n), None),
                    1 | 2 => (Some(n), Some(0)),
                    3 | 4 => (Some(n / 100), Some(n % 100)),
                    _ => return None,
                };
            }
            DateToken::Symbol(b'+' | b'-' | b')') if read_number => return None,
            _ => {}
        }
        token = scan.next();
    }

    // 年月日：缺的补 1；没有月份名时首个数不是日就按年月日，否则按月日年；有月份名时另一个数是年。
    if parts.day.is_empty() {
        return None;
    }
    parts.day.resize(3, 1);
    let is_day = |n: i64| (1..=31).contains(&n);
    let (first, second, third) = (parts.day[0], parts.day[1], parts.day[2]);
    let (mut year, month, day) = match parts.named_month {
        None if parts.iso || !is_day(first) => (first, second, third),
        None => (third, first, second),
        Some(month) if !is_day(first) => (first, month, second),
        Some(month) => (second, month, first),
    };
    if !parts.iso {
        year += match year {
            0..=49 => 2000,
            50..=99 => 1900,
            _ => 0,
        };
    }
    if !(1..=12).contains(&month) || !is_day(day) {
        return None;
    }

    parts.time.resize(4, 0);
    let (mut hour, minute, second, milli) =
        (parts.time[0], parts.time[1], parts.time[2], parts.time[3]);
    if let Some(shift) = parts.hour_offset {
        if !(0..=12).contains(&hour) {
            return None;
        }
        hour = hour % 12 + shift;
    }
    let in_range = (0..=23).contains(&hour)
        && (0..=59).contains(&minute)
        && (0..=59).contains(&second)
        && (0..=999).contains(&milli);
    if !in_range && (hour, minute, second, milli) != (24, 0, 0, 0) {
        return None;
    }

    // 日超出当月天数时顺延到下个月（`MakeDay`）。
    let days = days_from_civil(year, month, 1) + day - 1;
    let local =
        days as f64 * DAY + (hour * 3_600_000 + minute * 60_000 + second * 1000 + milli) as f64;
    let time = match parts.sign {
        Some(sign) => {
            let seconds = parts.zone_hour.unwrap_or(0) * 3600 + parts.zone_minute.unwrap_or(0) * 60;
            if seconds > i64::from(i32::MAX) {
                return None;
            }
            local - (sign * seconds) as f64 * 1000.0
        }
        // 本机时间离有效范围超过一个月的不再换算。
        None if local.abs() > 8.64e15 + 30.0 * DAY => return None,
        None => local - f64::from(offset(local - f64::from(offset(local)) * 60_000.0)) * 60_000.0,
    };
    time_clip(time)
}

pub fn ws(c: u16) -> bool {
    is_ws(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_written_as_js_writes_them() {
        for (n, text) in [
            (0.7, "0.7"),
            (-0.0, "0"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000"),
            (1790000100000.0, "1790000100000"),
            (-12.5, "-12.5"),
            (5e-324, "5e-324"),
        ] {
            assert_eq!(number_text(n), text);
        }
    }

    #[test]
    fn strings_convert_to_numbers_as_in_js() {
        let s = |text: &str| Value::Str(u(text));
        assert_eq!(parse_float(Some(&s("0.7abc"))), 0.7);
        assert_eq!(parse_float(Some(&s("  .5e"))), 0.5);
        assert!(parse_float(Some(&s("abc"))).is_nan());
        assert_eq!(parse_int(Some(&s("40.9"))), 40.0);
        assert_eq!(parse_int(Some(&Value::Num(1e21))), 1.0);
        assert!(parse_int(Some(&s(""))).is_nan());
        assert_eq!(number_of_str(&u(" 4 ")), 4.0);
        assert_eq!(number_of_str(&u("")), 0.0);
        assert_eq!(number_of_str(&u("0x10")), 16.0);
        assert!(number_of_str(&u("4px")).is_nan());
        assert!(number_of_str(&u("inf")).is_nan());
    }

    #[test]
    fn dates() {
        assert_eq!(
            iso_string(1790000100000.0).unwrap(),
            "2026-09-21T14:15:00.000Z"
        );
        assert_eq!(iso_string(-1.0).unwrap(), "1969-12-31T23:59:59.999Z");
        assert!(iso_string(9e15).is_none());
        let utc = |_: f64| 0;
        assert_eq!(
            parse_iso(&u("2026-09-21T14:15:00.000Z"), &utc),
            Some(1790000100000.0)
        );
        assert_eq!(
            parse_iso(&u("2026-09-21T22:15:00+08:00"), &utc),
            Some(1790000100000.0)
        );
        assert_eq!(
            parse_iso(&u("2026-09-21T22:15"), &|_| 480),
            Some(1790000100000.0)
        );
        assert_eq!(parse_iso(&u("1790000000000"), &utc), None);
    }

    /// `tests/core-request/date-parse.json` 是 Node（V8）对一千多种写法给出的时间值，逐条相同才算数。
    #[test]
    fn dates_parse_as_in_v8() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/core-request/date-parse.json");
        let corpus =
            crate::core::reply::js::parse(&u(&std::fs::read_to_string(path).unwrap())).unwrap();
        let minutes = corpus
            .get("utcOffsetMinutes")
            .and_then(Value::as_num)
            .unwrap() as i32;
        let cases = corpus.get("cases").and_then(Value::as_arr).unwrap();
        assert!(cases.len() > 1000);
        let mut wrong = Vec::new();
        for case in cases {
            let pair = case.as_arr().unwrap();
            let (text, expected) = (pair[0].as_str().unwrap(), pair[1].as_num());
            let actual = parse_iso(text, &|_| minutes);
            if actual != expected {
                wrong.push(format!(
                    "{:?}: V8 {expected:?}，这里 {actual:?}",
                    String::from_utf16_lossy(text)
                ));
            }
        }
        assert!(
            wrong.is_empty(),
            "{} 条与 V8 不同：\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }
}
