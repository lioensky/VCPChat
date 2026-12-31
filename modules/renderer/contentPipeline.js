// modules/renderer/contentPipeline.js

/**
 * 统一内容预处理流水线
 *
 * 设计目标：
 * 1. 显式化顺序协议，避免预处理逻辑分散后顺序漂移
 * 2. 区分 full-render 与 stream-fast 两种模式
 * 3. 让“保护 -> 结构修正 -> 恢复”成为固定流程
 *
 * 注意：
 * - 本模块当前以“集中调度”为主，不强行重写既有处理器实现
 * - 业务细节（特殊块转换、HTML fenced 等）通过依赖注入提供
 */

import { createVcpParseContext } from './vcpParseContext.js';
import { normalizeDivIslandTagLiterals } from './streamStableBoundary.js';
import { PIPELINE_MODES } from '../chat/contentModes.js';
import { stripEmotionTags } from '../emotion/emotionTags.js';
import { findInterruptedRequestStarts } from './toolRequestScanner.js';
import { HTML_TAG_OR_COMMENT_RE, findMarkdownTableRows, isEscaped, replaceLatexMathDomains } from './inlineDollarMath.js';
import { replaceMarkdownCodeDomains } from './markdownCodeDomainScanner.js';
import {
    collectClosedToolResultRanges,
    maskToolResults,
    transformOutsideToolResults,
} from './toolResultRegions.js';

/** 断流提示由宿主加在整条回复的末尾；返回它的起点（含前面的换行），没有则为 -1。 */
export function findInterruptNotice(text) {
    const start = text.lastIndexOf('> [!WARNING]');
    const notice = /> \[!WARNING\]\r?\n> \*\*流式响应中断[^\n]*(?:\n>[^\n]*)*(?:\n\s*)?$/y;
    notice.lastIndex = Math.max(0, start);
    if (start < 1 || text[start - 1] !== '\n' || !notice.test(text)) return -1;
    return start - (text[start - 2] === '\r' ? 2 : 1);
}

// OpenHerPersona 回填注释（persona_delta / persona_expression）需要从渲染中剥离。
// 不能简单"从开标记删到文末"——VCP 工具循环会把工具调用等后续内容追加在同一条
// 消息里，贪婪剥离会把回填之后的工具调用块一并吞掉。这里用与插件服务端同款的
// 字符串感知括号配平扫描，精确删除每个回填块（即使 reason 里出现 "-->" 也不会
// 提前截断泄漏），并保留其后的全部内容；流式半截回填则剥到文末。
const PERSONA_BACKFILL_OPEN_REGEX = /<!--\s*persona_(?:delta|expression)\s*:/g;

function findPersonaJsonEnd(text, startIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIndex; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return i + 1;
        }
    }
    return -1;
}

function stripPersonaBackfillTail(text, ranges) {
    if (!text || text.indexOf('persona_') === -1) return text;
    // 工具结果是权威数据域：其中出现的 persona 注释只是数据，不能被剥离；
    // 工具结果之前的半截回填也只能剥到工具结果边界，不得吞掉整个工具结果。
    return transformOutsideToolResults(text, stripPersonaBackfillSegment, ranges);
}

// 情绪标签 <!--emo:happy 0.8--> 只给立绘等助手形象看，显示时剥掉；工具结果里的同样是数据，不动。
// 流式时连尾巴上没写完的半个标签一起藏起来，免得闪出 "<!--emo"。
function stripEmotionTagsOutsideToolResults(text, streaming, ranges) {
    if (!text || text.indexOf('<!') === -1) return text;
    return transformOutsideToolResults(text, segment => stripEmotionTags(segment, { streaming }), ranges);
}

function stripPersonaBackfillSegment(text) {
    if (!text || text.indexOf('persona_') === -1) return text;
    let result = '';
    let cursor = 0;
    let strippedAny = false;
    PERSONA_BACKFILL_OPEN_REGEX.lastIndex = 0;
    let match;
    while ((match = PERSONA_BACKFILL_OPEN_REGEX.exec(text)) !== null) {
        if (match.index < cursor) continue;
        result += text.slice(cursor, match.index);
        const jsonStart = text.indexOf('{', match.index + match[0].length);
        if (jsonStart === -1) { cursor = text.length; strippedAny = true; break; }
        const jsonEnd = findPersonaJsonEnd(text, jsonStart);
        if (jsonEnd === -1) { cursor = text.length; strippedAny = true; break; }
        let end = jsonEnd;
        const closer = text.indexOf('-->', jsonEnd);
        if (closer !== -1 && text.slice(jsonEnd, closer).trim() === '') {
            end = closer + 3;
        }
        cursor = end;
        strippedAny = true;
        PERSONA_BACKFILL_OPEN_REGEX.lastIndex = end;
    }

    if (!strippedAny) {
        return text;
    }

    result += text.slice(cursor);
    return result;
}

