//! 消息正文：内容分段、附件的文字说明、隐藏的工具结果块（窗口与主进程两份实现）、思维链。
//! 对应 `chatContextPipeline.js` 的 `buildDefaultMessageContent`、`toolResultRegions.js` 与 `contextSanitizer.js`。

use super::jsx::{
    blank, collapse_newlines, find, is, is_line_end, is_true, merge, obj, rfind, spread, starts,
    starts_ci, string_of, text, text_of, truthy, ws, LF,
};
use super::{Materials, Need, Needs};
use crate::core::reply::js::{u, JsStr, Value};

const RESULT_START: &str = "[[VCP调用结果信息汇总:";
const RESULT_END: &str = "VCP调用结果结束]]";
const BATCH_START: &str = "<<<[VCP_TOOL_BATCH_START:";
const BATCH_END: &str = "<<<[VCP_TOOL_BATCH_END:";

fn text_part(value: JsStr) -> Value {
    obj(vec![("type", text("text")), ("text", Value::Str(value))])
}

/// `normalizeContentParts`
pub fn parts_of(content: Option<&Value>) -> Vec<Value> {
    match content {
        Some(Value::Arr(parts)) => parts
            .iter()
            .map(|part| Value::Obj(spread(Some(part))))
            .collect(),
        Some(object @ Value::Obj(_)) if object.get("text").and_then(Value::as_str).is_some() => {
            vec![text_part(
                object.get("text").and_then(Value::as_str).unwrap().to_vec(),
            )]
        }
        other => vec![text_part(text_of(other))],
    }
}

fn is_text(part: &Value) -> bool {
    is(part.get("type"), "text")
}

/// `updateFirstTextPart`：没有文本段时在最前面补一段。
pub fn update_first_text(parts: &mut Vec<Value>, transform: impl FnOnce(JsStr) -> JsStr) {
    match parts.iter_mut().find(|part| is_text(part)) {
        Some(part) => {
            let next = transform(text_of(part.get("text")));
            super::jsx::set(part, "text", Value::Str(next));
        }
        None => parts.insert(0, text_part(transform(Vec::new()))),
    }
}

// ---- 原子批次与工具结果区间（`toolBatchRegions.js`、`toolResultRegions.js`） ----

pub struct Batch {
    pub start: usize,
    pub end: usize,
    content_start: usize,
    content_end: usize,
    pub closed: bool,
}

/// `collectToolBatchRanges`
pub fn batches(source: &[u16]) -> Vec<Batch> {
    let (open, close, tail) = (u(BATCH_START), u(BATCH_END), u("]>>>"));
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(start) = find(source, &open, from) {
        let id = start + open.len();
        let id_end = id
            + source[id..]
                .iter()
                .take_while(|&&c| c != 93 && c != 13 && c != LF)
                .count();
        if id_end == id || !source[id_end..].starts_with(&tail) {
            from = start + 1;
            continue;
        }
        let content_start = id_end + tail.len();
        let token = [&close[..], &source[id..id_end], &tail].concat();
        let found = find(source, &token, content_start);
        let end = found.map_or(source.len(), |at| at + token.len());
        out.push(Batch {
            start,
            end,
            content_start,
            content_end: found.unwrap_or(source.len()),
            closed: found.is_some(),
        });
        from = end;
        if found.is_none() {
            break;
        }
    }
    out
}

