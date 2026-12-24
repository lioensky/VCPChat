import { TOOL_BATCH_END_PREFIX, TOOL_BATCH_START_PREFIX, collectToolBatchRanges } from '../renderer/toolBatchRegions.js';

const ROLE_START_MARKER = '<<<[ROLE_DIVIDE_USER]>>>';
const ROLE_END_MARKER = '<<<[END_ROLE_DIVIDE_USER]>>>';
const ROLE_START = /^\s*<<<\[ROLE_DIVIDE_USER\]>>>\s*/u;
const ROLE_END = /^\s*<<<\[END_ROLE_DIVIDE_USER\]>>>/u;
// 旧历史把角色结束符后的换行存在回执段里，新历史存在后面的正文里；回放时都不算模型说的话。
const ROLE_END_LINE = /^[ \t]*(?:\r?\n|$)/u;

/**
 * Only an immediately following, fully closed receipt can close a structured FC.
 * 回执段到批次结束符（有角色包裹时到角色结束符）为止，其后的空白和换行一律属于后文，
 * 因此结果只取决于文本，与网络怎样切片无关。
 */
export function splitLeadingReceipt(text) {
    const opening = ROLE_START.exec(text);
    const start = opening?.[0].length ?? text.length - text.trimStart().length;
    if (!text.startsWith(TOOL_BATCH_START_PREFIX, start)) return null;
    const [batch] = collectToolBatchRanges(text);
    if (!batch?.closed || batch.start !== start) return null;
    const closing = opening && ROLE_END.exec(text.slice(batch.end));
    if (opening && !closing) return null;
    const end = batch.end + (closing?.[0].length ?? 0);
    return { receipt: text.slice(batch.start, batch.end), raw: text.slice(0, end), rest: text.slice(end), wrapped: Boolean(opening) };
}

const DEAD = Object.freeze({ dead: true });

/** 开头文本还能否成为回执：null 不可能；'' 标记没收全；否则为该批次的结束符。 */
function leadingBatchEnd(text) {
    let head = text.trimStart();
    if (ROLE_START_MARKER.startsWith(head)) return '';
    if (head.startsWith(ROLE_START_MARKER)) head = head.slice(ROLE_START_MARKER.length).trimStart();
    if (TOOL_BATCH_START_PREFIX.startsWith(head)) return '';
    if (!head.startsWith(TOOL_BATCH_START_PREFIX)) return null;
    const [matched, id, close] = /^([^\]\r\n]*)(\]?>{0,3})/.exec(head.slice(TOOL_BATCH_START_PREFIX.length));
    if (id && close === ']>>>') return `${TOOL_BATCH_END_PREFIX}${id}]>>>`;
    return TOOL_BATCH_START_PREFIX.length + matched.length === head.length && (id || !close) ? '' : null;
}

/**
 * 逐片等待回执闭合，闭合前只看新到的 text，不重扫 content（已收全文，含 text）。
 * progress 是不可变的上一步结果，首片传 undefined。返回 { sealed } 或 { progress }；progress.dead 表示不会再封存。
 */
export function advanceLeadingReceipt(progress, text, content) {
    if (progress?.dead) return { progress };
    let { endToken, window = '', after } = progress ?? {};
    if (!endToken) {
        endToken = leadingBatchEnd(content);
        if (endToken === null) return { progress: DEAD };
        if (!endToken) return { progress: undefined };
        window = '';
        text = content;
    }
    if (after === undefined) {
        window += text;
        const at = window.indexOf(endToken);
        if (at < 0) return { progress: Object.freeze({ endToken, window: window.slice(1 - endToken.length) }) };
        after = window.slice(at + endToken.length);
        const sealed = splitLeadingReceipt(content);
        if (sealed) return { sealed };
    } else after += text;
    // 批次已闭合，只差外层的角色结束符。
    const rest = after.trimStart();
    if (rest.startsWith(ROLE_END_MARKER)) return { sealed: splitLeadingReceipt(content) };
    return { progress: ROLE_END_MARKER.startsWith(rest) ? Object.freeze({ endToken, after }) : DEAD };
}

// 分段是不可变值，推进状态跟着对应的那个尾段走；没有状态（刚从历史恢复）就从该段全文算起。
const receiptProgress = new WeakMap();