// 行首开始、已经闭合、内部有空行的整段 <svg>（嵌套 <svg> 按层数配对）。没写完的（流式中）、
// 句中提到的、不含空行的（marked 本来就整段保留）和位于 <script> 里的都不处理。
const RAW_SVG_START = /(^|\n)[ \t]*<svg\b/gi;
const SVG_TAG = /<(\/?)svg\b[^>]*?(\/?)>/gi;
const RAW_SCRIPT = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;

function sealRawSvgBlocks(text, seal) {
    if (typeof text !== 'string' || !/<svg\b/i.test(text)) return text;
    const scripts = [...text.matchAll(RAW_SCRIPT)].map(match => [match.index, match.index + match[0].length]);
    const starts = new RegExp(RAW_SVG_START.source, 'gi');
    let result = '';
    let cursor = 0;
    for (let match = starts.exec(text); match; match = starts.exec(text)) {
        const start = match.index + match[0].indexOf('<');
        const tags = new RegExp(SVG_TAG.source, 'gi');
        tags.lastIndex = start;
        let depth = 0;
        let end = -1;
        for (let tag = tags.exec(text); tag; tag = tags.exec(text)) {
            if (tag[2]) {
                if (depth === 0) { end = tags.lastIndex; break; }
                continue;
            }
            depth += tag[1] ? -1 : 1;
            if (depth === 0) { end = tags.lastIndex; break; }
        }
        if (end < 0) break;
        starts.lastIndex = end;
        const source = text.slice(start, end);
        if (!/\n[ \t]*\n/.test(source) || scripts.some(([from, to]) => start >= from && start < to)) continue;
        result += text.slice(cursor, start) + seal(source);
        cursor = end;
    }
    return cursor ? result + text.slice(cursor) : text;
}

const BOLD_PUNCT_OR_SYM_RE = /^(?!\*)[\p{P}\p{S}]/u;
const BOLD_OPEN_PRECEDING_OK_RE = /^(?![*_])[\s\p{P}\p{S}]/u;
const BOLD_CLOSE_FOLLOWING_OK_RE = /^[\s\p{P}\p{S}]/u;
const BLOCK_HTML_TAG_NAME_RE = /^<\/?(?:div|p|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|ul|ol|li|dl|dt|dd|blockquote|pre|hr|h[1-6]|section|article|aside|header|footer|nav|details|summary|figure|figcaption|main|form|fieldset)\b/i;

const readNextCodePoint = (s, i) => (i < s.length ? String.fromCodePoint(s.codePointAt(i)) : '');
function readPrevCodePoint(s, i) {
    if (i <= 0) return '';
    const low = s.charCodeAt(i - 1);
    if (i >= 2 && low >= 0xDC00 && low <= 0xDFFF) {
        const high = s.charCodeAt(i - 2);
        if (high >= 0xD800 && high <= 0xDBFF) return s.slice(i - 2, i);
    }
    return s[i - 1];
}
function countQuoteDepth(line) {
    const m = /^(?:[ \t]{0,3}>[ \t]?)+/.exec(line);
    if (!m) return 0;
    let n = 0;
    for (let i = 0; i < m[0].length; i++) if (m[0][i] === '>') n++;
    return n;
}

// 仅在 CommonMark/marked 星号粗体侧翼规则真正失灵处（内侧紧贴 [\p{P}\p{S}] 标点/符号、外侧紧贴非空白非标点文字）
// 补入不可见 HTML 注释 `<!-- -->`；先隔离代码、LaTeX 公式、HTML 标签/注释与 URL，并严格在单个 CommonMark 内联作用域内配对。
function normalizeInlineBoldScope(segment) {
    if (!segment.includes('**')) return segment;
    const runs = [];
    for (let i = 0; i < segment.length;) {
        if (segment[i] !== '*' || isEscaped(segment, i)) { i++; continue; }
        let end = i + 1;
        while (end < segment.length && segment[end] === '*') end++;
        const len = end - i;
        if (len === 2 || len === 3) {
            const prevCp = readPrevCodePoint(segment, i);
            const nextCp = readNextCodePoint(segment, end);
            const canOpen = Boolean(nextCp) && !/\s/.test(nextCp);
            const canClose = Boolean(prevCp) && !/\s/.test(prevCp);
            if (canOpen || canClose) {
                runs.push({ start: i, end, len, nextCp, prevUnit: i > 0 ? segment[i - 1] : '', canOpen, canClose });
            }
        }
        i = end;
    }
    if (runs.length < 2) return segment;

    const stack = [];
    const pairs = [];
    for (const run of runs) {
        const top = stack[stack.length - 1];
        if (top && top.len === run.len && run.canClose) {
            stack.pop();
            pairs.push([top, run]);
        } else if (run.canOpen) {
            stack.push(run);
        }
    }
    if (stack.length > 0 || pairs.length === 0) return segment;

    const marks = new Set();
    for (const [open, close] of pairs) {
        if (BOLD_PUNCT_OR_SYM_RE.test(readNextCodePoint(segment, open.end))
            && open.prevUnit && !BOLD_OPEN_PRECEDING_OK_RE.test(open.prevUnit)) {
            marks.add(open.start);
        }
        if (BOLD_PUNCT_OR_SYM_RE.test(readPrevCodePoint(segment, close.start))
            && close.nextCp && !BOLD_CLOSE_FOLLOWING_OK_RE.test(close.nextCp)) {
            marks.add(close.end);
        }
    }
    if (marks.size === 0) return segment;

    const separator = '<!-- -->';
    let out = '';
    let cursor = 0;
    for (const pos of [...marks].sort((a, b) => a - b)) {
        out += segment.slice(cursor, pos);
        if (!out.endsWith(separator) && !segment.startsWith(separator, pos)) out += separator;
        cursor = pos;
    }
    return out + segment.slice(cursor);
}