/// 行首到标记之间只有空白、思维链占位符或角色分隔标记。
fn line_leading(source: &[u16], at: usize) -> bool {
    let line = source[..at]
        .iter()
        .rposition(|&c| c == LF)
        .map_or(0, |i| i + 1);
    let mut rest = &source[line..at];
    let eat = |rest: &'_ [u16], literal: &str| starts(rest, literal).then(|| literal.len());
    while let Some(&c) = rest.first() {
        if matches!(c, 32 | 9 | 13) {
            rest = &rest[1..];
        } else if let Some(size) = eat(rest, "<!--VCP_THOUGHT_CHAIN_") {
            let tail = &rest[size..];
            let digits = tail.iter().take_while(|c| (48..=57).contains(*c)).count();
            if digits == 0 || !starts(&tail[digits..], "-->") {
                return false;
            }
            rest = &tail[digits + 3..];
        } else if let Some(size) = eat(rest, "<<<[") {
            let tail = &rest[size..];
            let tail = if starts(tail, "END_") {
                &tail[4..]
            } else {
                tail
            };
            let Some(size) = eat(tail, "ROLE_DIVIDE_") else {
                return false;
            };
            let tail = &tail[size..];
            let name = tail.iter().take_while(|c| (65..=90).contains(*c)).count();
            if name == 0 || !starts(&tail[name..], "]>>>") {
                return false;
            }
            rest = &tail[name + 4..];
        } else {
            return false;
        }
    }
    true
}

fn next_start(source: &[u16], mut from: usize) -> Option<usize> {
    let marker = u(RESULT_START);
    loop {
        let at = find(source, &marker, from)?;
        if line_leading(source, at) {
            return Some(at);
        }
        from = at + marker.len();
    }
}

fn next_end(source: &[u16], mut from: usize) -> Option<usize> {
    let marker = u(RESULT_END);
    loop {
        let at = find(source, &marker, from)?;
        from = at + marker.len();
        let after = from
            + source[from..]
                .iter()
                .take_while(|&&c| c == 32 || c == 9)
                .count();
        if matches!(source.get(after), None | Some(&10) | Some(&13)) {
            return Some(at);
        }
    }
}

/// `findToolResultEnd`：嵌套的起止标记成对吞进外层。
fn result_end(source: &[u16], start: usize) -> Option<usize> {
    let (open, close) = (u(RESULT_START).len(), u(RESULT_END).len());
    let mut depth = 1;
    let mut cursor = start + open;
    let mut next = next_start(source, cursor);
    loop {
        let end = next_end(source, cursor)?;
        if let Some(inner) = next.filter(|&s| s < end) {
            depth += 1;
            cursor = inner + open;
            next = next_start(source, cursor);
            continue;
        }
        depth -= 1;
        cursor = end + close;
        if depth == 0 {
            return Some(cursor);
        }
        if next.is_some_and(|s| s < cursor) {
            next = next_start(source, cursor);
        }
    }
}

/// 已闭合的最外层工具结果区间（`collectClosedToolResultRanges`）。
fn closed_results(source: &[u16]) -> Vec<(usize, usize)> {
    let close = u(RESULT_END);
    let mut out = Vec::new();
    let mut append = |part: &[u16], offset: usize, recover: bool| {
        let mut cursor = 0;
        while let Some(start) = next_start(part, cursor) {
            match result_end(part, start) {
                Some(end) => {
                    out.push((start + offset, end + offset));
                    cursor = end;
                }
                None => {
                    // 后端批次是硬边界：载荷里不配对的旧标记收到最后一个结束标记为止。
                    if let Some(last) = rfind(part, &close).filter(|&last| recover && last >= start)
                    {
                        out.push((start + offset, last + close.len() + offset));
                    }
                    break;
                }
            }
        }
    };
    let mut cursor = 0;
    for batch in batches(source) {
        append(&source[cursor..batch.start], cursor, false);
        append(
            &source[batch.content_start..batch.content_end],
            batch.content_start,
            batch.closed,
        );
        cursor = batch.end;
    }
    append(&source[cursor..], cursor, false);
    out
}

