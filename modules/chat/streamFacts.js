import { createNativeToolCallStream } from './nativeToolCallStream.js';
import { advanceLeadingReceipt } from './hostedToolHistory.js';
import { normalizeStreamTerminal } from './streamSession.js';
import { buildTerminalPayload, updateDrafts } from './streamTerminalPayload.js';
import { createToolBoundaryTracker } from './toolBoundaryTracker.js';
import { createReplyTokenEstimate } from './replyTokenEstimate.js';

const freeze = Object.freeze;

/**
 * 一次流式回复的唯一事实：无损原文、不可变封存段、活动尾、FC 草稿、工具边界和终稿。
 * 影子状态，不执行工具、不写历史、不碰 DOM。
 *
 * 封存段 { type: 'text'|'receipt'|'tool_calls', start, end, content|tool_calls } 只追加；
 * 相邻 text 段在 assistantSegments 投影里合并，投影结果与 streamSession 相同。
 *
 * lazy 见 toolBoundaryTracker。已自行归并协议分片的使用方传入同一个 native，并把归并结果交给 push/finish，免得解析两次。
 */
export function createStreamFacts({ operationId = null, native = createNativeToolCallStream(), lazy } = {}) {
    const tracker = createToolBoundaryTracker({ lazy });
    const estimate = createReplyTokenEstimate();
    const drafts = new Map();
    const sealed = [];
    let revision = 0, length = 0, chunkCount = 0;
    let tail = '', tailStart = 0;
    let structured = false;
    // 最近一批结构化调用还没有等到回执；deciding 表示开头文本是否属于回执尚未确定，此时不能封存。
    let awaitingReceipt = false, deciding = false, progress;
    let lastReceiptEnd = 0;
    let terminal = null;
    let waiting = false;
    let materialized = null;

    function seal(type, size, extra) {
        const end = tailStart + size;
        sealed.push(freeze({ type, start: tailStart, end, ...(extra ?? { content: tail.slice(0, size) }) }));
        tail = tail.slice(size);
        tailStart = end;
    }

    function matchReceipt(text) {
        const step = advanceLeadingReceipt(progress, text, tail);
        progress = step.progress;
        if (step.sealed) {
            const { raw, receipt } = step.sealed;
            lastReceiptEnd = tailStart + raw.indexOf(receipt) + receipt.length;
            seal('receipt', raw.length);
            awaitingReceipt = deciding = false;
        } else if (progress?.dead) deciding = false;
    }

    function accept(value) {
        const calls = value?.vcpHostedToolCalls;
        if (calls) {
            if (tail) seal('text', tail.length);
            const tool_calls = freeze(calls.map(call => freeze({
                id: call.id, type: call.type,
                function: freeze({ name: call.function.name, arguments: call.function.arguments }),
            })));
            seal('tool_calls', 0, { tool_calls });
            estimate.commitCalls(tool_calls);
            drafts.clear();
            structured = awaitingReceipt = deciding = true;
            progress = undefined;
            return;
        }
        chunkCount++;
        length += value.length;
        tail += value;
        tracker.append(value);
        estimate.appendText(value);
        if (deciding) matchReceipt(value);
        if (!deciding && tracker.settled > tailStart) seal('text', tracker.settled - tailStart);
    }

    function materialize() {
        if (materialized?.revision === revision) return materialized;
        const segments = [];
        let run = '';
        const flush = () => { if (run) segments.push(freeze({ content: run })); run = ''; };
        let text = '';
        for (const segment of sealed) {
            if (segment.type === 'text') { run += segment.content; text += segment.content; continue; }
            flush();
            if (segment.type === 'tool_calls') { segments.push(freeze({ tool_calls: segment.tool_calls })); continue; }
            segments.push(freeze({ content: segment.content, receipt: true }));
            text += segment.content;
        }
        run += tail;
        flush();
        return materialized = { revision, text: text + tail, ...(structured ? { assistantSegments: freeze(segments) } : {}) };
    }

    const draftList = () => [...drafts.values()].sort((a, b) => a.index - b.index).map(draft => ({ ...draft }));

    const api = {
        /** 收一个协议分片（SSE 解码后的对象、字符串或 vcp_fc_preview）；返回事实是否前进。 */
        push(chunk, merged) {
            if (terminal) return false;
            if (!merged?.length && Object.hasOwn(chunk ?? {}, 'vcp_fc_preview')) {
                if (!updateDrafts(drafts, chunk.vcp_fc_preview)) return false;
                revision++;
                return true;
            }
            const values = merged ?? native.push(chunk);
            const wasWaiting = waiting;
            for (const value of values) accept(value);
            const pending = waiting = native.hasPending();
            if (!pending && !wasWaiting) {
                if (!values.length) return false;
                revision++;
                return true;
            }
            const choice = chunk?.choices?.find?.(item => (item?.index ?? 0) === 0);
            const parts = choice?.message?.tool_calls ?? choice?.delta?.tool_calls;
            if (pending) estimate.observeParts(parts, Boolean(choice?.message));
            else estimate.clearPending();
            if (!values.length && !parts?.length && wasWaiting === pending) return false;
            revision++;
            return true;
        },
        /** 终态只接受一次；未完成的结构化调用按现有规则校验后并入或丢弃。 */
        finish(input, merged) {
            if (terminal) return false;
            const accepted = normalizeStreamTerminal(input);
            for (const value of merged ?? native.flush()) accept(value);
            estimate.clearPending();
            tracker.finish();
            if (tail) seal('text', tail.length);
            deciding = false;
            terminal = accepted;
            revision++;
            return true;
        },
        get revision() { return revision; },
        get length() { return length; },
        get chunkCount() { return chunkCount; },
        get terminal() { return terminal; },
        get segmentCount() { return sealed.length; },
        get tail() { return tail; },
        get tailStart() { return tailStart; },
        get drafts() { return draftList(); },
        /** 文本协议里已封存的回执和请求。 */
        regions: tracker.regions,
        /** 可安全中断或压缩的位置，0 表示需要等待；与 mainChatStreamConsumer 的判断相同。 */
        get boundary() {
            if (awaitingReceipt || native.hasPending()) return 0;
            return tracker.boundary >= lastReceiptEnd ? tracker.boundary : 0;
        },
        /** 纯文本规则的边界，不看结构化调用；对应 findToolReturnBoundary(全文)。 */
        get textBoundary() { return tracker.boundary; },
        get tokens() { return { live: estimate.live, stored: estimate.stored }; },
        get scannedChars() { return tracker.scannedChars; },
        /** 按需拼接全文，同一 revision 只拼一次。逐片处理不得调用。 */
        get text() { return materialize().text; },
        get assistantSegments() { return materialize().assistantSegments; },
        /** 某个偏移之后的正文，只拼用得到的几段。 */
        textFrom(offset) {
            let text = tail, start = tailStart;
            for (let index = sealed.length - 1; index >= 0 && start > offset; index--) {
                text = (sealed[index].content ?? '') + text;
                start = sealed[index].start;
            }
            return text.slice(offset - start);
        },
        /** 订阅者从自己已有的封存段数继续取；封存段不会再变，只有活动尾和草稿需要整体替换。 */
        view(fromSegment = 0) {
            return freeze({
                revision, length, segments: sealed.slice(fromSegment), segmentCount: sealed.length,
                tail, tailStart, drafts: draftList(), boundary: api.boundary, terminal,
            });
        },
        /** 终稿投影，交给现有 buildTerminalPayload 生成。 */
        terminalPayload() {
            if (!terminal) throw new Error('stream facts are not terminal');
            return buildTerminalPayload(terminal, materialize(), drafts, operationId);
        },
    };
    return freeze(api);
}
