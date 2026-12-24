import { collectToolDataRanges, TOOL_RESULT_START_MARKER, TOOL_RESULT_END_MARKER } from '../renderer/toolResultRegions.js';
import { TOOL_BATCH_END_PREFIX, TOOL_BATCH_START_PREFIX } from '../renderer/toolBatchRegions.js';
import { collectToolProtocolDomains, isToolReceiptClosed } from '../renderer/toolReturnBoundary.js';
import { TOOL_REQUEST_START_MARKER } from '../renderer/toolRequestScanner.js';

const STARTS = [TOOL_REQUEST_START_MARKER, TOOL_BATCH_START_PREFIX, TOOL_RESULT_START_MARKER];
const REQUEST_END = /\[END_TOOL_REQUEST\]>>/i;
const REQUEST_END_LENGTH = '[END_TOOL_REQUEST]>>'.length;
const FIELD_END_LENGTH = '「末escape」'.length;
const FIELD_END = /[「{]末(?:escape)?[」}]/i;
const BLANK_LINE = /\n[ \t]*\r?\n/;
const BATCH_OPENING = /<<<\[VCP_TOOL_BATCH_START:[^\]\r\n]*\]?>{0,2}$/;
// 请求结束符紧跟着“名字:「始」”时会被并进更早开始的字段声明，读到别的字符才排除这种可能。
const REQUEST_END_UNSETTLED = /\[END_TOOL_REQUEST\][^\s,:：「」{}]*[ \t]*[:：]?[ \t]*[「{]?[始a-z]*$/i;
const OVERLAP = 64;
// 只推进封存点的重扫，在剩余尾部超过这个长度后按倍增间隔进行。
const SETTLE_SMALL = 256;
// 扫描总量的保险：正常写法远低于此。超过就报错，由使用方退回全文扫描。
const SCAN_BUDGET = { perChar: 40, base: 200_000 };
const lineStart = (text, index) => index <= 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
const hasStart = text => (text.includes('<<<[') || text.includes('[[')) && STARTS.some(marker => text.includes(marker));
// 起始标记都以这两个字符之一收尾，新到的片里没有就不会刚好收全。
const STARTS_LAST = /[>:]/;
// 没有这些字符的文本不可能含标记、围栏或行内代码。
const SYNTAX = /[`~<[]/;
/** 刚好随 chunk 收全的标记；只在窗口里、上次已经看过的不算。 */
const arrived = (marker, chunk, window) => window.includes(marker, Math.max(0, window.length - chunk.length - marker.length + 1));
const startArrived = (chunk, window) => STARTS_LAST.test(chunk) && STARTS.some(marker => arrived(marker, chunk, window));
const requestEndArrived = (chunk, window) => chunk.includes('>')
    && REQUEST_END.test(window.slice(Math.max(0, window.length - chunk.length - REQUEST_END_LENGTH + 1)));
const fieldEndArrived = (chunk, window) => FIELD_END.test(window.slice(Math.max(0, window.length - chunk.length - FIELD_END_LENGTH + 1)));
const idleWake = (chunk, window) => chunk.includes('\n') || startArrived(chunk, window);
// 没有起始标记就不可能出现新的回执或请求，正文、代码怎样配对都等标记到了再看。
const untilStart = startArrived;
const covered = (domains, index) => domains.some(domain => index >= domain.start && index < domain.end);

/** 本行末尾的标记是否还会被紧接着的字符改变含义。独占行首的请求结束符没有更早的字段名可并，读到下一个字符就定了。 */
function unsettledLine(line) {
    const rest = line.replace(/^<{2,4}\[END_TOOL_REQUEST\]>{2,4}/i, '');
    return (!rest && Boolean(line))
        || line.endsWith(TOOL_REQUEST_START_MARKER) || /VCP调用结果结束\]\][ \t]*$/.test(line);
}

/**
 * findToolReturnBoundary 的增量形式，任意切片下每一片都与它对全文的结果相同。
 * 语法仍由现有扫描器解释，这里只决定“何时、对哪一段”重扫：
 * - 封存点是一个行首，此前没有未闭合的回执、请求、围栏或行内代码，后续内容不能再改变它前面的解释；
 * - 尾部被某个未闭合结构占有时，只有能改变该结构的标记到达才重扫。
 * 字段缺少结束符而被兜底闭合的请求仍可能被后来的结束符改写，因此一直留在尾部。
 * 后到的反引号只有与标记前某个没配对的串等长时才重扫（每种长度在一段里至多配成一次），不逐个反引号重扫。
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
    let run = 0; // 正文末尾的反引号串长度，可能还会变长
    let settleAt = 0;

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
        const { ranges, requests, codes, openRequest: request, recovered, proseCodesAt, openTicksBefore } =
            collectToolProtocolDomains(text, protocol ? collectToolDataRanges(text) : []);
        const guarded = proseCodesAt(text.length);

        const owned = [...codes, ...requests];
        const receipts = ranges.filter(item => !covered(owned, item.start));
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
            // 请求前没配对的反引号决定了请求前那段的配对，不能从它中间切开，也不能紧贴请求切开。
            const prose = requests.flatMap(item => proseCodesAt(item.start).filter(domain => !domain.closed)
                .map(domain => ({ start: domain.start, end: item.start + 1 })));
            // 封存点只会前移，按起点从后往前看一遍就够。
            for (const domain of [...ranges, ...requests, ...codes, ...guarded, ...prose].sort((a, b) => b.start - a.start)) {
                if (domain.start < cut && domain.end > cut) cut = lineStart(text, domain.start);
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
        const lineAt = lineStart(text, text.length);
        const mention = text.lastIndexOf(TOOL_REQUEST_START_MARKER);
        // 请求是不是字面量，读完所在行就定了；回执则到段落结束前都可能被罩住。
        const ticks = tickWatch(openTicksBefore(Math.max(ranges.at(-1)?.start ?? -1, mention >= lineAt ? mention : -1), lineAt),
            // 行首的反引号围栏，同一行后面再出现反引号就不是围栏了。
            /^[ \t]{0,3}`{3,}[^`]*$/.test(text.slice(lineAt)));
        const required = chooseWake({ range, ticks, codeAtEnd: [codes.at(-1), guarded.at(-1)].some(item => item?.closed && item.end === text.length && hasStart(text.slice(item.start))),
            openRequest: request >= 0 ? text.slice(request + TOOL_REQUEST_START_MARKER.length) : null, recovered: recovered >= 0 });
        settleAt = tail.length > SETTLE_SMALL ? 2 * tail.length : 0;
        if (range || request >= 0 || recovered >= 0) wake = required;
        else if (lazy) wake = hasStart(tail) ? required : untilStart;
        else {
            const settles = chooseSettle(code, cut);
            wake = (chunk, window) => {
                const due = settles(chunk, window); // 有的条件要逐片累积，不能先看长度
                return required(chunk, window) || (due && tail.length >= settleAt);
            };
        }
    }

    /** 新到的反引号串与某个没配对的串等长，或上次据以配对的末尾串又变长了。 */
    function tickWatch(lengths, always) {
        const matched = lengths.has(run);
        return chunk => {
            if (!chunk.includes('`')) return false;
            if (always || (matched && chunk[0] === '`')) return true;
            if (!lengths.size) return false;
            for (const { 0: ticks, index } of chunk.matchAll(/`+/g)) {
                if (lengths.has(ticks.length + (index ? 0 : run))) return true;
            }
            return false;
        };
    }

    /** 可能改变安全点的事件。每个分支的条件都宁多勿少：漏掉会出错，多出来只是多扫一次。 */
    function chooseWake({ range, ticks, codeAtEnd, openRequest, recovered }) {
        const line = tail.slice(lineStart(tail, tail.length));
        // 批次开头收全之前只是普通字符，批次号可以很长。
        const opening = BATCH_OPENING.test(line);
        const batchOpened = chunk => opening && chunk.includes('>');
        // 罩住标记的代码域若恰好收在末尾，它的反引号串还可能变长，从而换一个配对对象。
        const hot = codeAtEnd || unsettledLine(line);
        // 同一行里请求结束符后面的文字，读到字段开始标记的收尾才会并进字段名。
        let joining = REQUEST_END_UNSETTLED.test(line);
        const joined = chunk => {
            const due = joining && /[」}]/.test(chunk);
            if (chunk.includes('\n')) joining = false;
            return due;
        };
        const requestEvent = (chunk, window) => requestEndArrived(chunk, window) || ticks(chunk)
            || (recovered && fieldEndArrived(chunk, window));
        if (range) {
            const outer = openRequest !== null || recovered ? requestEvent : () => false;
            const endToken = range.batchId === undefined ? '' : `${TOOL_BATCH_END_PREFIX}${range.batchId}]>>>`;
            if (endToken) {
                // 长批次号的结束符可能跨很多片。
                const keep = Math.max(OVERLAP, endToken.length);
                return Object.assign((chunk, window) => window.includes(endToken) || outer(chunk, window), { keep });
            }
            return (chunk, window) => batchOpened(chunk) || arrived(TOOL_RESULT_END_MARKER, chunk, window)
                || arrived(TOOL_BATCH_START_PREFIX, chunk, window) || outer(chunk, window);
        }
        if (openRequest !== null) {
            const first = !openRequest || codeAtEnd;
            return (chunk, window) => first || requestEvent(chunk, window);
        }
        return (chunk, window) => hot || joined(chunk) || batchOpened(chunk) || ticks(chunk) || startArrived(chunk, window) || arrived(TOOL_RESULT_END_MARKER, chunk, window)
            || (recovered && (requestEndArrived(chunk, window) || fieldEndArrived(chunk, window)));
    }

    /** 只推进封存点的事件。 */
    function chooseSettle(code, cut) {
        if (code?.kind === 'fence') {
            if (!tail.includes('\n', code.start - cut)) return () => true;
            const closing = new RegExp(`^[ \\t]{0,3}\\${code.marker}{${code.length},}[ \\t]*\\r?$`);
            let partial = tail.slice(lineStart(tail, tail.length));
            return chunk => {
                if (!chunk.includes('\n')) { partial += chunk; return false; }
                const lines = (partial + chunk).split('\n');
                partial = lines.pop();
                return lines.some(value => closing.test(value));
            };
        }
        if (code) return (chunk, window) => chunk.includes('`') || BLANK_LINE.test(window);
        return chunk => chunk.includes('\n');
    }

    return Object.freeze({
        append(chunk) {
            if (!chunk) return;
            const window = overlap + chunk;
            tail += chunk;
            length += chunk.length;
            const due = wake(chunk, window);
            if (chunk.at(-1) !== '`') run = 0;
            else {
                const ticks = /`+$/.exec(chunk)[0].length;
                run = ticks === chunk.length ? run + ticks : ticks;
            }
            if (due) {
                scan();
                if (scannedChars > SCAN_BUDGET.perChar * length + SCAN_BUDGET.base) {
                    throw Object.assign(new Error('scan budget exceeded'), { name: 'StreamScanBudget' });
                }
            }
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
