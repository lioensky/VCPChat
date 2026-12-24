import { collectToolDataRanges, TOOL_RESULT_START_MARKER, TOOL_RESULT_END_MARKER } from '../renderer/toolResultRegions.js';
import { TOOL_BATCH_END_PREFIX, TOOL_BATCH_START_PREFIX } from '../renderer/toolBatchRegions.js';
import { collectToolProtocolDomains, isToolReceiptClosed } from '../renderer/toolReturnBoundary.js';
import { TOOL_REQUEST_START_MARKER } from '../renderer/toolRequestScanner.js';

const STARTS = [TOOL_REQUEST_START_MARKER, TOOL_BATCH_START_PREFIX, TOOL_RESULT_START_MARKER];
const REQUEST_END = /\[END_TOOL_REQUEST\]>>/i;
const FIELD_END = /[「{]末(?:escape)?[」}]/i;
const BLANK_LINE = /\n[ \t]*\r?\n/;
const BATCH_OPENING = /<<<\[VCP_TOOL_BATCH_START:[^\]\r\n]*\]?>{0,2}$/;
// 请求结束符紧跟着“名字:「始」”时会被并进更早开始的字段声明，读到别的字符才排除这种可能。
const REQUEST_END_UNSETTLED = /\[END_TOOL_REQUEST\][^\s,:：「」{}]*[ \t]*[:：]?[ \t]*[「{]?[始a-z]*$/i;
const OVERLAP = 64;
const lineStart = (text, index) => index <= 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
const hasStart = text => (text.includes('<<<[') || text.includes('[[')) && STARTS.some(marker => text.includes(marker));
// 起始标记都以这两个字符之一收尾，新到的片里没有就不会刚好收全。
const STARTS_LAST = /[>:]/;
// 没有这些字符的文本不可能含标记、围栏或行内代码。
const SYNTAX = /[`~<[]/;
const idleWake = (chunk, window) => chunk.includes('\n') || hasStart(window);
// 没有起始标记就不可能出现新的回执或请求，正文、代码怎样配对都等标记到了再看。
const untilStart = (chunk, window) => STARTS_LAST.test(chunk) && hasStart(window);

/** 本行末尾的标记是否还会被紧接着的字符改变含义。独占行首的请求结束符没有更早的字段名可并，读到下一个字符就定了。 */
function unsettledLine(line) {
    const rest = line.replace(/^<{2,4}\[END_TOOL_REQUEST\]>{2,4}/i, '');
    return (!rest && Boolean(line)) || REQUEST_END_UNSETTLED.test(rest) || BATCH_OPENING.test(line)
        || line.endsWith(TOOL_REQUEST_START_MARKER) || /VCP调用结果结束\]\][ \t]*$/.test(line);
}

/**
 * findToolReturnBoundary 的增量形式，任意切片下每一片都与它对全文的结果相同。
 * 语法仍由现有扫描器解释，这里只决定“何时、对哪一段”重扫：
 * - 封存点是一个行首，此前没有未闭合的回执、请求、围栏或行内代码，后续内容不能再改变它前面的解释；
 * - 尾部被某个未闭合结构占有时，只有能改变该结构的标记到达才重扫。
 * 字段缺少结束符而被兜底闭合的请求仍可能被后来的结束符改写，因此一直留在尾部。
 *
 * lazy：没有协议起始标记就不推进封存点，给只问安全点的使用方省掉逐行解释。只影响 settled，不影响 boundary。
 */
export function createToolBoundaryTracker({ lazy = false } = {}) {
    let base = 0;
    let tail = '';
    let length = 0;
    let overlap = '';
    const regions = [];
    // 封存部分留给尾部的全部信息：最后一个回执的安全终点（0 = 不可用），以及其后是否又有请求。
    let carry = { receipt: 0, requestAfter: false };
    let current = { receipt: 0, requestAfter: false, open: false };
    const firstWake = lazy ? untilStart : idleWake;
    let wake = firstWake;
    let scannedChars = 0;

    function scan(final = false) {
        scannedChars += tail.length;
        const text = tail;
        if (!SYNTAX.test(text)) {
            const cut = final ? text.length : lineStart(text, text.length);
            current = { ...carry, open: false };
            base += cut;
            tail = text.slice(cut);
            wake = firstWake;
            return;
        }
        const protocol = hasStart(text);
        const { ranges, requests, codes, openRequest: request, recovered, proseCodesAt } =
            collectToolProtocolDomains(text, protocol ? collectToolDataRanges(text) : []);
        const guarded = proseCodesAt(text.length);

        const receipts = ranges.filter(range => ![...codes, ...requests].some(domain =>
            range.start >= domain.start && range.start < domain.end));
        const summarize = (kept, asked) => {
            const last = kept.at(-1);
            if (!last) return { receipt: carry.receipt, requestAfter: carry.requestAfter || asked.length > 0 };
            return { receipt: isToolReceiptClosed(text, last) ? base + last.end : 0, requestAfter: asked.some(item => item.start >= last.end) };
        };
        const next = { ...summarize(receipts, requests), open: request >= 0 };

        const lastRange = ranges.at(-1);
        const range = lastRange && !lastRange.closed && lastRange.end === text.length ? lastRange : null;
        const code = guarded.length && !guarded.at(-1).closed ? guarded.at(-1) : null;
        let cut = text.length;
        if (!final) {
            const owners = [range?.start, code?.start, request < 0 ? undefined : request, recovered < 0 ? undefined : recovered]
                .filter(start => start !== undefined);
            cut = lineStart(text, Math.min(text.length, ...owners));
            for (let moved = true; moved;) {
                moved = false;
                // 请求前没配对的反引号决定了请求前那段的配对，不能从它中间切开。
                const prose = requests.some(item => item.start >= cut) ? proseCodesAt(cut).filter(item => !item.closed) : [];
                for (const domain of [...ranges, ...requests, ...codes, ...guarded, ...prose]) {
                    if (domain.start < cut && (domain.end > cut || prose.includes(domain))) { cut = lineStart(text, domain.start); moved = true; }
                }
            }
        }
        if (cut) {
            const inside = item => item.start < cut;
            const kept = receipts.filter(inside);
            const asked = requests.filter(inside);
            regions.push(...[
                ...kept.map(item => ({ type: 'receipt', start: base + item.start, end: base + item.end, closed: item.closed })),
                ...asked.map(item => ({ type: 'request', start: base + item.start, end: base + item.end, closed: true })),
            ].sort((a, b) => a.start - b.start).map(Object.freeze));
            carry = summarize(kept, asked);
            base += cut;
            tail = text.slice(cut);
        }
        current = next;
        wake = chooseWake({ range, code, codeAtEnd: guarded.at(-1)?.closed && guarded.at(-1).end === text.length && hasStart(text.slice(guarded.at(-1).start)), request: request - cut, recovered: recovered >= 0, cut, openRequest: request >= 0 });
        if (lazy && !range && request < 0 && recovered < 0 && !hasStart(tail)) wake = untilStart;
    }

    /** 每个分支的条件都宁多勿少：漏掉会出错，多出来只是多扫一次。 */
    function chooseWake({ range, code, codeAtEnd, request, recovered, cut, openRequest }) {
        const line = tail.slice(lineStart(tail, tail.length));
        const batchOpening = BATCH_OPENING.test(line);
        // 后到的反引号只能改写同一行里的标记，或已经排在某个未闭合反引号后面的标记。
        const ticky = hasStart(line) || (code?.kind === 'inline' && hasStart(tail.slice(code.start - cut)));
        // 罩住标记的代码域若恰好收在末尾，它的反引号串还可能变长，从而换一个配对对象。
        const hot = codeAtEnd || unsettledLine(line);
        const requestEvent = (chunk, window) => REQUEST_END.test(window) || chunk.includes('`')
            || (recovered && FIELD_END.test(window));
        if (range) {
            const outer = openRequest || recovered ? requestEvent : () => false;
            const endToken = range.batchId === undefined ? '' : `${TOOL_BATCH_END_PREFIX}${range.batchId}]>>>`;
            if (endToken) {
                // 长批次号的结束符可能跨很多片。
                const keep = Math.max(OVERLAP, endToken.length);
                return Object.assign((chunk, window) => window.includes(endToken) || outer(chunk, window), { keep });
            }
            return (chunk, window) => batchOpening || window.includes(TOOL_RESULT_END_MARKER)
                || window.includes(TOOL_BATCH_START_PREFIX) || outer(chunk, window);
        }
        if (openRequest) {
            const after = tail.slice(request + TOOL_REQUEST_START_MARKER.length);
            // 只有同一段落里更早的反引号，才可能让后到的反引号改写请求起点。
            let ticks = !after || (tail.slice(0, request).includes('`') && !BLANK_LINE.test(after));
            const first = !after;
            return (chunk, window) => {
                const due = first || REQUEST_END.test(window) || (ticks && chunk.includes('`'))
                    || (recovered && FIELD_END.test(window));
                if (ticks && BLANK_LINE.test(chunk)) ticks = false;
                return due;
            };
        }
        if (recovered) return (chunk, window) => hot || (ticky && chunk.includes('`')) || hasStart(window)
            || window.includes(TOOL_RESULT_END_MARKER) || REQUEST_END.test(window) || FIELD_END.test(window);
        if (code?.kind === 'fence') {
            if (!tail.includes('\n', code.start - cut)) return () => true;
            const closing = new RegExp(`^[ \\t]{0,3}\\${code.marker}{${code.length},}[ \\t]*\\r?$`);
            let partial = line;
            return (chunk, window) => {
                if (hot || window.includes(TOOL_BATCH_START_PREFIX) || window.includes(TOOL_RESULT_START_MARKER)) return true;
                if (!chunk.includes('\n')) { partial += chunk; return false; }
                const lines = (partial + chunk).split('\n');
                partial = lines.pop();
                return lines.some(value => closing.test(value));
            };
        }
        if (code) return (chunk, window) => hot || chunk.includes('`') || BLANK_LINE.test(window) || hasStart(window);
        return (chunk, window) => hot || chunk.includes('\n') || (ticky && chunk.includes('`')) || hasStart(window);
    }

    return Object.freeze({
        append(chunk) {
            if (!chunk) return;
            const window = overlap + chunk;
            tail += chunk;
            length += chunk.length;
            const due = wake(chunk, window);
            if (due) scan();
            // 只等起始标记时窗口里没有旧标记，多留几片再截，省掉逐片截取。
            overlap = !due && wake === untilStart && window.length <= 4 * OVERLAP ? window : window.slice(-(wake.keep ?? OVERLAP));
        },
        /** 流已结束，不会再有后续：把剩余尾部也解释完；没有起始标记的尾部不会产生区段。 */
        finish() { if (hasStart(tail)) scan(true); },
        get boundary() {
            const { receipt, requestAfter, open } = current;
            if (!receipt || requestAfter || open) return 0;
            // 起始标记可能只到了一半。
            if (!SYNTAX.test(overlap)) return receipt;
            for (const marker of STARTS) {
                for (let size = Math.min(marker.length - 1, length - receipt); size > 0; size--) {
                    if (overlap.endsWith(marker.slice(0, size))) return 0;
                }
            }
            return receipt;
        },
        get settled() { return base; },
        /** 已封存的回执与文本协议请求，绝对偏移，只追加。 */
        regions,
        get scannedChars() { return scannedChars; },
    });
}
