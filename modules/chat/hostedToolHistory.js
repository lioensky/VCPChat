import { TOOL_BATCH_START_PREFIX, collectToolBatchRanges } from '../renderer/toolBatchRegions.js';

const ROLE_START = /^\s*<<<\[ROLE_DIVIDE_USER\]>>>\s*/u;
const ROLE_END = /^\s*<<<\[END_ROLE_DIVIDE_USER\]>>>[ \t]*(?:\r?\n|$)/u;

/** Only an immediately following, fully closed receipt can close a structured FC. */
export function splitLeadingReceipt(text) {
    const opening = ROLE_START.exec(text);
    const start = opening?.[0].length ?? text.length - text.trimStart().length;
    if (!text.startsWith('<<<[VCP_TOOL_BATCH_START:', start)) return null;
    const [batch] = collectToolBatchRanges(text);
    if (!batch?.closed || batch.start !== start) return null;
    const closing = opening && ROLE_END.exec(text.slice(batch.end));
    if (opening && !closing) return null;
    const end = batch.end + (closing?.[0].length ?? 0);
    return { receipt: text.slice(batch.start, batch.end), raw: text.slice(0, end), rest: text.slice(end) };
}

const ROLE_START_MARKER = '<<<[ROLE_DIVIDE_USER]>>>';
const ROLE_END_MARKER = '<<<[END_ROLE_DIVIDE_USER]>>>';

/**
 * 调用之后的这一段是否还可能封成回执：标记还没收全、批次还没闭合，或只差外层的角色结束符。
 * 这时它还不是正文，流式投影不应先把工具结果当正文画出来，等封口后再收进工具卡。
 */
export function mayBecomeReceipt(segments, index) {
    const segment = segments?.[index];
    if (!segments[index - 1]?.tool_calls || typeof segment?.content !== 'string' || segment.receipt) return false;
    let head = segment.content.trimStart();
    if (ROLE_START_MARKER.startsWith(head)) return true;
    const wrapped = head.startsWith(ROLE_START_MARKER);
    if (wrapped) head = head.slice(ROLE_START_MARKER.length).trimStart();
    if (TOOL_BATCH_START_PREFIX.startsWith(head)) return true;
    if (!head.startsWith(TOOL_BATCH_START_PREFIX)) return false;
    const [batch] = collectToolBatchRanges(head);
    // 批次开头还没写完：只要还没出现结束括号和换行，就仍可能是回执。
    if (!batch) return !/\]>>>|[\r\n]/.test(head);
    if (batch.start !== 0) return false;
    if (!batch.closed) return true;
    return wrapped && ROLE_END_MARKER.startsWith(head.slice(batch.end).trimStart());
}

/** One boundary rule for the session snapshot and the live DOM projection. */
export function appendAssistantSegmentText(segments, text) {
    const tail = segments.at(-1);
    const extend = typeof tail?.content === 'string' && !tail.receipt;
    const prefix = extend ? segments.slice(0, -1) : segments;
    const incoming = (extend ? tail.content : '') + text;
    const sealed = prefix.at(-1)?.tool_calls && splitLeadingReceipt(incoming);
    if (!sealed) return [...prefix, Object.freeze({ content: incoming })];
    return [...prefix, Object.freeze({ content: sealed.raw, receipt: true }),
        ...(sealed.rest ? [Object.freeze({ content: sealed.rest })] : [])];
}
/** Storage remains one chat bubble; only this projection builds replayable turns. */
export function splitHostedAssistantTurns(segments) {
    const turns = [];
    let content = '';
    let pending = null;
    const flush = () => {
        if (content.trim()) turns.push({ content });
        content = '';
        pending = null;
    };
    for (const segment of segments) {
        if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) {
            if (pending) flush();
            pending = segment.tool_calls;
            continue;
        }
        if (typeof segment?.content !== 'string') continue;
        if (!pending) {
            content += segment.content;
            continue;
        }
        const sealed = splitLeadingReceipt(segment.content);
        if (sealed) {
            const { rest, receipt } = sealed;
            turns.push({ content, tool_calls: pending, receipt });
            content = rest;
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