function normalizeBlockChunkBold(chunk) {
    if (!chunk.includes('**')) return chunk;
    return chunk.split(/(%%VCP_BOLD_BLK_\d+%%)/).map((part, idx) =>
        (idx % 2 === 1 ? part : normalizeInlineBoldScope(part))).join('');
}

function normalizeTableRowBold(line) {
    if (!line.includes('**')) return line;
    let out = '';
    let cellStart = 0;
    for (let i = 0; i < line.length; i++) {
        if (line[i] === '|' && !isEscaped(line, i)) {
            out += normalizeBlockChunkBold(line.slice(cellStart, i)) + '|';
            cellStart = i + 1;
        }
    }
    return out + normalizeBlockChunkBold(line.slice(cellStart));
}

function normalizeAdjacentBoldBoundaries(text, ctx = null) {
    if (typeof text !== 'string' || !text.includes('**')) return text;

    const reserved = new Set(text.match(/%%VCP_BOLD_(?:BLK|ATM)_\d+%%/g) || []);
    const shieldMap = new Map();
    let seq = 0;
    const register = (kind, raw) => {
        let token;
        do { token = `%%VCP_BOLD_${kind}_${seq++}%%`; } while (reserved.has(token));
        shieldMap.set(token, raw);
        return token;
    };
    const registerBlock = raw => register('BLK', raw);
    const registerAtom = raw => register('ATM', raw);

    let work = text;
    const codeMap = ctx?.state?.codeBlockMap;
    work = work.replace(/<!--VCP_[A-Z_]+_\d+-->|__VCP_CODE_BLOCK_PLACEHOLDER_\d+__/g, token => {
        if (token.startsWith('<!--')) return registerBlock(token);
        const rawCode = codeMap?.get(token);
        return typeof rawCode === 'string' && /^[ \t]{0,3}(?:`{3,}|~{3,})/.test(rawCode)
            ? registerBlock(token) : registerAtom(token);
    });
    if (work.includes('`') || work.includes('~~~')) {
        work = replaceMarkdownCodeDomains(work, (domain, meta) =>
            (meta.kind === 'fence' ? registerBlock(domain) : registerAtom(domain)));
    }
    if (work.includes('<')) {
        work = work.replace(/<(script|style|svg|pre|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, registerBlock);
    }
    if (work.includes('$') || work.includes('\\(') || work.includes('\\[')) {
        work = replaceLatexMathDomains(work, (raw, meta) =>
            (meta.kind === 'display' ? registerBlock(raw) : registerAtom(raw)), { codeProtected: true });
        if (work.includes('\\[')) {
            work = work.replace(/\\\[[\s\S]*?\\\](?!\s*[([])/g, match =>
                (match.includes('**') && /[\\^_{}=]/.test(match) ? registerBlock(match) : match));
        }
    }
    if (work.includes('<')) {
        work = work.replace(HTML_TAG_OR_COMMENT_RE, match =>
            (match.startsWith('<!--') || !BLOCK_HTML_TAG_NAME_RE.test(match) ? registerAtom(match) : registerBlock(match)));
    }
    if (work.includes('**') && (work.includes('](') || /https?:\/\//i.test(work))) {
        work = work.replace(/\](\(\s*(?:<[^>\r\n]*>|[^\s()]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\))/g,
            (full, dest) => (dest.includes('**') ? `]${registerAtom(dest)}` : full));
        work = work.replace(/https?:\/\/[^\s<>"')]+/gi,
            url => (url.includes('**') ? registerAtom(url) : url));
    }

    if (!work.includes('**')) return text;

    const tableRows = findMarkdownTableRows(work);
    const parts = work.split(/(\r?\n)/);
    let output = '';
    let paraBuffer = '';
    let paraQuoteDepth = 0;
    let offset = 0;
    const flushPara = () => {
        if (!paraBuffer) return;
        output += normalizeBlockChunkBold(paraBuffer);
        paraBuffer = '';
    };

    for (let idx = 0; idx < parts.length; idx += 2) {
        const line = parts[idx];
        const eol = parts[idx + 1] || '';
        const lineStart = offset;
        offset += line.length + eol.length;

        if (/^[ \t]*$/.test(line) || /^(?:[ \t]{0,3}>[ \t]?)*[ \t]{0,3}(?:(?:[-*_][ \t]*){3,}|=+|-+)[ \t]*$/.test(line)) {
            flushPara();
            paraQuoteDepth = 0;
            output += line + eol;
            continue;
        }
        if (tableRows?.has(lineStart)) {
            flushPara();
            paraQuoteDepth = 0;
            output += normalizeTableRowBold(line) + eol;
            continue;
        }
        const headingMatch = /^((?:[ \t]{0,3}>[ \t]?)*[ \t]{0,3}#{1,6}(?:[ \t]+|$))([\s\S]*)$/.exec(line);
        if (headingMatch) {
            flushPara();
            paraQuoteDepth = 0;
            output += headingMatch[1] + normalizeBlockChunkBold(headingMatch[2]) + eol;
            continue;
        }
        const listMatch = /^((?:[ \t]{0,3}>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)([\s\S]*)$/.exec(line);
        if (listMatch) {
            flushPara();
            paraQuoteDepth = countQuoteDepth(listMatch[1]);
            output += listMatch[1];
            paraBuffer = listMatch[2] + eol;
            continue;
        }
        const quoteDepth = countQuoteDepth(line);
        if (quoteDepth !== paraQuoteDepth) {
            flushPara();
            paraQuoteDepth = quoteDepth;
        }
        paraBuffer += line + eol;
    }
    flushPara();

    if (shieldMap.size === 0) return output;
    const shieldTokenRe = /%%VCP_BOLD_(?:BLK|ATM)_\d+%%/g;
    const restoreShields = value => value.replace(shieldTokenRe, token => {
        if (!shieldMap.has(token)) return token;
        const raw = shieldMap.get(token);
        return raw.includes('%%VCP_BOLD_') ? restoreShields(raw) : raw;
    });
    return restoreShields(output);
}

function createContentPipeline(deps = {}) {
    const {
        escapeHtml = (text) => text,
        processStartEndMarkers = (text) => text,
        fixEmoticonUrlsInMarkdown = (text) => text,
        deIndentMisinterpretedCodeBlocks = (text) => text,
        deIndentHtml = (text) => text,
        normalizeRenderLines = null,
        deIndentToolRequestBlocks = (text) => text,
        applyContentProcessors = (text) => text,
        transformSpecialBlocks = (text) => text,
        ensureHtmlFenced = (text) => text,
        transformMermaidPlaceholders = (text) => text,
        transformSvgBlocks = (text) => text,
        transformFlowlockBlocks = (text) => text,
        getToolResultRegex = null,
        getToolRequestRegex = null,
        replaceToolRequestBlocks = null,
        deferToolRequest = null,
        getCodeFenceRegex = null,
        getDesktopPushRegex = null,
        getDesktopPushPartialRegex = null,
    } = deps;

    function createContext(inputText, options = {}) {
        const mode = options.mode || PIPELINE_MODES.FULL_RENDER;
        const parse = createVcpParseContext(typeof inputText === 'string' ? inputText : '', {
            mode: mode === PIPELINE_MODES.STREAM_FAST ? 'stream' : 'final',
        });
        return {
            parse,
            mode,
            text: typeof inputText === 'string' ? inputText : '',
            options,
            meta: {
                stepsApplied: []
            },
            state: {
                thoughtChainMap: null,
                toolResultMap: null,
                toolRequestMap: null,
                codeBlockMap: null,
                placeholders: parse.placeholders
            }
        };
    }

    function step(ctx, name, handler) {
        ctx.text = handler(ctx.text, ctx) ?? ctx.text;
        ctx.meta.stepsApplied.push(name);
        return ctx;
    }

    function toolRanges(text, ctx) {
        return ctx.parse.index(text).toolResults();
    }

    function normalizeProseUrls(text, ctx) {
        if (!/!\[|<img\b/i.test(text)) return text;
        return ctx.parse.index(text).regions().map(region => {
            const raw = text.slice(region.start, region.end);
            return region.kind === 'markdown'
                || (region.kind === 'html-tag' && /^<img\b/i.test(raw))
                ? fixEmoticonUrlsInMarkdown(raw) : raw;
        }).join('');
    }

    function protectThoughtChains(text, ctx) {
        if (
            typeof text !== 'string' ||
            (!text.includes('[--- VCP元思考链') && !/<(?:think(?:ing)?|thought(?:s)?)>/i.test(text))
        ) {
            return text;
        }

        ctx.state.thoughtChainMap = ctx.state.placeholders.map('thought');

        // 工具结果优先级高于思维链：先以等长空白遮蔽（保持偏移与换行），
        // 其内部的 <think> / 元思考链 / 围栏都不参与扫描；并以工具结果为硬边界，
        // 跨越工具结果的思维链视为未闭合，不得把工具结果吞进思维链渲染域。
        const toolResultRanges = toolRanges(text, ctx);
        const scanText = maskToolResults(text, toolResultRanges);
        let toolResultCursor = 0;
        const lineOverlapsToolResult = (lineStart, lineEnd) => {
            while (
                toolResultCursor < toolResultRanges.length
                && toolResultRanges[toolResultCursor].end <= lineStart
            ) {
                toolResultCursor += 1;
            }
            const range = toolResultRanges[toolResultCursor];
            return !!range && range.start < lineEnd;
        };

        // 使用围栏感知的逐行扫描器，避免把 Markdown 代码块中用于说明协议的
        // <think> 或 VCP 元思考链示例误识别为真实思维链。
        const lineRegex = /.*(?:\r\n|\n|\r|$)/g;
        const ranges = [];
        let activeFence = null;
        let activeThought = null;
        let lineMatch;

        while ((lineMatch = lineRegex.exec(scanText)) !== null) {
            const line = lineMatch[0];
            if (line === '' && lineMatch.index === scanText.length) break;

            if (toolResultRanges.length > 0 && lineOverlapsToolResult(lineMatch.index, lineMatch.index + line.length)) {
                activeThought = null;
                continue;
            }

            const lineWithoutEnding = line.replace(/\r\n|\n|\r$/, '');
            const fenceMatch = lineWithoutEnding.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);

            if (fenceMatch) {
                const marker = fenceMatch[1];
                const trailingText = fenceMatch[2] || '';

                if (!activeFence) {
                    activeFence = {
                        char: marker[0],
                        length: marker.length
                    };
                } else if (
                    marker[0] === activeFence.char &&
                    marker.length >= activeFence.length &&
                    trailingText.trim() === ''
                ) {
                    activeFence = null;
                }

                continue;
            }

            if (activeFence) continue;

            if (!activeThought) {
                const customStart = lineWithoutEnding.match(
                    /^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*$/
                );
                const conventionalStart = lineWithoutEnding.match(
                    /^[ \t]*<(think(?:ing)?|thought(?:s)?)>[ \t]*$/i
                );

                if (customStart) {
                    activeThought = {
                        start: lineMatch.index,
                        type: 'custom'
                    };
                } else if (conventionalStart) {
                    activeThought = {
                        start: lineMatch.index,
                        type: conventionalStart[1].toLowerCase()
                    };
                }
                continue;
            }

            const isEnd = activeThought.type === 'custom'
                ? /^[ \t]*\[--- 元思考链结束 ---\][ \t]*$/.test(lineWithoutEnding)
                : /^[ \t]*<\/(?:think(?:ing)?|thought(?:s)?)>[ \t]*$/i.test(lineWithoutEnding);

            if (isEnd) {
                ranges.push({
                    start: activeThought.start,
                    end: lineMatch.index + line.length
                });
                activeThought = null;
            }
        }

        if (ranges.length === 0) return text;

        // 从后向前替换以保持前面范围的字符串偏移稳定。
        let result = text;
        for (let i = ranges.length - 1; i >= 0; i--) {
            const range = ranges[i];
            const original = text.slice(range.start, range.end);
            const placeholder = ctx.state.placeholders.register('thought', original);
            result = result.slice(0, range.start) + placeholder + result.slice(range.end);
        }

        return result;
    }

    function protectToolResults(text, ctx) {
        // 未注入工具结果能力的流水线不做保护（保持原有依赖注入契约）。
        if (typeof getToolResultRegex !== 'function') return text;
        const open = toolRanges(text, ctx).find(range => !range.closed);
        // 代码示例里提到的开始标记不是真的工具结果。
        if (open && !ctx.parse.index(text).codes('markdown').some(code => open.start >= code.start && open.start < code.end)) {
            text = sealInterruptedTool(text, ctx, [open.start], 'tool-result');
        }

        // 嵌套感知配对：工具结果内部成对出现的字面量起止标记（例如读取渲染器源码）
        // 被整体包含在最外层工具结果中，不会在第一个内层结束标记处截断。
        // 占位符序号与删除功能（removeToolResultFromMessage）使用同一配对规则，保持一致。
        const ranges = toolRanges(text, ctx).filter(range => range.closed);
        ctx.state.toolResultsProtected = !toolRanges(text, ctx).some(range => !range.closed);
        if (ranges.length === 0) return text;

        ctx.state.toolResultMap ||= ctx.state.placeholders.map('result');
        let result = '';
        let cursor = 0;
        for (const range of ranges) {
            // 🟢 架构级修复：工具结果块保持原始内容不做任何转义
            // 占位符将贯穿整个 Markdown 解析过程，在 parse() 之后才恢复为渲染好的 HTML
            // 🔴 关键：使用 HTML 注释格式，避免 __ 被 Markdown 解释为粗体
            const placeholder = ctx.state.placeholders.register('result', text.slice(range.start, range.end));
            result += text.slice(cursor, range.start) + placeholder;
            cursor = range.end;
        }
        return result + text.slice(cursor);
    }

    // 没写完的工具请求或工具结果仍是工具数据：整段转义后封存到 Markdown 之后，其中的 HTML/CSS 不进入页面。
    // 只封到下一条工具结果（只认登记过的占位符，不认原文里的同形文字）或末尾的断流提示为止，不改动历史原文。
    function sealInterruptedTool(text, ctx, starts, type) {
        if (!starts.length) return text;
        const { placeholders } = ctx.state;
        const stops = placeholders.references(text, 'result').map(ref => ref.start);
        const notice = findInterruptNotice(text);
        if (notice !== -1) stops.push(notice);
        stops.push(text.length);
        placeholders.map('script');
        let result = '';
        let cursor = 0;
        let stopIndex = 0;
        for (const start of starts) {
            if (start < cursor) continue;
            while (stops[stopIndex] <= start) stopIndex++;
            const end = stops[stopIndex];
            // 思维链此时已是占位符，先换回原文再转义。
            const payload = placeholders.replace(text.slice(start, end), 'thought').trimEnd()
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const sealed = placeholders.register('script', `<pre class="vcp-stream-${type}-sealed"><code>${payload}</code></pre>`);
            result += `${text.slice(cursor, start)}\n\n${sealed}\n\n`;
            cursor = end;
        }
        return result + text.slice(cursor);
    }

    function protectToolRequests(text, ctx) {
        const toolRequestRegex = typeof getToolRequestRegex === 'function' ? getToolRequestRegex() : null;
        if (!toolRequestRegex && typeof replaceToolRequestBlocks !== 'function') return text;

        const hasToolRequests = text.includes('<<<[TOOL_REQUEST]>>>');
        if (!hasToolRequests) return text;

        ctx.state.toolRequestMap = ctx.state.placeholders.map('request');
        ctx.state.toolRequestSourceMap = new Map();

        const protectMatch = (match, content) => {
            // 「始/末」标记是 Tool Request 字段语法的一部分，只应在工具请求围栏内部生效。
            // 因此在保护工具请求时局部处理字段内容，后续全局流水线不再扫描裸「始/末」。
            const deferredHtml = deferToolRequest?.(match, content);
            if (typeof deferredHtml === 'string') {
                return ctx.state.placeholders.register('request', deferredHtml);
            }
            const escapedMatch = processStartEndMarkers(match);
            const placeholder = ctx.state.placeholders.register('request', escapedMatch);
            // 工具气泡在输出处自己转义一次，需要字段转义之前的原文；按转义后的整块查回。
            if (typeof content === 'string') ctx.state.toolRequestSourceMap.set(escapedMatch, content);
            return placeholder;
        };

        if (typeof replaceToolRequestBlocks === 'function') {
            const replaced = replaceToolRequestBlocks(text, protectMatch, {
                toolResultRanges: ctx.state.toolResultsProtected ? [] : toolRanges(text, ctx),
                sourceIndex: ctx.parse.index(text),
            });
            return sealInterruptedTool(replaced, ctx, findInterruptedRequestStarts(replaced), 'tool-request');
        }

        toolRequestRegex.lastIndex = 0;
        const result = text.replace(toolRequestRegex, protectMatch);
        toolRequestRegex.lastIndex = 0;
        return result;
    }

    function restoreToolRequests(text, ctx) {
        return ctx.state.placeholders.replace(text, 'request');
    }

    function protectCodeBlocks(text, ctx) {
        if (typeof text !== 'string' || (!text.includes('`') && !text.includes('~~~'))) return text;

        ctx.state.codeBlockMap = ctx.state.placeholders.map('code');
        const ranges = ctx.parse.index(text).codes('markdown');
        let result = '';
        let cursor = 0;
        for (const range of ranges) {
            const placeholder = ctx.state.placeholders.register('code', text.slice(range.start, range.end));
            result += text.slice(cursor, range.start) + placeholder;
            cursor = range.end;
        }
        return result + text.slice(cursor);
    }

    function restoreCodeBlocks(text, ctx) {
        return ctx.state.placeholders.replace(text, 'code');
    }

    function transformDesktopPush(text, ctx) {
        const desktopPushRegex = typeof getDesktopPushRegex === 'function' ? getDesktopPushRegex() : null;
        const desktopPushPartialRegex = typeof getDesktopPushPartialRegex === 'function' ? getDesktopPushPartialRegex() : null;
        if (!desktopPushRegex || !desktopPushPartialRegex) return text;

        desktopPushRegex.lastIndex = 0;
        desktopPushPartialRegex.lastIndex = 0;

        let result = text.replace(desktopPushRegex, (match, rawContent) => {
            const content = rawContent.trim();
            const escapedPreview = escapeHtml(content.length > 120 ? content.substring(0, 120) + '...' : content);
            return `<div class="vcp-desktop-push-placeholder">` +
                `<div class="vcp-desktop-push-header">` +
                `<span class="vcp-desktop-push-icon">🖥️</span>` +
                `<span class="vcp-desktop-push-label">已推送到桌面画布</span>` +
                `</div>` +
                `<div class="vcp-desktop-push-preview"><pre>${escapedPreview}</pre></div>` +
                `</div>`;
        });

        result = result.replace(desktopPushPartialRegex, (match, partialContent) => {
            const content = partialContent.trim();
            const lines = content.split('\n');
            const totalLines = lines.length;
            const tailLines = lines.slice(-3).join('\n');
            const escapedPreview = escapeHtml(tailLines.length > 120 ? tailLines.substring(tailLines.length - 120) : tailLines);
            const lineCountInfo = totalLines > 3 ? `(${totalLines} 行)` : '';
            return `<div class="vcp-desktop-push-placeholder constructing">` +
                `<div class="vcp-desktop-push-header">` +
                `<span class="vcp-desktop-push-icon">🖥️</span>` +
                `<span class="vcp-desktop-push-label">正在向桌面推送 ${escapeHtml(lineCountInfo)}<span class="thinking-indicator-dots">...</span></span>` +
                `</div>` +
                `<div class="vcp-desktop-push-preview"><pre>${escapedPreview}</pre></div>` +
                `</div>`;
        });

        desktopPushRegex.lastIndex = 0;
        desktopPushPartialRegex.lastIndex = 0;

        return result;
    }

    function runFullRenderPipeline(inputText, options = {}) {
        const ctx = createContext(inputText, { ...options, mode: PIPELINE_MODES.FULL_RENDER });

        // 后端批次先于所有内容修正封存，原始字节与边界不被内部语法改变。
        const batches = ctx.text.includes('<<<[VCP_TOOL_BATCH_START:')
            ? ctx.parse.index(ctx.text).batches() : [];
        if (batches.length) {
            ctx.state.toolResultMap = ctx.state.placeholders.map('result');
            let cursor = 0;
            let sealed = '';
            for (const batch of batches) {
                const placeholder = ctx.state.placeholders.register('result', {
                    type: 'batch',
                    body: ctx.text.slice(batch.contentStart, batch.contentEnd),
                    results: collectClosedToolResultRanges(ctx.text.slice(batch.start, batch.end))
                        .map(range => ({
                            start: range.start - (batch.contentStart - batch.start),
                            end: range.end - (batch.contentStart - batch.start),
                        })),
                });
                sealed += ctx.text.slice(cursor, batch.start) + `\n\n${placeholder}\n\n`;
                cursor = batch.end;
            }
            ctx.text = sealed + ctx.text.slice(cursor);
        }

        if ((options.messageRole || 'assistant') === 'assistant') {
            step(ctx, 'strip-persona-backfill-tail', text =>
                stripPersonaBackfillTail(text, text.includes('persona_') ? toolRanges(text, ctx) : undefined));
            step(ctx, 'strip-emotion-tags', text =>
                stripEmotionTagsOutsideToolResults(text, false, text.includes('<!') ? toolRanges(text, ctx) : undefined));
        }
        step(ctx, 'normalize-emoticon-urls', normalizeProseUrls);

        // 顺序协议：
        // 1. 最先隔离完整思维链。其内部只允许专用渲染器处理 Markdown 与 LaTeX，
        // 禁止工具、Mermaid、Flowlock、桌面推送等外层特殊协议介入。
        step(ctx, 'protect-thought-chains', protectThoughtChains);

        // 2. 再做工具结果保护（它们可能包含任意内容，包括代码块、标记等）
        step(ctx, 'protect-tool-results', protectToolResults);

        // 3. 再保护工具请求，并在 protectToolRequests 内部局部处理「始/末」字段标记。
        // 「始/末」不再作为全局正文语法，避免普通聊天提及这些标记时触发额外转义或渲染扰动。
        step(ctx, 'protect-tool-requests', protectToolRequests);

        // 3. 工具请求之外不再扫描裸「始/末」标记。
        step(ctx, 'transform-mermaid-placeholders', (text) => transformMermaidPlaceholders(text));
        // 已闭合的 SVG 围栏显示成图（svgBlocks.js）。须在代码块保护之前识别围栏；
        // 图块 HTML 封存为占位符，绕过 Markdown，解析后与原始 script 一同还原。
        step(ctx, 'transform-svg-blocks', (text) => transformSvgBlocks(text, html =>
            ctx.state.placeholders.register('script', html)));

        // Compile just the HTML text-node examples; leave the DIV in the HTML domain.
        ctx.text = normalizeDivIslandTagLiterals(ctx.text);

        // 4. 保护代码块
        step(ctx, 'protect-code-blocks', protectCodeBlocks);

        // 裸 HTML 岛可被空行终止，后续缩进 JS 会被 Markdown 解释为代码块。
        // 代码/工具/思维链已隔离后，仅封存真正的完整 script 原文，贯穿 marked。
        ctx.state.rawScriptMap = ctx.state.placeholders.map('script');
        // 正文里直接写的 <svg> 同理：内部有空行时，空行后以 <text>文字</text> 开头的一段会被包进 <p>，
        // 浏览器解析时 <p> 跳出 svg，后半截图形丢失、文字掉到图外。整段封存后与 script 一样原样还原。
        step(ctx, 'protect-raw-svgs', text => sealRawSvgBlocks(text, source =>
            ctx.state.placeholders.register('script', restoreCodeBlocks(source, ctx))));
        step(ctx, 'protect-raw-scripts', text => text.replace(
            /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi,
            source => {
                // Code protection ran first and may have replaced JS template
                // literals. Restore inside the sealed payload, not only ctx.text.
                return ctx.state.placeholders.register('script', restoreCodeBlocks(source, ctx));
            }
        ));

        // Only hide a complete reply-address footer at the end of assistant display text.
        // Protected code/tool/thought domains remain data; history and request text are untouched.
        if ((options.messageRole || 'assistant') === 'assistant') {
            step(ctx, 'strip-topic-reply-footer', text =>
                text.replace(/[ \t\r\n]*\[该发言发送自topic_[A-Za-z0-9_-]+话题\][ \t\r\n]*$/, ''));
        }

        // 5. 在工具结果、工具请求、代码围栏仍为占位符时转换 Flowlock 控制块。
        // Flowlock 协议解析器还会自行排除思维链、桌面推送和行内代码，
        // 因此工具内容中的同名标记不会被误识别或渲染。
        if ((options.messageRole || 'assistant') === 'assistant') {
            step(ctx, 'transform-flowlock-blocks', (text) => transformFlowlockBlocks(text, ctx));
        }

        // 6. 再做会改变行首语义/结构边界的修正
        if (normalizeRenderLines) {
            step(ctx, 'normalize-render-lines', normalizeRenderLines);
        } else {
            step(ctx, 'deindent-misinterpreted-code-blocks', text => deIndentMisinterpretedCodeBlocks(text, { codeDomainsProtected: true }));
            step(ctx, 'deindent-html', text => deIndentHtml(text, { codeDomainsProtected: true }));
        }
        // Closed requests are opaque placeholders here; interrupted ones are sealed as escaped text.

        // 7. 再做结构转换
        step(ctx, 'transform-desktop-push', transformDesktopPush);

        // 8. 🟢 架构级修复：不再恢复工具结果
        // 工具结果占位符将贯穿 Markdown 解析，在 parse() 之后才由调用方替换为渲染好的 HTML
        // 这彻底避免了工具结果内部的 Markdown 语法（表格、代码围栏等）干扰外部解析

        // 8. 只恢复工具请求。思维链继续保持占位符，直到 transformSpecialBlocks
        // 已完成工具、日记、角色分隔等全部外层协议转换后才由专用渲染器恢复。
        step(ctx, 'restore-tool-requests', restoreToolRequests);

        // 9. 特殊块转换（工具结果与思维链仍为占位符）。
        step(ctx, 'transform-special-blocks', (text) => transformSpecialBlocks(
            text,
            ctx.state.codeBlockMap,
            ctx.state.thoughtChainMap,
            ctx.state.toolRequestSourceMap,
            ctx.state.placeholders
        ));
        step(ctx, 'ensure-html-fenced', (text) => ensureHtmlFenced(text, { codeDomainsProtected: true }));
        step(ctx, 'apply-common-content-processors', (text) => applyContentProcessors(text));

        // 10. Markdown 解析前修复相邻粗体边界；此时代码块仍是占位符，避免污染代码内容。
        step(ctx, 'normalize-adjacent-bold-boundaries', normalizeAdjacentBoldBoundaries);

        // 11. 最后恢复代码块
        step(ctx, 'restore-code-blocks', restoreCodeBlocks);

        return finish(ctx);
    }

    function runStreamFastPipeline(inputText, options = {}) {
        const ctx = createContext(inputText, { ...options, mode: PIPELINE_MODES.STREAM_FAST });

        // 流式快路径只保留轻量、幂等、低风险修正。
        // 注意：「始/末」仅属于工具请求围栏内部字段语法；流式尾部不做全局扫描，
        // 防止普通正文提及该语法时被提前转义或造成排版抖动。
        step(ctx, 'strip-persona-backfill-tail', text =>
            stripPersonaBackfillTail(text, text.includes('persona_') ? ctx.parse.index(text).toolData() : undefined));
        step(ctx, 'strip-emotion-tags', text =>
            stripEmotionTagsOutsideToolResults(text, true, text.includes('<!') ? ctx.parse.index(text).toolData() : undefined));
        step(ctx, 'normalize-emoticon-urls', normalizeProseUrls);
        ctx.text = normalizeDivIslandTagLiterals(ctx.text, { stream: true });
        step(ctx, 'protect-code-blocks', protectCodeBlocks);
        step(ctx, 'deindent-misinterpreted-code-blocks', (text) => deIndentMisinterpretedCodeBlocks(text));
        step(ctx, 'apply-common-content-processors', (text) => applyContentProcessors(text));
        step(ctx, 'normalize-adjacent-bold-boundaries', normalizeAdjacentBoldBoundaries);
        step(ctx, 'restore-code-blocks', restoreCodeBlocks);

        return finish(ctx);
    }

    function finish(ctx) {
        ctx.parse.release();
        ctx.meta.recognition = ctx.parse.getDiagnostics();
        return { text: ctx.text, meta: ctx.meta, state: ctx.state };
    }

    function process(inputText, options = {}) {
        const mode = options.mode || PIPELINE_MODES.FULL_RENDER;
        if (mode === PIPELINE_MODES.STREAM_FAST) {
            return runStreamFastPipeline(inputText, options);
        }
        return runFullRenderPipeline(inputText, options);
    }

    return {
        process,
        runFullRenderPipeline,
        runStreamFastPipeline
    };
}

export {
    PIPELINE_MODES,
    createContentPipeline
};