/// 工具结果块是否标了隐藏：起始标记后的 `[HIDDEN]`，或开头几行里的“注入上下文: 隐藏”。
fn hidden(raw: &[u16]) -> bool {
    let head = &raw[u(RESULT_START).len().min(raw.len())..];
    let head = &head[head.iter().take_while(|&&c| ws(c)).count()..];
    if ["[hidden]", "<!--hidden-->", "(hidden)"]
        .iter()
        .any(|mark| starts_ci(head, mark))
    {
        return true;
    }
    let first = &raw[..raw.len().min(300)];
    (0..first.len())
        .filter(|&at| at == 0 || is_line_end(first[at - 1]))
        .any(|at| {
            let skip = |from: usize| {
                from + first[from..]
                    .iter()
                    .take_while(|&&c| c == 32 || c == 9)
                    .count()
            };
            let dash = skip(at);
            if first.get(dash) != Some(&45) {
                return false;
            }
            let key = skip(dash + 1);
            let Some(size) = ["注入上下文", "上下文注入", "上下文状态", "context"]
                .iter()
                .find(|name| starts_ci(&first[key..], name))
                .map(|name| name.encode_utf16().count())
            else {
                return false;
            };
            if first.get(key + size) != Some(&58) {
                return false;
            }
            let value = key + size + 1;
            let value = value + first[value..].iter().take_while(|&&c| ws(c)).count();
            ["隐藏", "hidden", "false", "否"]
                .iter()
                .any(|word| starts_ci(&first[value..], word))
        })
}

/// 窗口一侧的实现（`toolResultRegions.js` 的 `stripHiddenToolResults`）。
pub fn strip_hidden_window(source: &[u16]) -> JsStr {
    if find(source, &u(RESULT_START), 0).is_none() {
        return source.to_vec();
    }
    let ranges: Vec<_> = closed_results(source)
        .into_iter()
        .filter(|&(start, end)| hidden(&source[start..end]))
        .collect();
    if ranges.is_empty() {
        return source.to_vec();
    }
    let mut out = Vec::with_capacity(source.len());
    let mut cursor = 0;
    for (start, end) in ranges {
        out.extend_from_slice(&source[cursor..start]);
        cursor = end;
    }
    out.extend_from_slice(&source[cursor..]);
    collapse_newlines(&out)
}

/// 主进程一侧的实现（`contextSanitizer.js` 的 `stripHiddenToolResults`）：不看行首，按出现顺序配对。
pub fn strip_hidden_main(source: &[u16]) -> JsStr {
    let (open, close) = (u(RESULT_START), u(RESULT_END));
    if find(source, &open, 0).is_none() {
        return source.to_vec();
    }
    let mut out = Vec::with_capacity(source.len());
    let mut cursor = 0;
    while cursor < source.len() {
        let Some(start) = find(source, &open, cursor) else {
            out.extend_from_slice(&source[cursor..]);
            break;
        };
        let mut depth = 1;
        let mut scan = start + open.len();
        let mut block_end = None;
        while let Some(end) = find(source, &close, scan) {
            if let Some(inner) = find(source, &open, scan).filter(|&inner| inner < end) {
                depth += 1;
                scan = inner + open.len();
                continue;
            }
            depth -= 1;
            scan = end + close.len();
            if depth == 0 {
                block_end = Some(scan);
                break;
            }
        }
        let Some(end) = block_end else {
            // 未闭合，原样保留。
            out.extend_from_slice(&source[cursor..start + open.len()]);
            cursor = start + open.len();
            continue;
        };
        out.extend_from_slice(
            &source[cursor..if hidden(&source[start..end]) {
                start
            } else {
                end
            }],
        );
        cursor = end;
    }
    collapse_newlines(&out)
}

// ---- 思维链（`contextSanitizer.js` 的 `stripThoughtChains`） ----

fn blanks(source: &[u16], at: usize) -> usize {
    at + source[at..]
        .iter()
        .take_while(|&&c| c == 32 || c == 9)
        .count()
}

/// `\r?\n`
fn newline(source: &[u16], at: usize) -> Option<usize> {
    match (source.get(at), source.get(at + 1)) {
        (Some(&LF), _) => Some(at + 1),
        (Some(&13), Some(&LF)) => Some(at + 2),
        _ => None,
    }
}

/// `[ \t]*(?:\r?\n|$)`，`$` 带 m 标志。
fn line_tail(source: &[u16], at: usize) -> Option<usize> {
    let at = blanks(source, at);
    newline(source, at).or_else(|| source.get(at).is_none_or(|&c| is_line_end(c)).then_some(at))
}

