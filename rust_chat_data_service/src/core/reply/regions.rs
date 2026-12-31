//! 正文里的工具回执边界：`toolReturnBoundary.js` 及其依赖的几个扫描器。
//! 偏移均为 UTF-16 下标。正则的写法差异会改变边界，改动后须重跑 `replay/compare.mjs`。

use super::js::{is_ws, trim_start, u, JsStr};
use std::sync::LazyLock;

macro_rules! markers {
    ($($name:ident = $text:expr;)*) => { $(pub static $name: LazyLock<JsStr> = LazyLock::new(|| u($text));)* };
}

markers! {
    BATCH_START = "<<<[VCP_TOOL_BATCH_START:";
    BATCH_END = "<<<[VCP_TOOL_BATCH_END:";
    MARKER_CLOSE = "]>>>";
    RESULT_START = "[[VCP调用结果信息汇总:";
    RESULT_END = "VCP调用结果结束]]";
    REQUEST_START = "<<<[TOOL_REQUEST]>>>";
    REQUEST_END = "[END_TOOL_REQUEST]";
    USER_START = "<<<[ROLE_DIVIDE_USER]>>>";
    USER_END = "<<<[END_ROLE_DIVIDE_USER]>>>";
    ROLE_PREFIX = "<<<[";
    ROLE_END_PREFIX = "END_";
    ROLE_DIVIDE = "ROLE_DIVIDE_";
    THOUGHT_START = "<!--VCP_THOUGHT_CHAIN_";
    THOUGHT_END = "-->";
    FIELD_OPEN = "「始";
    FIELD_OPEN_BRACE = "{始";
    ESCAPE = "ESCAPE";
}

const LF: u16 = 10;
const CR: u16 = 13;
const TICK: u16 = b'`' as u16;
const TILDE: u16 = b'~' as u16;
const COLON: u16 = b':' as u16;
const WIDE_COLON: u16 = '：' as u16;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range {
    pub start: usize,
    pub end: usize,
    pub closed: bool,
}

impl Range {
    fn shift(self, by: usize) -> Self {
        Range {
            start: self.start + by,
            end: self.end + by,
            ..self
        }
    }
    fn has(&self, at: usize) -> bool {
        (self.start..self.end).contains(&at)
    }
}

pub fn find(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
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

fn starts_with_ci(text: &[u16], needle: &[u16]) -> bool {
    let lower = |c: u16| if (65..=90).contains(&c) { c + 32 } else { c };
    text.len() >= needle.len() && text.iter().zip(needle).all(|(&a, &b)| lower(a) == lower(b))
}

fn is_blank(c: u16) -> bool {
    c == 32 || c == 9
}

fn skip_blank(text: &[u16], mut at: usize) -> usize {
    while text.get(at).is_some_and(|&c| is_blank(c)) {
        at += 1;
    }
    at
}

fn run(text: &[u16], at: usize, c: u16) -> usize {
    text[at..].iter().take_while(|&&x| x == c).count()
}

fn line_start(text: &[u16], at: usize) -> usize {
    text[..at]
        .iter()
        .rposition(|&c| c == LF)
        .map_or(0, |i| i + 1)
}

fn line_end(text: &[u16], at: usize) -> usize {
    text[at..]
        .iter()
        .position(|&c| c == LF)
        .map_or(text.len(), |i| at + i)
}

// ---- 原子批次与旧式回执 ----

fn batches(text: &[u16]) -> Vec<Range> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(start) = find(text, &BATCH_START, from) {
        let id = start + BATCH_START.len();
        let id_end = id
            + text[id..]
                .iter()
                .take_while(|&&c| c != 93 && c != CR && c != LF)
                .count();
        if id_end == id || !text[id_end..].starts_with(&MARKER_CLOSE) {
            from = start + 1;
            continue;
        }
        let token = [&BATCH_END[..], &text[id..id_end], &MARKER_CLOSE].concat();
        let close = find(text, &token, id_end + MARKER_CLOSE.len());
        from = close.map_or(text.len(), |at| at + token.len());
        out.push(Range {
            start,
            end: from,
            closed: close.is_some(),
        });
        if close.is_none() {
            break;
        }
    }
    out
}

