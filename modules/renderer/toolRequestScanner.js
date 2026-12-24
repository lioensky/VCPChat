import {
    TOOL_RESULT_START_MARKER,
    TOOL_RESULT_END_MARKER,
    collectToolDataRanges as collectToolResultRanges,
    collectCodeDomainsOutsideToolResults,
    findToolResultRangeAt,
    maskToolResults,
} from './toolResultRegions.js';
import { collectMarkdownCodeDomains, isEmoticonBacktick } from './markdownCodeDomainScanner.js';

const TOOL_REQUEST_START_MARKER = '<<<[TOOL_REQUEST]>>>';
const TOOL_REQUEST_END_MARKER = '<<<[END_TOOL_REQUEST]>>>';
const DESKTOP_PUSH_START_MARKER = '<<<[DESKTOP_PUSH]>>>';
const DESKTOP_PUSH_END_MARKER = '<<<[DESKTOP_PUSH_END]>>>';

// VCP 后端对协议标记采用语义理解，实际输出偶尔会丢失或多输出尖括号。
// 这里允许左右各 2–4 个尖括号；中间的协议名称仍保持严格，避免把普通文本误判为结束标记。
const TOOL_REQUEST_END_REGEX = /<{2,4}\[END_TOOL_REQUEST\]>{2,4}/gi;

const FIELD_START_REGEX = /(^|\n|,)([ \t]*)([^\s,:：「」{}]+)[ \t]*[:：][ \t]*(「始(?:escape)?」|\{始(?:escape)?\})/gi;

function isBacktickWrappedToolMarker(text, index, marker) {
    return text[index - 1] === '`' || text[index + marker.length] === '`';
}

function collectProtocolLiteralCodeRanges(text, toolResultRanges = collectToolResultRanges(text)) {
    if (typeof text !== 'string' || (!text.includes('`') && !text.includes('~'))) {
        return [];
    }

    // 未闭合 fenced code 在流式阶段同样拥有当前流尾；其中出现的协议标记
    // 只是代码字面量，不能建立工具调用或桌面推送隔离边界。
    //
    // 行内代码域额外限制为同一行。Markdown code span 虽可容纳换行，但聊天
    // 正文中的颜文字（如 `(・`ω´・)`）常含不成对反引号；若允许它与数百字后
    // 工具载荷中的反引号跨行配对，会把真实 TOOL_REQUEST 错误覆盖为代码示例。
    //
    // 工具结果数据域先被遮蔽：其中的反引号/围栏不得生成代码域，
    // 也不得与外部正文配对而吞掉工具结果之后的真实协议块。
    return collectCodeDomainsOutsideToolResults(text, toolResultRanges).filter(range => (
        range.kind === 'fence'
        || !text.slice(range.start, range.end).includes('\n')
    ));
}

function isIndexInCodeDomain(index, codeRanges) {
    return codeRanges.some(range => index >= range.start && index < range.end);
}

/**
 * 协议标记是否只是字面量：反引号包裹、位于代码域内，或位于工具结果数据域内。
 * 工具结果优先级最高，其内部任何 TOOL_REQUEST / DESKTOP_PUSH 都不具备协议含义。
 */
function isLiteralProtocolMarker(text, index, marker, codeRanges, toolResultRanges = null) {
    return isBacktickWrappedToolMarker(text, index, marker)
        || isIndexInCodeDomain(index, codeRanges)
        || !!findToolResultRangeAt(index, toolResultRanges);
}

function getFieldEndMarker(startMarker) {
    const usesBrace = startMarker[0] === '{';
    const isEscape = /escape/i.test(startMarker);
    return `${usesBrace ? '{' : '「'}末${isEscape ? 'ESCAPE' : ''}${usesBrace ? '}' : '」'}`;
}