/// 字面量之后的偏移。
fn eat(source: &[u16], at: usize, literal: &str) -> Option<usize> {
    starts(source.get(at..)?, literal).then(|| at + literal.encode_utf16().count())
}

fn chain_open(source: &[u16], at: usize) -> Option<usize> {
    let mut at = eat(source, blanks(source, at), "[--- VCP元思考链")?;
    // 可选的 `: "标题"`；标题里不能有引号，但可以换行。
    if source.get(at) == Some(&58) {
        let quote = at + 1 + source[at + 1..].iter().take_while(|&&c| ws(c)).count();
        if source.get(quote) != Some(&34) {
            return None;
        }
        at = quote + 1 + source[quote + 1..].iter().position(|&c| c == 34)? + 1;
    }
    at += source[at..].iter().take_while(|&&c| ws(c)).count();
    newline(source, blanks(source, eat(source, at, "---]")?))
}

fn chain_close(source: &[u16], at: usize) -> Option<usize> {
    line_tail(
        source,
        eat(source, blanks(source, at), "[--- 元思考链结束 ---]")?,
    )
}

fn tag(source: &[u16], at: usize, closing: bool) -> Option<usize> {
    let mut at = blanks(source, at);
    if !starts(&source[at..], if closing { "</" } else { "<" }) {
        return None;
    }
    at += 1 + usize::from(closing);
    let name = ["thinking", "think", "thoughts", "thought"]
        .iter()
        .find(|name| starts_ci(&source[at..], name) && source.get(at + name.len()) == Some(&62))?;
    Some(at + name.len() + 1)
}

fn tag_open(source: &[u16], at: usize) -> Option<usize> {
    newline(source, blanks(source, tag(source, at, false)?))
}

fn tag_close(source: &[u16], at: usize) -> Option<usize> {
    line_tail(source, tag(source, at, true)?)
}

/// 删掉“起止标记各自独占一行”的块：`^开头…\n[\s\S]*?^结尾`（g、m 标志）。
fn strip_blocks(
    source: &[u16],
    open: fn(&[u16], usize) -> Option<usize>,
    close: fn(&[u16], usize) -> Option<usize>,
) -> JsStr {
    let line_start = |at: usize| at == 0 || is_line_end(source[at - 1]);
    let mut out = Vec::with_capacity(source.len());
    let (mut cursor, mut at) = (0, 0);
    // 没有结尾的开头不必每次都扫到文末：记下从哪里起已经确认没有结尾了。
    let mut barren = usize::MAX;
    while at < source.len() {
        let end = (line_start(at))
            .then(|| open(source, at))
            .flatten()
            .and_then(|body| {
                if body >= barren {
                    return None;
                }
                let found = (body..=source.len())
                    .filter(|&q| line_start(q))
                    .find_map(|q| close(source, q));
                if found.is_none() {
                    barren = body;
                }
                found
            });
        match end {
            Some(end) => {
                out.extend_from_slice(&source[cursor..at]);
                cursor = end;
                at = end;
            }
            None => at += 1,
        }
    }
    out.extend_from_slice(&source[cursor..]);
    out
}

pub fn strip_thought_chains(source: &[u16]) -> JsStr {
    strip_blocks(
        &strip_blocks(source, chain_open, chain_close),
        tag_open,
        tag_close,
    )
}

// ---- 附件 ----

fn or<'a>(candidates: &[Option<&'a Value>]) -> Option<&'a Value> {
    candidates
        .iter()
        .copied()
        .flatten()
        .find(|value| value.truthy())
}

fn live_reference(attachment: &Value, data: &Value) -> bool {
    is_true(attachment.get("isLiveReference")) || is_true(data.get("isLiveReference"))
}

pub(super) fn origin(data: &Value) -> JsStr {
    let reference = data.get("workspaceRef");
    if is(data.get("liveSource"), "workspace") || truthy(reference) {
        let (alias, path) = (
            reference.and_then(|r| r.get("alias")),
            reference.and_then(|r| r.get("relPath")),
        );
        let mut out = u("工作区");
        if truthy(alias) && truthy(path) {
            out.extend(u(" "));
            out.extend(string_of(alias));
            out.extend(u(": "));
            out.extend(string_of(path));
        }
        return out;
    }
    u(if is(data.get("liveSource"), "external") {
        "外部源文件引用"
    } else {
        "笔记区实时文件"
    })
}