fn is_line_leading(text: &[u16], at: usize) -> bool {
    let mut rest = &text[line_start(text, at)..at];
    while let Some(&c) = rest.first() {
        rest = if is_blank(c) || c == CR {
            &rest[1..]
        } else if let Some(tail) = rest.strip_prefix(&THOUGHT_START[..]) {
            let digits = tail.iter().take_while(|c| matches!(c, 48..=57)).count();
            match tail[digits..].strip_prefix(&THOUGHT_END[..]) {
                Some(tail) if digits > 0 => tail,
                _ => return false,
            }
        } else if let Some(tail) = rest.strip_prefix(&ROLE_PREFIX[..]) {
            let tail = tail.strip_prefix(&ROLE_END_PREFIX[..]).unwrap_or(tail);
            let Some(tail) = tail.strip_prefix(&ROLE_DIVIDE[..]) else {
                return false;
            };
            let name = tail.iter().take_while(|c| matches!(c, 65..=90)).count();
            match tail[name..].strip_prefix(&MARKER_CLOSE[..]) {
                Some(tail) if name > 0 => tail,
                _ => return false,
            }
        } else {
            return false;
        };
    }
    true
}

fn next_result_start(text: &[u16], mut from: usize) -> Option<usize> {
    loop {
        let at = find(text, &RESULT_START, from)?;
        if is_line_leading(text, at) {
            return Some(at);
        }
        from = at + RESULT_START.len();
    }
}

fn next_result_end(text: &[u16], mut from: usize) -> Option<usize> {
    loop {
        let at = find(text, &RESULT_END, from)?;
        from = at + RESULT_END.len();
        if matches!(
            text.get(skip_blank(text, from)),
            None | Some(&LF) | Some(&CR)
        ) {
            return Some(at);
        }
    }
}

fn result_end(text: &[u16], start: usize) -> Option<usize> {
    let mut depth = 1;
    let mut cursor = start + RESULT_START.len();
    let mut next = next_result_start(text, cursor);
    let mut end = next_result_end(text, cursor)?;
    loop {
        // 标记之间不重叠，上次找到的结束标记还在前面就仍然有效；嵌套很深时不必反复找。
        if end < cursor {
            end = next_result_end(text, cursor)?;
        }
        if let Some(inner) = next.filter(|&s| s < end) {
            depth += 1;
            cursor = inner + RESULT_START.len();
            next = next_result_start(text, cursor);
            continue;
        }
        depth -= 1;
        cursor = end + RESULT_END.len();
        if depth == 0 {
            return Some(cursor);
        }
    }
}

fn legacy_results(text: &[u16], offset: usize, out: &mut Vec<Range>) {
    let mut cursor = 0;
    while let Some(start) = next_result_start(text, cursor) {
        let end = result_end(text, start);
        cursor = end.unwrap_or(text.len());
        out.push(
            Range {
                start,
                end: cursor,
                closed: end.is_some(),
            }
            .shift(offset),
        );
        if end.is_none() {
            break;
        }
    }
}

/// 原子批次整体优先，旧式回执只在批次之外配对。
fn data_ranges(text: &[u16]) -> Vec<Range> {
    let mut out = Vec::new();
    let mut cursor = 0;
    for batch in batches(text) {
        legacy_results(&text[cursor..batch.start], cursor, &mut out);
        out.push(batch);
        cursor = batch.end;
    }
    legacy_results(&text[cursor..], cursor, &mut out);
    out
}

// ---- Markdown 代码域 ----

static EMOTICONS: LazyLock<Vec<JsStr>> = LazyLock::new(|| {
    ["(`・ω・´)ゞ", "(・`ω´・)", "(`・ω・´)", "(`･ω･´)"]
        .map(u)
        .to_vec()
});

fn is_emoticon(text: &[u16], at: usize) -> bool {
    EMOTICONS.iter().any(|face| {
        let offset = face.iter().position(|&c| c == TICK).unwrap();
        at >= offset && text[at - offset..].starts_with(face)
    })
}

fn opens_fence(text: &[u16], at: usize, marker: u16, length: usize) -> bool {
    let prefix = &text[line_start(text, at)..at];
    length >= 3
        && prefix.len() <= 3
        && prefix.iter().all(|&c| is_blank(c))
        && (marker != TICK || !text[at + length..line_end(text, at + length)].contains(&TICK))
}

