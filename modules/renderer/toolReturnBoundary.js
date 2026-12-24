import { collectToolDataRanges } from './toolResultRegions.js';
import { collectToolProtocolDomains } from './toolRequestScanner.js';

export { collectToolProtocolDomains };

const covers = (domain, index) => index >= domain.start && index < domain.end;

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