/// `describeLiveReference`
pub(super) fn live_label(data: &Value) -> JsStr {
    let mut out = origin(data);
    if is(data.get("liveSource"), "workspace") || truthy(data.get("workspaceRef")) {
        out.extend(u("，实时文件，可直接修改"));
        out
    } else if is(data.get("liveSource"), "external") {
        u("外部源文件实时引用，可直接修改")
    } else {
        u("笔记区实时文件，可直接修改")
    }
}

fn mime(attachment: &Value, data: &Value) -> JsStr {
    or(&[attachment.get("type"), data.get("type")])
        .map_or_else(|| u("application/octet-stream"), |v| string_of(Some(v)))
}

fn join(pieces: &[&[u16]]) -> JsStr {
    pieces.concat()
}

/// `appendAttachmentContext`
fn describe(body: &[u16], attachment: &Value, data: &Value, snapshot: Option<&Value>) -> JsStr {
    let path = or(&[
        attachment.get("src"),
        attachment.get("internalPath"),
        data.get("internalPath"),
        attachment.get("name"),
        data.get("name"),
    ])
    .map_or_else(|| u("未知文件"), |v| string_of(Some(v)));
    let name = or(&[attachment.get("name"), data.get("name")])
        .map_or_else(|| u("未知文件"), |v| string_of(Some(v)));
    let frames = or(&[data.get("imageFrames"), attachment.get("imageFrames")]);
    let fallback = or(&[data.get("extractedText"), attachment.get("extractedText")]);
    let fallback_text = fallback.map(|v| string_of(Some(v))).unwrap_or_default();
    let extracted = match snapshot.and_then(|s| s.get("text")).and_then(Value::as_str) {
        Some(live) => live.to_vec(),
        None => fallback_text.clone(),
    };
    let head = join(&[body, &u("\n\n[附加文件: "), &path]);
    let close = join(&[&u("\n[/附加文件结束: "), &name, &u("]")]);

    if live_reference(attachment, data) {
        let binary = is_true(data.get("binarySkipped"));
        let oversize = is_true(data.get("oversizePathOnly"));
        let status = snapshot
            .and_then(|s| s.get("status"))
            .filter(|s| s.truthy());
        let origin = origin(data);
        let is_status = |name: &str| match status {
            Some(status) => is(Some(status), name),
            None => match name {
                "binary_skipped" => truthy(data.get("binarySkipped")),
                "oversize_path_only" => {
                    !truthy(data.get("binarySkipped")) && truthy(data.get("oversizePathOnly"))
                }
                _ => false,
            },
        };
        if is_status("binary_skipped") || binary {
            return join(&[
                &head,
                &u(" ("),
                &origin,
                &u(" · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]"),
            ]);
        }
        if is_status("oversize_path_only") || oversize {
            return join(&[
                &head,
                &u(" ("),
                &origin,
                &u(" · 超大文件未内联全文，可按需通过工具分片读取该路径)]"),
            ]);
        }
        if is_status("missing") {
            if truthy(fallback) {
                return join(&[
                    &head,
                    &u(" ("),
                    &origin,
                    &u(" · 源文件当前未在原路径找到，以下为附加时的历史快照)]\n"),
                    &fallback_text,
                    &close,
                ]);
            }
            return join(&[
                &head,
                &u(" ("),
                &origin,
                &u(" · 源文件当前未在原路径找到，无可用文本快照)]"),
            ]);
        }
        return join(&[
            &head,
            &u(" ("),
            &live_label(data),
            &u(")]\n"),
            &extracted,
            &close,
        ]);
    }

    if let Some(frames) = frames
        .and_then(Value::as_arr)
        .filter(|frames| !frames.is_empty())
    {
        let total = data
            .get("pdfMeta")
            .and_then(|meta| meta.get("totalPages"))
            .filter(|v| v.truthy());
        let count = u(&frames.len().to_string());
        let hint = match total {
            Some(total) => join(&[
                &u("(扫描版/图像型PDF，已内联 "),
                &count,
                &u(" 页高清多模态图像/共 "),
                &string_of(Some(total)),
                &u(" 页)"),
            ]),
            None => join(&[
                &u("(扫描版/图像型PDF，已提供 "),
                &count,
                &u(" 页多模态图像)"),
            ]),
        };
        let summary = if extracted.is_empty() {
            Vec::new()
        } else {
            join(&[&u("\n"), &extracted])
        };
        return join(&[&head, &u(" "), &hint, &u("]"), &summary]);
    }
    if !extracted.is_empty() {
        return join(&[&head, &u("]\n"), &extracted, &close]);
    }
    // 取过正文而没取到：照实写明，不留一行没有内容的路径。
    if let Some(reason) = data.get("extractionError").filter(|reason| reason.truthy()) {
        return join(&[
            &head,
            &u(" (正文提取失败："),
            &string_of(Some(reason)),
            &u(")]"),
        ]);
    }
    if starts(&mime(attachment, data), "image/") {
        return join(&[body, &u("\n\n[附加图片: "), &path, &u("]")]);
    }
    join(&[&head, &u("]")])
}