fn fence_close(text: &[u16], mut line: usize, marker: u16, opening: usize) -> Option<usize> {
    loop {
        let end = line_end(text, line);
        let at = line
            + text[line..end]
                .iter()
                .take(3)
                .take_while(|&&c| is_blank(c))
                .count();
        let length = run(text, at, marker);
        if length >= opening {
            let trailing = skip_blank(text, at + length);
            if trailing == end || (text[trailing] == CR && trailing + 1 == end) {
                return Some((end + 1).min(text.len()));
            }
        }
        if end >= text.len() {
            return None;
        }
        line = end + 1;
    }
}

/// `/\r?\n[ \t]*\r?\n/`
fn has_blank_line(text: &[u16]) -> bool {
    text.iter()
        .enumerate()
        .filter(|(_, &c)| c == LF)
        .any(|(i, _)| {
            let at = skip_blank(text, i + 1);
            text[at..].starts_with(&[LF]) || text[at..].starts_with(&[CR, LF])
        })
}

fn inline_close(text: &[u16], mut from: usize, opening: usize) -> Option<usize> {
    loop {
        let tick = text[from..]
            .iter()
            .position(|&c| c == TICK)
            .map(|i| from + i);
        if has_blank_line(&text[from..tick.unwrap_or(text.len())]) {
            return None;
        }
        let length = run(text, tick?, TICK);
        from = tick? + length;
        if length == opening {
            return Some(from);
        }
    }
}

struct Code {
    range: Range,
    fence: bool,
}

fn code_domains(text: &[u16]) -> Vec<Code> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(step) = text[at..].iter().position(|&c| c == TICK || c == TILDE) {
        at += step;
        let marker = text[at];
        let length = run(text, at, marker);
        if opens_fence(text, at, marker, length) {
            let content = (line_end(text, at + length) + 1).min(text.len());
            let close = fence_close(text, content, marker, length);
            let end = close.unwrap_or(text.len());
            out.push(Code {
                range: Range {
                    start: at,
                    end,
                    closed: close.is_some(),
                },
                fence: true,
            });
            at = end;
        } else if marker == TICK && !(length == 1 && is_emoticon(text, at)) {
            let end = inline_close(text, at + length, length);
            if let Some(end) = end {
                out.push(Code {
                    range: Range {
                        start: at,
                        end,
                        closed: true,
                    },
                    fence: false,
                });
            }
            at = end.unwrap_or(at + length);
        } else {
            at += length;
        }
    }
    out
}

fn mask(text: &[u16], ranges: &[Range]) -> JsStr {
    let mut out = text.to_vec();
    for range in ranges {
        for c in &mut out[range.start..range.end] {
            if *c != LF {
                *c = 32;
            }
        }
    }
    out
}

// ---- TOOL_REQUEST ----

fn wrapped_in_ticks(text: &[u16], start: usize, end: usize) -> bool {
    (start > 0 && text[start - 1] == TICK) || text.get(end) == Some(&TICK)
}

/// `/<{2,4}\[END_TOOL_REQUEST\]>{2,4}/i`，跳过反引号包裹的。
fn request_end(text: &[u16], from: usize) -> Option<Range> {
    let mut floor = from;
    let mut at = from;
    loop {
        at += text[at..].iter().position(|&c| c == 91)?;
        let left = text[floor..at]
            .iter()
            .rev()
            .take(4)
            .take_while(|&&c| c == 60)
            .count();
        let tail = at + REQUEST_END.len();
        if left >= 2 && starts_with_ci(&text[at..], &REQUEST_END) {
            let right = text[tail..]
                .iter()
                .take(4)
                .take_while(|&&c| c == 62)
                .count();
            if right >= 2 {
                let (start, end) = (at - left, tail + right);
                if !wrapped_in_ticks(text, start, end) {
                    return Some(Range {
                        start,
                        end,
                        closed: true,
                    });
                }
                floor = end;
                at = end;
                continue;
            }
        }
        at += 1;
    }
}

struct Field {
    declaration: usize,
    marker_end: usize,
    end_marker: JsStr,
}

