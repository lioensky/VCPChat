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
        at += text[at..=text.len() - needle.len()].iter().position(|&c| c == needle[0])?;
        if text[at..].starts_with(needle) {
            return Some(at);
        }
        at += 1;
    }
    None
}

pub fn rfind(text: &[u16], needle: &[u16]) -> Option<usize> {
    (0..=text.len().checked_sub(needle.len())?).rev().find(|&at| text[at..].starts_with(needle))
}

pub fn has(text: &[u16], needle: &str) -> bool {
    find(text, &u(needle), 0).is_some()
}

/// `text.replaceAll(needle, () => with)`
pub fn replace_all(text: &[u16], needle: &[u16], with: &[u16]) -> JsStr {
    let mut out = Vec::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(at) = find(text, needle, cursor).filter(|_| !needle.is_empty()) {
        out.extend_from_slice(&text[cursor..at]);
        out.extend_from_slice(with);
        cursor = at + needle.len();
    }
    out.extend_from_slice(&text[cursor..]);
    out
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
    needle.encode_utf16().all(|n| rest.next().is_some_and(|&c| lower(c) == n))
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
    value.and_then(Value::as_str).is_some_and(|s| crate::core::reply::js::eq(s, text))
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
    text.iter().map(|&c| u8::try_from(c).ok().filter(u8::is_ascii).map(char::from)).collect()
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
    let digits = |from: usize| bytes[from..].iter().take_while(|c| c.is_ascii_digit()).count();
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
    let Some(text) = ascii(text) else { return f64::NAN };
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return digits
                .chars()
                .try_fold(0.0, |n, c| c.to_digit(radix).map(|d| n * f64::from(radix) + f64::from(d)))
                .filter(|_| !digits.is_empty())
                .unwrap_or(f64::NAN);
        }
    }
    decimal_prefix(&text, true).unwrap_or(f64::NAN)
}

fn leading(text: &[u16]) -> String {
    let text = crate::core::reply::js::trim_start(text);
    text.iter().map_while(|&c| u8::try_from(c).ok().filter(u8::is_ascii).map(char::from)).collect()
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
        return if n > 0.0 { "Infinity".into() } else { "-Infinity".into() };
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
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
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
    Value::Obj(entries.into_iter().map(|(key, value)| (u(key), value)).collect())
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
        Some(Value::Arr(items)) => items.iter().enumerate().map(|(i, v)| (u(&i.to_string()), v.clone())).collect(),
        Some(Value::Str(s)) => s.iter().enumerate().map(|(i, &c)| (u(&i.to_string()), Value::Str(vec![c]))).collect(),
        _ => Vec::new(),
    }
}

/// `{ ...a, ...b }`
pub fn merge(a: Vec<(JsStr, Value)>, b: Vec<(JsStr, Value)>) -> Value {
    let mut out = Value::Obj(a);
    let Value::Obj(entries) = &mut out else { unreachable!() };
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
    Fields { year, month, day, hour: rest / 3_600_000, minute: rest / 60_000 % 60, second: rest / 1000 % 60, milli: rest % 1000 }
}

/// `new Date(ms).toISOString()`；无效日期在 JS 里抛错。
pub fn iso_string(ms: f64) -> Option<String> {
    let f = fields(time_clip(ms)?);
    let year = if (0..=9999).contains(&f.year) {
        format!("{:04}", f.year)
    } else {
        format!("{}{:06}", if f.year < 0 { '-' } else { '+' }, f.year.abs())
    };
    Some(format!("{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", f.month, f.day, f.hour, f.minute, f.second, f.milli))
}

/// `new Date(text)` 的时间值，只认 ISO 8601 的写法；V8 另外接受的旧式写法（如 `Sep 21 2026`）这里当作无效。
/// 不带时区的日期时间按本机时间解释，`offset` 给出某一时刻本机时间比 UTC 快的分钟数。
pub fn parse_iso(text: &[u16], offset: &dyn Fn(f64) -> i32) -> Option<f64> {
    let text = ascii(text)?;
    let bytes = text.as_bytes();
    let number = |from: usize, size: usize| -> Option<i64> {
        let part = text.get(from..from + size)?;
        part.bytes().all(|c| c.is_ascii_digit()).then(|| part.parse().ok())?
    };
    let year = number(0, 4)?;
    let (mut month, mut day, mut at) = (1, 1, 4);
    if bytes.get(at) == Some(&b'-') {
        month = number(at + 1, 2)?;
        at += 3;
        if bytes.get(at) == Some(&b'-') {
            day = number(at + 1, 2)?;
            at += 3;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let date = days_from_civil(year, month, day) as f64 * DAY;
    if at == bytes.len() {
        return time_clip(date);
    }
    if bytes[at] != b'T' {
        return None;
    }
    let (hour, minute) = (number(at + 1, 2)?, number(at + 4, 2)?);
    if bytes.get(at + 3) != Some(&b':') {
        return None;
    }
    at += 6;
    let (mut second, mut milli) = (0, 0.0);
    if bytes.get(at) == Some(&b':') {
        second = number(at + 1, 2)?;
        at += 3;
        if bytes.get(at) == Some(&b'.') {
            let size = bytes[at + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            if size == 0 {
                return None;
            }
            milli = format!("0.{}", &text[at + 1..at + 1 + size]).parse::<f64>().ok()? * 1000.0;
            at += 1 + size;
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute > 0 || second > 0 || milli > 0.0)) {
        return None;
    }
    let local = date + (hour * 3_600_000 + minute * 60_000 + second * 1000) as f64 + milli.floor();
    let time = match bytes.get(at) {
        None => local - f64::from(offset(local - f64::from(offset(local)) * 60_000.0)) * 60_000.0,
        Some(b'Z') if at + 1 == bytes.len() => local,
        Some(sign @ (b'+' | b'-')) if at + 6 == bytes.len() && bytes[at + 3] == b':' => {
            let minutes = (number(at + 1, 2)? * 60 + number(at + 4, 2)?) as f64;
            local - if *sign == b'+' { minutes } else { -minutes } * 60_000.0
        }
        _ => return None,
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
        assert_eq!(iso_string(1790000100000.0).unwrap(), "2026-09-21T14:15:00.000Z");
        assert_eq!(iso_string(-1.0).unwrap(), "1969-12-31T23:59:59.999Z");
        assert!(iso_string(9e15).is_none());
        let utc = |_: f64| 0;
        assert_eq!(parse_iso(&u("2026-09-21T14:15:00.000Z"), &utc), Some(1790000100000.0));
        assert_eq!(parse_iso(&u("2026-09-21T22:15:00+08:00"), &utc), Some(1790000100000.0));
        assert_eq!(parse_iso(&u("2026-09-21T22:15"), &|_| 480), Some(1790000100000.0));
        assert_eq!(parse_iso(&u("1790000000000"), &utc), None);
    }
}