/// 实时引用此刻的状态（`refreshLiveReferenceSnapshot`）：要读文件的那一种向主进程取材。
fn live_snapshot(
    attachment: &Value,
    data: &Value,
    materials: &Materials,
    needs: &mut Needs,
) -> Option<Value> {
    if !live_reference(attachment, data) {
        return None;
    }
    let status = |name: &str| Some(obj(vec![("status", text(name)), ("text", Value::Null)]));
    if is_true(data.get("binarySkipped")) {
        return status("binary_skipped");
    }
    if is_true(data.get("oversizePathOnly")) {
        return status("oversize_path_only");
    }
    let mut reference = data.clone();
    super::jsx::set(&mut reference, "isLiveReference", Value::Bool(true));
    let key = or(&[
        reference.get("sourcePath"),
        reference.get("internalPath"),
        reference.get("src"),
    ])
    .map(|v| string_of(Some(v)));
    let key = key.unwrap_or_default();
    match materials.live_references.iter().find(|(k, _)| *k == key) {
        Some((_, snapshot)) => Some(snapshot.clone()),
        None => {
            needs.push(Need::LiveReference {
                key,
                attachment: reference,
            });
            None
        }
    }
}

/// 文档附件的正文要不要向主进程取；要的话给出来源与类型。桌面端附加时就取好了（`storeFile`），
/// 上传来的没有；旧版本固定按 UTF-8 解码留下的乱码（含 U+FFFD）也重取一次。取过的带 `textExtractedAt`，不再问。
pub fn text_source(attachment: &Value, data: &Value) -> Option<(JsStr, JsStr)> {
    if live_reference(attachment, data) || truthy(data.get("textExtractedAt")) {
        return None;
    }
    if or(&[data.get("imageFrames"), attachment.get("imageFrames")])
        .and_then(Value::as_arr)
        .is_some_and(|frames| !frames.is_empty())
    {
        return None;
    }
    let stored = or(&[data.get("extractedText"), attachment.get("extractedText")]);
    if stored.is_some_and(|text| !string_of(Some(text)).contains(&0xFFFD)) {
        return None;
    }
    let source = string_of(Some(or(&[
        attachment.get("src"),
        attachment.get("internalPath"),
        data.get("internalPath"),
    ])?));
    let kind = mime(attachment, data);
    let wanted = crate::core::attachments::desktop_extracts_text(
        &String::from_utf16_lossy(&source),
        &String::from_utf16_lossy(&kind),
    );
    wanted.then_some((source, kind))
}