/// `名称 : 「始」`，名称不含空白、逗号、冒号和括号。
fn field_at(text: &[u16], from: usize, declaration: usize) -> Option<Field> {
    let in_name = |&&c: &&u16| {
        !is_ws(c)
            && ![b',', b':', b'{', b'}'].map(u16::from).contains(&c)
            && !['：', '「', '」'].map(|c| c as u16).contains(&c)
    };
    let name = skip_blank(text, from);
    let name_end = name + text[name..].iter().take_while(in_name).count();
    let colon = skip_blank(text, name_end);
    if name_end == name || !matches!(text.get(colon), Some(&COLON | &WIDE_COLON)) {
        return None;
    }
    let marker = skip_blank(text, colon + 1);
    let brace = text[marker..].starts_with(&FIELD_OPEN_BRACE);
    if !brace && !text[marker..].starts_with(&FIELD_OPEN) {
        return None;
    }
    let (open, close) = if brace {
        ("{末", "}")
    } else {
        ("「末", "」")
    };
    let mut at = marker + 2;
    let escape = starts_with_ci(&text[at..], &ESCAPE);
    if escape {
        at += ESCAPE.len();
    }
    let close = u(close);
    text[at..].starts_with(&close).then(|| Field {
        declaration,
        marker_end: at + 1,
        end_marker: [&u(open)[..], if escape { &ESCAPE[..] } else { &[] }, &close].concat(),
    })
}

/// `limit` 之后开始的声明不影响结果，不必再找。
fn next_field(text: &[u16], from: usize, limit: usize) -> Option<Field> {
    if let Some(field) = field_at(text, from, from) {
        return Some(field);
    }
    (from..text.len().min(limit.saturating_add(1)))
        .filter(|&i| text[i] == LF || text[i] == 44)
        // JS 把前缀长度加了两次，声明起点比名称晚一位；这会影响与结束标记的先后比较。
        .find_map(|i| field_at(text, i + 1, i + 2))
}

fn find_ci(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    (from..text.len()).find(|&i| text[i] == needle[0] && starts_with_ci(&text[i..], needle))
}

fn scan_request(text: &[u16], mut cursor: usize) -> Option<usize> {
    loop {
        let end = request_end(text, cursor);
        let field = next_field(text, cursor, end.map_or(usize::MAX, |e| e.start));
        let field = match (end, field) {
            (Some(end), None) => return Some(end.end),
            (Some(end), Some(field)) if end.start < field.declaration => return Some(end.end),
            (_, field) => field?,
        };
        match find_ci(text, &field.end_marker, field.marker_end) {
            Some(at) => cursor = at + field.end_marker.len(),
            None => return request_end(text, field.marker_end).map(|end| end.end),
        }
    }
}