function escapeRegexLiteral(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findFieldEnd(text, field) {
    const endRegex = new RegExp(escapeRegexLiteral(field.endMarker), 'ig');
    endRegex.lastIndex = field.markerEnd;
    const match = endRegex.exec(text);
    return match
        ? {
            start: match.index,
            end: match.index + match[0].length,
            marker: match[0]
        }
        : null;
}

function createFieldStartResult(match, matchIndex, declarationPrefixLength = 0) {
    const marker = match[4];
    const markerOffset = match[0].lastIndexOf(marker);
    const markerStart = matchIndex + markerOffset;

    return {
        fieldName: match[3],
        declarationStart: matchIndex + declarationPrefixLength + match[1].length,
        markerStart,
        markerEnd: markerStart + marker.length,
        startMarker: marker,
        endMarker: getFieldEndMarker(marker)
    };
}

function findNextFieldStart(text, fromIndex) {
    // 工具开始标记后字段可能直接紧接在同一位置，例如：
    // <<<[TOOL_REQUEST]>>>tool_name:「始」Demo「末」
    // 这种首字段没有行首/逗号前缀，但其匹配范围必须严格从当前游标开始，
    // 不放宽正文中任意位置的字段识别。
    const atCursorMatch = text.slice(fromIndex).match(
        /^[ \t]*([^\s,:：「」{}]+)[ \t]*[:：][ \t]*(「始(?:escape)?」|\{始(?:escape)?\})/i
    );
    if (atCursorMatch) {
        const marker = atCursorMatch[2];
        const markerStart = fromIndex + atCursorMatch[0].lastIndexOf(marker);
        return {
            fieldName: atCursorMatch[1],
            declarationStart: fromIndex,
            markerStart,
            markerEnd: markerStart + marker.length,
            startMarker: marker,
            endMarker: getFieldEndMarker(marker)
        };
    }

    FIELD_START_REGEX.lastIndex = fromIndex;
    const match = FIELD_START_REGEX.exec(text);
    FIELD_START_REGEX.lastIndex = 0;

    if (!match) return null;

    return createFieldStartResult(match, match.index, match[1].length);
}

/** Read a declared field, skipping preceding payloads. Set trim:false for lossless diary text. */
export function readToolRequestField(source, name, { trim = true } = {}) {
    if (typeof source !== 'string') return null;
    let cursor = 0;
    while (cursor < source.length) {
        const field = findNextFieldStart(source, cursor);
        if (!field) return null;
        const end = findFieldEnd(source, field);
        if (!end) return null;
        if (field.fieldName.toLowerCase() === name.toLowerCase()) {
            const value = source.slice(field.markerEnd, end.start);
            return trim ? value.trim() : value;
        }
        cursor = end.end;
    }
    return null;
}

function findUnwrappedRequestEnd(text, fromIndex) {
    TOOL_REQUEST_END_REGEX.lastIndex = Math.max(0, fromIndex);

    let match;
    while ((match = TOOL_REQUEST_END_REGEX.exec(text)) !== null) {
        const marker = match[0];
        if (!isBacktickWrappedToolMarker(text, match.index, marker)) {
            TOOL_REQUEST_END_REGEX.lastIndex = 0;
            return {
                start: match.index,
                end: match.index + marker.length,
                marker
            };
        }
    }

    TOOL_REQUEST_END_REGEX.lastIndex = 0;
    return null;
}

/**
 * 从 TOOL_REQUEST 开始标记之后扫描请求边界。
 *
 * 字段开始标记只有位于合法的“字段名:「始...」”声明中才具有协议含义。
 * 一旦进入字段，工具请求结束标记只被视为字段载荷；必须先遇到与字段
 * 类型和括号风格严格对应的结束标记。
 *
 * @param {string} text 完整或流式中的消息文本
 * @param {number} contentStart TOOL_REQUEST 开始标记之后的偏移
 * @returns {{
 *   status: 'complete'|'incomplete-field'|'incomplete-request',
 *   endIndex: number,
 *   requestMarkerStart: number,
 *   field?: object
 * }}
 */
function scanToolRequestEnd(text, contentStart) {
    if (typeof text !== 'string') {
        return {
            status: 'incomplete-request',
            endIndex: -1,
            requestMarkerStart: -1
        };
    }

    let cursor = Math.max(0, contentStart);

    while (cursor <= text.length) {
        const requestEnd = findUnwrappedRequestEnd(text, cursor);
        const field = findNextFieldStart(text, cursor);

        if (requestEnd && (!field || requestEnd.start < field.declarationStart)) {
            return {
                status: 'complete',
                endIndex: requestEnd.end,
                requestMarkerStart: requestEnd.start
            };
        }

        if (!field) {
            return {
                status: 'incomplete-request',
                endIndex: -1,
                requestMarkerStart: -1
            };
        }

        const fieldEnd = findFieldEnd(text, field);
        if (!fieldEnd) {
            // 流式输出或模型格式轻微损坏时，字段闭合符可能缺失，但请求围栏
            // 已经完整生成。此时请求结束标记优先作为整个请求的兜底边界，
            // 否则前端会把一个后端已经成功调用的请求永久当成未完成。
            const fallbackRequestEnd = findUnwrappedRequestEnd(text, field.markerEnd);
            if (fallbackRequestEnd) {
                return {
                    status: 'complete',
                    endIndex: fallbackRequestEnd.end,
                    requestMarkerStart: fallbackRequestEnd.start,
                    field: {
                        ...field,
                        contentStart: field.markerEnd,
                        contentEnd: fallbackRequestEnd.start,
                        endMarkerStart: -1,
                        endMarkerEnd: -1,
                        recoveredFromUnclosedField: true
                    }
                };
            }

            return {
                status: 'incomplete-field',
                endIndex: -1,
                requestMarkerStart: -1,
                field: {
                    ...field,
                    contentStart: field.markerEnd,
                    contentEnd: -1,
                    endMarkerStart: -1,
                    endMarkerEnd: -1
                }
            };
        }

        cursor = fieldEnd.end;
    }

    return {
        status: 'incomplete-request',
        endIndex: -1,
        requestMarkerStart: -1
    };
}

function findToolRequestEnd(text, contentStart) {
    return scanToolRequestEnd(text, contentStart).endIndex;
}

const covers = (domain, index) => index >= domain.start && index < domain.end;

/**
 * 一次从左到右分清正文里的回执、工具请求和代码。
 * 已闭合的请求与回执一样是硬边界：参数里没配对的围栏或反引号到请求结束为止，不能把后面的回执或请求变成“代码”；
 * 正文自己的围栏不受影响。
 * @returns {{ ranges, requests, codes, openRequest: number, recovered: number, proseCodesAt: (index: number) => ReadonlyArray }}
 *   openRequest / recovered 为 -1 表示没有；recovered 是首个缺字段结束符、靠请求结束符兜底闭合的请求；
 *   proseCodesAt 给出 index 所在的两个请求之间那段正文的代码域，未闭合的行内代码也算（流式封存用）。
 */
function collectToolProtocolDomains(text, ranges = collectToolResultRanges(text),
    scanRequest = contentStart => scanToolRequestEnd(text, contentStart)) {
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
        const scan = scanRequest(contentStart);
        if (scan.status !== 'complete') { openRequest = start; break; }
        const end = scan.endIndex;
        requests.push({ start, end, scan });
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
            requests.find(item => item.start >= index)?.start, { includeUnclosedInline: true }),
        // 还没配对、以后等长的串到达就会罩住某个标记的反引号串长度：最后一段里 marker 之前的，
        // 以及从 line（当前行首）起的每个请求之前那段里的——所在行没读完，请求仍可能变成字面量。
        openTicksBefore(marker, line) {
            const lengths = new Set();
            if (masked === null) return lengths;
            const collect = (begin, end) => {
                let paragraph = begin;
                for (const blank of masked.slice(begin).matchAll(/\n[ \t]*\r?\n/g)) paragraph = begin + blank.index + blank[0].length;
                let next = 0;
                for (const { 0: ticks, index } of masked.slice(paragraph, Math.max(paragraph, end)).matchAll(/`+/g)) {
                    const at = paragraph + index;
                    while (codes[next]?.end <= at) next++;
                    if (codes[next]?.start <= at || (ticks.length === 1 && isEmoticonBacktick(masked, at))) continue;
                    lengths.add(ticks.length);
                }
            };
            collect(from, marker);
            requests.forEach((item, index) => { if (item.start >= line) collect(requests[index - 1]?.end ?? 0, item.start); });
            return lengths;
        } };
}

function findUnclosedToolRequest(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_REQUEST_START_MARKER)) return null;
    const { openRequest } = collectToolProtocolDomains(text);
    return openRequest < 0 ? null : {
        type: 'tool-request',
        startIndex: openRequest,
        prefix: text.slice(0, openRequest),
        content: text.slice(openRequest)
    };
}

// 开始标记后面直接就是字段声明，才是真的在写请求；正文、引用、代码里只是提到标记的不算。
const REQUEST_FIELD_AFTER_START_REGEX = /\s*(?:tool_name[ \t]*[:：]|[^\s,:：「」{}<>]+[ \t]*[:：][ \t]*(?:「始|\{始))/iy;

/** 完整请求都已换成占位符后，剩下的没写完的请求从哪里开始（一次扫完，供封存使用）。 */
function findInterruptedRequestStarts(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_REQUEST_START_MARKER)) return [];
    const toolResultRanges = collectToolResultRanges(text);
    const codeRanges = collectProtocolLiteralCodeRanges(text, toolResultRanges);
    const starts = [];
    let codeIndex = 0;
    for (let index = text.indexOf(TOOL_REQUEST_START_MARKER); index !== -1;
        index = text.indexOf(TOOL_REQUEST_START_MARKER, index + TOOL_REQUEST_START_MARKER.length)) {
        while (codeRanges[codeIndex]?.end <= index) codeIndex++;
        REQUEST_FIELD_AFTER_START_REGEX.lastIndex = index + TOOL_REQUEST_START_MARKER.length;
        if (REQUEST_FIELD_AFTER_START_REGEX.test(text)
            && !isLiteralProtocolMarker(text, index, TOOL_REQUEST_START_MARKER,
                codeRanges.slice(codeIndex, codeIndex + 1), toolResultRanges)) starts.push(index);
    }
    return starts;
}

function findUnclosedToolResult(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_RESULT_START_MARKER)) {
        return null;
    }

    // 嵌套感知配对：内层成对的字面量标记被整体包含在外层工具结果中。
    const unclosed = collectToolResultRanges(text).find(range => !range.closed);
    if (!unclosed) return null;

    return {
        type: 'tool-result',
        startIndex: unclosed.start,
        prefix: text.slice(0, unclosed.start),
        content: text.slice(unclosed.start)
    };
}

function findUnclosedDesktopPush(text) {
    if (typeof text !== 'string' || !text.includes(DESKTOP_PUSH_START_MARKER)) {
        return null;
    }

    const toolResultRanges = collectToolResultRanges(text);
    let cursor = 0;
    while (cursor < text.length) {
        const startIndex = text.indexOf(DESKTOP_PUSH_START_MARKER, cursor);
        if (startIndex === -1) return null;

        // 工具结果内的推送标记是数据，直接跳过整个工具结果区间。
        const containingToolResult = findToolResultRangeAt(startIndex, toolResultRanges);
        if (containingToolResult) {
            cursor = containingToolResult.end;
            continue;
        }

        if (isBacktickWrappedToolMarker(text, startIndex, DESKTOP_PUSH_START_MARKER)) {
            cursor = startIndex + DESKTOP_PUSH_START_MARKER.length;
            continue;
        }

        const endIndex = text.indexOf(
            DESKTOP_PUSH_END_MARKER,
            startIndex + DESKTOP_PUSH_START_MARKER.length
        );
        if (endIndex === -1) {
            return {
                type: 'desktop-push',
                startIndex,
                prefix: text.slice(0, startIndex),
                content: text.slice(startIndex)
            };
        }

        cursor = endIndex + DESKTOP_PUSH_END_MARKER.length;
    }

    return null;
}

/**
 * 返回流式文本中最早出现的未闭合工具/推送协议块。
 * 工具请求、工具结果以及桌面推送载荷均属于不可信数据域；调用方必须在任何 HTML/CSS
 * 副作用处理之前，以 startIndex 为边界隔离到当前流尾。
 */
function findEarliestUnclosedToolBlock(text) {
    return [findUnclosedToolRequest(text), findUnclosedToolResult(text), findUnclosedDesktopPush(text)]
        .filter(Boolean)
        .sort((a, b) => a.startIndex - b.startIndex)[0] || null;
}

function replaceToolRequestBlocks(text, replacer, options = {}) {
    if (typeof text !== 'string' || !text.includes(TOOL_REQUEST_START_MARKER)) {
        return text;
    }

    const sourceIndex = options.sourceIndex;
    if (sourceIndex && sourceIndex.source !== text) {
        throw new TypeError('Tool request index belongs to a different source version');
    }
    const indexedTools = sourceIndex?.toolData();
    const toolResultRanges = options.toolResultRanges ?? indexedTools ?? collectToolResultRanges(text);
    // An explicit caller mask remains authoritative. Reuse code ranges only when
    // that mask is equivalent to the source index's data-domain mask.
    const sameMask = indexedTools && (toolResultRanges === indexedTools
        || (toolResultRanges.length === indexedTools.length && toolResultRanges.every((range, i) =>
            range.start === indexedTools[i].start && range.end === indexedTools[i].end)));
    const { requests } = sameMask ? sourceIndex.protocol() : collectToolProtocolDomains(text, toolResultRanges);
    let result = '';
    let cursor = 0;

    for (const { start: startIndex, scan } of requests) {
        const fullMatch = text.slice(startIndex, scan.endIndex);
        const content = text.slice(startIndex + TOOL_REQUEST_START_MARKER.length, scan.requestMarkerStart);
        result += text.slice(cursor, startIndex);

        const replacement = replacer(fullMatch, content, startIndex, scan.endIndex, scan);
        if (typeof replacement === 'string' && replacement !== fullMatch) {
            // 工具请求可能与普通正文直接相邻。统一在替换结果边界补换行，
            // 避免 HTML 气泡/占位符与相邻 Markdown 粘连，导致流式尾部或
            // Markdown 解析器无法把两侧内容识别为独立块。
            const beforeReplacement = result[result.length - 1] || '';
            const afterReplacement = text[scan.endIndex] || '';
            if (beforeReplacement && beforeReplacement !== '\n' && !replacement.startsWith('\n')) {
                result += '\n';
            }
            result += replacement;
            if (afterReplacement && afterReplacement !== '\n' && !replacement.endsWith('\n')) {
                result += '\n';
            }
        } else {
            result += replacement ?? fullMatch;
        }

        cursor = scan.endIndex;
    }

    return result + text.slice(cursor);
}

export {
    TOOL_REQUEST_START_MARKER,
    TOOL_REQUEST_END_MARKER,
    TOOL_RESULT_START_MARKER,
    TOOL_RESULT_END_MARKER,
    DESKTOP_PUSH_START_MARKER,
    DESKTOP_PUSH_END_MARKER,
    collectToolProtocolDomains,
    findToolRequestEnd,
    findUnclosedToolRequest,
    findInterruptedRequestStarts,
    findUnclosedToolResult,
    findUnclosedDesktopPush,
    findEarliestUnclosedToolBlock,
    isBacktickWrappedToolMarker,
    replaceToolRequestBlocks,
    scanToolRequestEnd
};