/// 主进程取到的正文并进附件：字段同 `storeFile` 写的那几项，另记下取过的时间与没取到的原因。
pub fn apply_text(data: &mut Value, answer: &Value, at: f64) {
    let text = answer
        .get("text")
        .filter(|text| text.as_str().is_some() && text.truthy());
    let frames = answer
        .get("imageFrames")
        .filter(|frames| frames.as_arr().is_some_and(|frames| !frames.is_empty()));
    if let Some(text) = text {
        super::jsx::set(data, "extractedText", text.clone());
    }
    if let Some(frames) = frames {
        super::jsx::set(data, "imageFrames", frames.clone());
    }
    if let Some(meta) = answer.get("pdfMeta").filter(|meta| meta.truthy()) {
        super::jsx::set(data, "pdfMeta", meta.clone());
    }
    // 重取没成而原来有一份（乱码）的，留着那一份，不换成一句“失败”。
    if text.is_none() && frames.is_none() && !truthy(data.get("extractedText")) {
        let reason = answer
            .get("error")
            .filter(|reason| reason.truthy())
            .map_or_else(|| u("未能取出正文"), |reason| string_of(Some(reason)));
        super::jsx::set(data, "extractionError", Value::Str(reason));
    }
    super::jsx::set(data, "textExtractedAt", Value::Num(at));
}

/// 把取到的正文写进一条消息的附件里（有 `_fileManagerData` 的写在它里面）。有改动时返回 true。
pub fn keep_texts(message: &mut Value, texts: &[(JsStr, Value)], at: f64) -> bool {
    let Value::Obj(fields) = message else {
        return false;
    };
    let Some((_, Value::Arr(attachments))) = fields
        .iter_mut()
        .find(|(key, _)| crate::core::reply::js::eq(key, "attachments"))
    else {
        return false;
    };
    let mut changed = false;
    for attachment in attachments
        .iter_mut()
        .filter(|attachment| !is_true(attachment.get("hiddenInContext")))
    {
        let data = merge(
            spread(Some(attachment)),
            spread(attachment.get("_fileManagerData")),
        );
        let Some((source, _)) = text_source(attachment, &data) else {
            continue;
        };
        let Some((_, answer)) = texts.iter().find(|(key, _)| *key == source) else {
            continue;
        };
        let Value::Obj(own) = attachment else {
            continue;
        };
        match own.iter_mut().find(|(key, value)| {
            crate::core::reply::js::eq(key, "_fileManagerData") && matches!(value, Value::Obj(_))
        }) {
            Some((_, inner)) => apply_text(inner, answer, at),
            None => apply_text(attachment, answer, at),
        }
        changed = true;
    }
    changed
}

/// 可内联的图片、音频、视频帧（`readAttachmentFrames`）。
fn frames(
    attachment: &Value,
    data: &Value,
    materials: &Materials,
    needs: &mut Needs,
) -> Option<(JsStr, Vec<Value>)> {
    let embedded = or(&[data.get("imageFrames"), attachment.get("imageFrames")]);
    if let Some(frames) = embedded
        .and_then(Value::as_arr)
        .filter(|frames| !frames.is_empty())
    {
        return Some((u("image/jpeg"), frames.to_vec()));
    }
    let kind = mime(attachment, data);
    let image = starts(&kind, "image/");
    if !image && !starts(&kind, "audio/") && !starts(&kind, "video/") {
        return None;
    }
    let source = string_of(Some(or(&[
        attachment.get("src"),
        attachment.get("internalPath"),
        data.get("internalPath"),
    ])?));
    match materials
        .attachment_frames
        .iter()
        .find(|(key, _)| *key == source)
    {
        Some((_, frames)) => Some((if image { u("image/jpeg") } else { kind }, frames.clone()?)),
        None => {
            needs.push(Need::AttachmentFrames { source });
            None
        }
    }
}