/** One boundary rule for the session snapshot and the live DOM projection. */
export function appendAssistantSegmentText(segments, text) {
    const tail = segments.at(-1);
    const extend = typeof tail?.content === 'string' && !tail.receipt;
    const prefix = extend ? segments.slice(0, -1) : segments;
    const incoming = (extend ? tail.content : '') + text;
    const { sealed, progress } = prefix.at(-1)?.tool_calls
        ? advanceLeadingReceipt(extend ? receiptProgress.get(tail) : undefined, text, incoming) : {};
    if (!sealed) {
        const segment = Object.freeze({ content: incoming });
        if (progress) receiptProgress.set(segment, progress);
        return [...prefix, segment];
    }
    return [...prefix, Object.freeze({ content: sealed.raw, receipt: true }),
        ...(sealed.rest ? [Object.freeze({ content: sealed.rest })] : [])];
}
/** Storage remains one chat bubble; only this projection builds replayable turns. */
export function splitHostedAssistantTurns(segments) {
    const turns = [];
    let content = '';
    let pending = null;
    let afterRole = false;
    const flush = () => {
        if (content.trim()) turns.push({ content });
        content = '';
        pending = null;
    };
    for (const segment of segments) {
        if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) {
            if (pending) flush();
            pending = segment.tool_calls;
            afterRole = false;
            continue;
        }
        if (typeof segment?.content !== 'string') continue;
        if (!pending) {
            // 角色结束符所在行剩下的空白不进入对话。
            content += afterRole ? segment.content.replace(ROLE_END_LINE, '') : segment.content;
            afterRole = false;
            continue;
        }
        const sealed = splitLeadingReceipt(segment.content);
        if (sealed) {
            const { rest, receipt, wrapped } = sealed;
            turns.push({ content, tool_calls: pending, receipt });
            content = wrapped ? rest.replace(ROLE_END_LINE, '') : rest;
            // 旧历史已把这一行存在回执段里，后面的正文原样保留。
            afterRole = wrapped && !rest;
            pending = null;
        } else {
            flush();
            // With a role wrapper or bare batch prefix this is a partial receipt,
            // not model prose. Leave it in history, but never replay it as dialogue.
            if (!/^\s*<<<\[(?:ROLE_DIVIDE_USER|VCP_TOOL_BATCH_START)/u.test(segment.content)) content = segment.content;
        }
    }
    flush();
    return turns;
}

/** Replay prose and sealed receipts; native call IDs belong to the live loop. */
export function expandHostedHistoryMessage(message, { onSealedCalls } = {}) {
    if (message?.role !== 'assistant' || !Array.isArray(message.assistantSegments)) return [message];
    const { assistantSegments, ...base } = message;
    delete base.tool_calls;
    delete base.tool_call_id;
    delete base.function_call;
    const flat = assistantSegments.map(segment => segment?.content ?? '').join('');
    if (typeof base.content === 'string' && flat !== base.content) return [base];
    const projected = [];
    let hasAssistant = false;
    for (const { content, receipt, tool_calls } of splitHostedAssistantTurns(assistantSegments)) {
        if (content.trim() || (!hasAssistant && base.attachments?.length)) {
            projected.push({ ...base, content, ...(hasAssistant ? { attachments: [] } : {}) });
            hasAssistant = true;
        }
        if (tool_calls) {
            const entry = { role: 'user', content: receipt };
            onSealedCalls?.(tool_calls, entry);
            projected.push(entry);
        }
    }
    if (!hasAssistant && base.attachments?.length) projected.unshift({ ...base, content: '' });
    return projected;
}

/** The flat editor edits text, never the structured call records. */
export function reconcileEditedAssistantSegments(segments, text) {
    if (!Array.isArray(segments) || typeof text !== 'string') return segments;
    let original = segments.map(segment => segment.content ?? '').join('');
    if (text === original) return segments;
    // textarea.value folds CRLF and CR into LF. Compare in that same coordinate
    // space so a trailing edit does not span every receipt after the first CR.
    if (original.includes('\r') && !text.includes('\r')) {
        let afterCR = false;
        segments = segments.map(segment => {
            const raw = segment.content;
            if (typeof raw !== 'string' || !raw) return segment;
            // A CRLF can straddle two text segments in the flat editor.
            const content = (afterCR && raw.startsWith('\n') ? raw.slice(1) : raw).replace(/\r\n?/g, '\n');
            afterCR = raw.endsWith('\r');
            return content === raw ? segment : { ...segment, content };
        });
        original = segments.map(segment => segment.content ?? '').join('');
        if (text === original) return segments;
    }
    let start = 0;
    while (start < original.length && start < text.length && original[start] === text[start]) start++;
    let end = original.length, newEnd = text.length;
    while (end > start && newEnd > start && original[end - 1] === text[newEnd - 1]) { end--; newEnd--; }
    const inserted = text.slice(start, newEnd);
    const result = segments.slice();
    let offset = 0, placed = false;
    for (const [index, segment] of segments.entries()) {
        if (typeof segment.content !== 'string') continue;
        const next = offset + segment.content.length;
        if (next > start && offset < end || !placed && start >= offset && start < next) {
            const from = Math.max(0, start - offset);
            const to = Math.min(segment.content.length, end - offset);
            result[index] = { ...segment, content: segment.content.slice(0, from) + (placed ? '' : inserted) + segment.content.slice(to) };
            placed = true;
        }
        offset = next;
    }
    if (!placed && inserted) result.push({ content: inserted });
    return result;
}