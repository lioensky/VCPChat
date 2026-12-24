import { collectToolDataRanges, maskToolResults } from './toolResultRegions.js';
import { collectMarkdownCodeDomains } from './markdownCodeDomainScanner.js';
import { isBacktickWrappedToolMarker, scanToolRequestEnd, TOOL_REQUEST_START_MARKER } from './toolRequestScanner.js';

const covers = (domain, index) => index >= domain.start && index < domain.end;

/**
 * 一次从左到右分清正文里的回执、工具请求和代码。
 * 已闭合的请求与回执一样是硬边界：参数里没配对的围栏或反引号到请求结束为止，不能把后面的回执或请求变成“代码”；
 * 正文自己的围栏不受影响。
 * @returns {{ ranges, requests, codes, openRequest: number, recovered: number, proseCodesAt: (index: number) => ReadonlyArray }}
 *   openRequest / recovered 为 -1 表示没有；recovered 是首个缺字段结束符、靠请求结束符兜底闭合的请求；
 *   proseCodesAt 给出 index 所在的两个请求之间那段正文的代码域，未闭合的行内代码也算（流式封存用）。
 */
export function collectToolProtocolDomains(text, ranges = collectToolDataRanges(text)) {
    const masked = /[`~]/.test(text) ? maskToolResults(text, ranges) : null;
    const scanCode = (from, to = text.length, options) => {
        if (masked === null || from >= to) return [];
        // 保留所在行的缩进长度，请求结束符后面同一行的反引号串不会被当成围栏。
        const line = from === 0 ? 0 : text.lastIndexOf('\n', from - 1) + 1;
        const source = ' '.repeat(from - line) + masked.slice(from, to);
        return collectMarkdownCodeDomains(source, options).map(domain => ({ ...domain, start: domain.start + line, end: domain.end + line }));
    };
    const requests = [];
    const codes = [];
    let openRequest = -1, recovered = -1;
    let from = 0;
    let pending = scanCode(0);
    let rangeIndex = 0, codeIndex = 0;
    for (let cursor = 0; cursor < text.length;) {
        const start = text.indexOf(TOOL_REQUEST_START_MARKER, cursor);
        if (start === -1) break;
        const contentStart = start + TOOL_REQUEST_START_MARKER.length;
        while (ranges[rangeIndex]?.end <= start) rangeIndex++;
        while (pending[codeIndex]?.end <= start) codeIndex++;
        const range = ranges[rangeIndex];
        const code = pending[codeIndex]?.start < contentStart ? pending[codeIndex] : null;
        // 请求是否只是代码里的字面量，读完它所在的那一行就定了：跨行的行内代码不算（聊天正文里不成对的反引号很常见），
        // 后面各行才出现的反引号也不能回头改变它。
        const newline = text.indexOf('\n', start);
        const lineEnd = newline === -1 ? text.length : newline;
        const isLiteral = domain => covers(domain, start)
            && (domain.kind === 'fence' || !text.slice(domain.start, domain.end).includes('\n'));
        const literal = code && (code.kind === 'inline' && code.end > lineEnd ? scanCode(from, lineEnd).some(isLiteral) : isLiteral(code));
        if (literal || isBacktickWrappedToolMarker(text, start, TOOL_REQUEST_START_MARKER) || (range && covers(range, start))) {
            cursor = contentStart;
            continue;
        }
        const scan = scanToolRequestEnd(text, contentStart);
        if (scan.status !== 'complete') { openRequest = start; break; }
        const end = scan.endIndex;
        requests.push({ start, end });
        if (recovered < 0 && scan.field?.recoveredFromUnclosedField) recovered = start;
        // 一般情况下没有代码域跨过请求两端，直接沿用已有结果。
        codes.push(...(code?.start < start ? scanCode(from, start) : pending.slice(0, codeIndex)));
        const crossing = pending.some(domain => domain.start < end && domain.end > end);
        pending = crossing ? scanCode(end) : pending.filter(domain => domain.start >= end);
        codeIndex = 0;
        from = cursor = end;
    }
    codes.push(...pending);
    return { ranges, requests, codes, openRequest, recovered,
        proseCodesAt: index => scanCode(requests.findLast(item => item.end <= index)?.end ?? 0,
            requests.find(item => item.start >= index)?.start, { includeUnclosedInline: true }) };
}

/**
 * 旧式回执按行配对，可能在内层同行字面量处提前闭合；打断前要求内外层标记数也对得上。
 */
export function isToolReceiptClosed(text, range) {
    if (!range?.closed) return false;
    if (range.batchId !== undefined) return true;
    let depth = 0;
    for (const [marker] of text.slice(range.start, range.end).matchAll(/\[\[VCP调用结果信息汇总:|VCP调用结果结束\]\]/g)) {
        depth += marker[0] === '[' ? 1 : -1;
    }
    return depth === 0;
}

/**
 * 返回最后一个安全回执的结束偏移；0 表示仍需等待。
 * 原子批次必须整体闭合，内部旧结果闭合不构成提前切断的许可。
 * 请求结束符和角色分隔符都不是工具已执行的证明。
 */
export function findToolReturnBoundary(text) {
    if (typeof text !== 'string') return 0;
    const ranges = collectToolDataRanges(text);
    if (!ranges.length) return 0;
    const { requests, codes, openRequest } = collectToolProtocolDomains(text, ranges);
    if (openRequest >= 0) return 0;
    const domains = [...codes, ...requests];
    const last = ranges.findLast(range => !domains.some(domain => covers(domain, range.start)));
    if (!isToolReceiptClosed(text, last)) return 0;
    if (requests.some(request => request.start >= last.end)) return 0;
    const tail = text.slice(last.end);
    // 起始标记也可能跨网络分片；不可在新调用的半截协议头上中止。
    for (const marker of ['<<<[TOOL_REQUEST]>>>', '<<<[VCP_TOOL_BATCH_START:', '[[VCP调用结果信息汇总:']) {
        for (let size = 1; size < marker.length; size += 1) {
            if (tail.endsWith(marker.slice(0, size))) return 0;
        }
    }
    return last.end;
}