/// `buildDefaultMessageContent`
pub fn default_parts(
    message: &Value,
    with_frames: bool,
    materials: &Materials,
    needs: &mut Needs,
) -> Vec<Value> {
    let original = parts_of(message.get("content"));
    let texts: Vec<JsStr> = original
        .iter()
        .filter(|part| is_text(part))
        .map(|part| text_of(part.get("text")))
        .collect();
    let mut body = strip_hidden_window(&texts.join(&LF));
    let mut media: Vec<Value> = original.into_iter().filter(|part| !is_text(part)).collect();
    let attachments = message
        .get("attachments")
        .and_then(Value::as_arr)
        .unwrap_or_default();
    let is_hidden = |attachment: &Value| is_true(attachment.get("hiddenInContext"));
    for attachment in attachments
        .iter()
        .filter(|attachment| !is_hidden(attachment))
    {
        let mut data = merge(
            spread(Some(attachment)),
            spread(attachment.get("_fileManagerData")),
        );
        if let Some((source, kind)) = text_source(attachment, &data) {
            match materials
                .attachment_texts
                .iter()
                .find(|(key, _)| *key == source)
            {
                Some((_, answer)) => apply_text(&mut data, answer, 0.0),
                None => {
                    let name = or(&[attachment.get("name"), data.get("name")])
                        .map(|name| string_of(Some(name)))
                        .unwrap_or_default();
                    needs.push(Need::AttachmentText { source, kind, name });
                }
            }
        }
        let snapshot = live_snapshot(attachment, &data, materials, needs);
        body = describe(&body, attachment, &data, snapshot.as_ref());
        if !with_frames {
            continue;
        }
        let Some((kind, frames)) = frames(attachment, &data, materials, needs) else {
            continue;
        };
        for frame in &frames {
            let url = join(&[&u("data:"), &kind, &u(";base64,"), &string_of(Some(frame))]);
            media.push(obj(vec![
                ("type", text("image_url")),
                ("image_url", obj(vec![("url", Value::Str(url))])),
            ]));
        }
    }
    let mut parts = Vec::new();
    if !blank(&body) {
        parts.push(text_part(body));
    }
    parts.append(&mut media);
    if parts.is_empty() && is(message.get("role"), "user") {
        parts.push(text_part(u(if attachments.is_empty() {
            "(空消息)"
        } else if attachments.iter().all(is_hidden) {
            "(用户消息中的附件已从上下文隐藏)"
        } else {
            "(用户发送了附件，但无文本或可内联内容)"
        })));
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(units: &[u16]) -> String {
        String::from_utf16(units).unwrap()
    }

    #[test]
    fn thought_chains_need_their_own_lines() {
        let strip = |text: &str| s(&strip_thought_chains(&u(text)));
        assert_eq!(strip("a\n<think>\nx\n</think>\nb"), "a\nb");
        assert_eq!(
            strip("行内 <think>x</think> 保留"),
            "行内 <think>x</think> 保留"
        );
        assert_eq!(strip("<THINKING>\nx\n</thought>"), "");
        assert_eq!(
            strip("[--- VCP元思考链: \"题\" ---]\nx\n[--- 元思考链结束 ---]\r\n后"),
            "后"
        );
        assert_eq!(strip("<think>\n没有结尾"), "<think>\n没有结尾");
        assert_eq!(
            strip("  [--- VCP元思考链 ---]  \r\nx\r\n[--- 元思考链结束 ---]"),
            ""
        );
    }

    #[test]
    fn hidden_blocks_differ_between_the_two_sides() {
        let block = "[[VCP调用结果信息汇总: [HIDDEN]\n- x\nVCP调用结果结束]]";
        assert_eq!(
            s(&strip_hidden_window(&u(&format!("a\n\n{block}\n\nb")))),
            "a\n\nb"
        );
        // 不在行首的块：窗口一侧不认，主进程一侧照剥。
        let inline = format!("正文 {block} 后");
        assert_eq!(s(&strip_hidden_window(&u(&inline))), inline);
        assert_eq!(s(&strip_hidden_main(&u(&inline))), "正文  后");
        let meta = "[[VCP调用结果信息汇总:\n - Context: Hidden\nVCP调用结果结束]]";
        assert_eq!(s(&strip_hidden_main(&u(meta))), "");
    }
}