/// 已闭合的工具请求和代码域；有未闭合的请求时返回 None。
///
/// 已闭合的请求与回执一样是硬边界：参数里没配对的围栏或反引号到请求结束为止，
/// 不能把后面的回执或请求变成“代码”。规则同 `toolRequestScanner.collectToolProtocolDomains`。
fn protocol_domains(text: &[u16], data: &[Range]) -> Option<(Vec<Range>, Vec<Code>)> {
    let masked = text
        .iter()
        .any(|&c| c == TICK || c == TILDE)
        .then(|| mask(text, data));
    let scan = |from: usize, to: usize| -> Vec<Code> {
        let Some(masked) = masked.as_ref().filter(|_| from < to) else {
            return Vec::new();
        };
        // 保留所在行的缩进长度，请求结束符后面同一行的反引号串不会被当成围栏。
        let line = line_start(text, from);
        let mut source = vec![32; from - line];
        source.extend_from_slice(&masked[from..to]);
        code_domains(&source)
            .into_iter()
            .map(|code| Code {
                range: code.range.shift(line),
                ..code
            })
            .collect()
    };
    let (mut requests, mut codes) = (Vec::new(), Vec::new());
    let mut pending = scan(0, text.len());
    let (mut from, mut cursor, mut range_at, mut code_at) = (0, 0, 0, 0);
    while let Some(start) = find(text, &REQUEST_START, cursor) {
        let content = start + REQUEST_START.len();
        while data.get(range_at).is_some_and(|range| range.end <= start) {
            range_at += 1;
        }
        while pending
            .get(code_at)
            .is_some_and(|code| code.range.end <= start)
        {
            code_at += 1;
        }
        let code = pending
            .get(code_at)
            .filter(|code| code.range.start < content);
        let end_of_line = line_end(text, start);
        // 跨行的行内代码多半是聊天正文里不成对的反引号，不能遮住真实请求；
        // 请求是否只是字面量，读完它所在的那一行就定了。
        let is_literal = |code: &Code| {
            code.range.has(start)
                && (code.fence || !text[code.range.start..code.range.end].contains(&LF))
        };
        let literal = code.is_some_and(|code| {
            if !code.fence && code.range.end > end_of_line {
                scan(from, end_of_line).iter().any(is_literal)
            } else {
                is_literal(code)
            }
        });
        if literal
            || wrapped_in_ticks(text, start, content)
            || data.get(range_at).is_some_and(|range| range.has(start))
        {
            cursor = content;
            continue;
        }
        let end = scan_request(text, content)?;
        requests.push(Range {
            start,
            end,
            closed: true,
        });
        if code.is_some_and(|code| code.range.start < start) {
            codes.extend(scan(from, start));
            pending.drain(..code_at);
        } else {
            codes.extend(pending.drain(..code_at));
        }
        if pending
            .iter()
            .any(|code| code.range.start < end && code.range.end > end)
        {
            pending = scan(end, text.len());
        } else {
            pending.retain(|code| code.range.start >= end);
        }
        code_at = 0;
        from = end;
        cursor = end;
    }
    codes.extend(pending);
    Some((requests, codes))
}

/// 最后一个安全回执的结束偏移；0 表示还要等。
pub fn tool_return_boundary(text: &[u16]) -> usize {
    let data = data_ranges(text);
    if data.is_empty() {
        return 0;
    }
    let Some((requests, codes)) = protocol_domains(text, &data) else {
        return 0;
    };
    let literal =
        |at: usize| codes.iter().any(|c| c.range.has(at)) || requests.iter().any(|r| r.has(at));
    let Some(last) = data
        .iter()
        .rev()
        .find(|range| !literal(range.start))
        .filter(|range| range.closed)
    else {
        return 0;
    };
    if text[last.start..].starts_with(&RESULT_START) {
        // 中断要求标记严格成对；渲染时按行配对的宽松规则在这里不够。
        let (mut at, mut depth) = (last.start, 0);
        while at < last.end {
            if text[at..].starts_with(&RESULT_START) {
                depth += 1;
                at += RESULT_START.len();
            } else if text[at..].starts_with(&RESULT_END) {
                depth -= 1;
                at += RESULT_END.len();
            } else {
                at += 1;
            }
        }
        if depth != 0 {
            return 0;
        }
    }
    if requests.iter().any(|request| request.start >= last.end) {
        return 0;
    }
    // 下一次调用的起始标记可能只到了一半。
    let tail = &text[last.end..];
    let partial = [&REQUEST_START, &BATCH_START, &RESULT_START]
        .into_iter()
        .any(|marker| (1..marker.len()).any(|size| tail.ends_with(&marker[..size])));
    if partial {
        0
    } else {
        last.end
    }
}

/// `splitLeadingReceipt`：开头是完整回执时返回（批次结束，含角色包裹的结束）两个偏移。
/// 其后的空白和换行一律属于后文。
pub fn leading_receipt(text: &[u16]) -> Option<(usize, usize)> {
    let body = trim_start(text);
    let opening = body.strip_prefix(&USER_START[..]).map(trim_start);
    let body = opening.unwrap_or(body);
    let start = text.len() - body.len();
    if !body.starts_with(&BATCH_START) {
        return None;
    }
    let batch = *batches(text).first()?;
    if !batch.closed || batch.start != start {
        return None;
    }
    if opening.is_none() {
        return Some((batch.end, batch.end));
    }
    let after = trim_start(&text[batch.end..]).strip_prefix(&USER_END[..])?;
    Some((batch.end, text.len() - after.len()))
}

/// 最后一个原子批次是否还没收到结束标记。
pub fn batch_open_at_end(text: &[u16]) -> bool {
    batches(text).last().is_some_and(|batch| !batch.closed)
}
