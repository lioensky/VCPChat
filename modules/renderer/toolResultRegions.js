// modules/renderer/toolResultRegions.js
import { collectMarkdownCodeDomains } from './markdownCodeDomainScanner.js';
import { collectToolBatchRanges } from './toolBatchRegions.js';

/** 安全域：原子批次整体优先，旧结果只在批次之外参与配对。 */
export function collectToolDataRanges(text, batches = collectToolBatchRanges(text)) {
    if (typeof text !== 'string') return [];
    if (!batches.length) return collectLegacyToolResultRanges(text);
    const ranges = [];
    let cursor = 0;
    for (const batch of batches) {
        ranges.push(...collectLegacyToolResultRanges(text.slice(cursor, batch.start))
            .map(range => ({ ...range, start: range.start + cursor, end: range.end + cursor })));
        ranges.push(batch);
        cursor = batch.end;
    }
    ranges.push(...collectLegacyToolResultRanges(text.slice(cursor))
        .map(range => ({ ...range, start: range.start + cursor, end: range.end + cursor })));
    return ranges;
}

/**
 * VCPToolResult 是后端一次性注入的权威数据域，优先级高于 AI 生成的任何语法。
 * 其内部出现的 DESKTOP_PUSH、TOOL_REQUEST、<think>、代码围栏、HTML 注释、persona 回填等
 * 都只是工具数据，不得开启、闭合或截断任何外层协议块。
 *
 * 本模块不依赖其他协议扫描器，toolRequestScanner 从这里取得标记常量，避免循环导入。
 */
export const TOOL_RESULT_START_MARKER = '[[VCP调用结果信息汇总:';
export const TOOL_RESULT_END_MARKER = 'VCP调用结果结束]]';

/**
 * 嵌套感知地查找工具结果的结束位置。
 *
 * 工具结果内部可能包含字面量起止标记（例如 AI 读取渲染器源码，源码里就写着这两个常量）。
 * 采用简单的深度计数：起始标记 +1，结束标记 -1，深度回到 0 时外层工具结果才闭合。
 * 这样成对出现的内层标记会被整体吞进外层，不会在第一个内层结束标记处截断外层。
 *
 * @param {string} text
 * @param {number} startIndex 外层起始标记所在偏移
 * @returns {number} 外层结束标记之后的偏移；未闭合返回 -1
 */
function isLineLeadingBlank(text, index) {
    const lineStart = text.lastIndexOf('\n', index - 1) + 1;
    const prefix = text.slice(lineStart, index);
    return /^(?:[ \t\r]|<!--VCP_THOUGHT_CHAIN_\d+-->|<<<\[(?:END_)?ROLE_DIVIDE_[A-Z]+\]>>>)*$/.test(prefix);
}

function isLineTrailingBlank(text, afterIndex) {
    for (let i = afterIndex; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n' || ch === '\r') return true;
        if (ch !== ' ' && ch !== '\t') return false;
    }
    return true;
}

function findNextProtocolToolResultStart(text, fromIndex) {
    let cursor = Math.max(0, fromIndex);
    while (cursor < text.length) {
        const idx = text.indexOf(TOOL_RESULT_START_MARKER, cursor);
        if (idx === -1) return -1;
        if (isLineLeadingBlank(text, idx)) return idx;
        cursor = idx + TOOL_RESULT_START_MARKER.length;
    }
    return -1;
}

function findNextProtocolToolResultEnd(text, fromIndex) {
    let cursor = Math.max(0, fromIndex);
    while (cursor <= text.length) {
        const idx = text.indexOf(TOOL_RESULT_END_MARKER, cursor);
        if (idx === -1) return -1;
        const afterIdx = idx + TOOL_RESULT_END_MARKER.length;
        if (isLineTrailingBlank(text, afterIdx)) {
            return idx;
        }
        cursor = afterIdx;
    }
    return -1;
}

export function findToolResultEnd(text, startIndex) {
    const openStack = [startIndex];
    let cursor = startIndex + TOOL_RESULT_START_MARKER.length;
    let nextStart = findNextProtocolToolResultStart(text, cursor);

    while (cursor <= text.length && openStack.length > 0) {
        const nextEnd = findNextProtocolToolResultEnd(text, cursor);
        if (nextEnd === -1) return -1;

        if (nextStart !== -1 && nextStart < nextEnd) {
            openStack.push(nextStart);
            cursor = nextStart + TOOL_RESULT_START_MARKER.length;
            nextStart = findNextProtocolToolResultStart(text, cursor);
            continue;
        }

        openStack.pop();
        cursor = nextEnd + TOOL_RESULT_END_MARKER.length;
        if (openStack.length === 0) return cursor;
        if (nextStart !== -1 && nextStart < cursor) {
            nextStart = findNextProtocolToolResultStart(text, cursor);
        }
    }

    return -1;
}

/**
 * 收集最外层工具结果区间（嵌套感知，见 findToolResultEnd）。
 * 未闭合区间延伸到文末（closed: false），在流式中间态拥有当前尾部。
 * 深度为 0 时出现的孤立结束标记不具备协议含义，直接忽略。
 *
 * @param {string} text
 * @returns {Array<{start: number, end: number, closed: boolean}>} 按源码顺序排列、互不重叠
 */
export function collectToolResultRanges(text, batches = collectToolBatchRanges(text)) {
    if (typeof text !== 'string') return [];
    if (!batches.length) return collectLegacyToolResultRanges(text);
    const ranges = [];
    const append = (source, offset, recover = false) => {
        const local = collectLegacyToolResultRanges(source);
        for (const range of local) {
            // 后端批次是硬边界，载荷中的不配对旧标记不得吞掉后续正文。
            if (recover && !range.closed) {
                const lastEnd = source.lastIndexOf(TOOL_RESULT_END_MARKER);
                if (lastEnd >= range.start) {
                    range.end = lastEnd + TOOL_RESULT_END_MARKER.length;
                    range.closed = true;
                }
            }
            ranges.push({ ...range, start: range.start + offset, end: range.end + offset });
        }
    };
    let cursor = 0;
    for (const batch of batches) {
        append(text.slice(cursor, batch.start), cursor);
        append(text.slice(batch.contentStart, batch.contentEnd), batch.contentStart, batch.closed);
        cursor = batch.end;
    }
    append(text.slice(cursor), cursor);
    return ranges;
}

function collectLegacyToolResultRanges(text) {
    const ranges = [];
    if (typeof text !== 'string' || !text.includes(TOOL_RESULT_START_MARKER)) return ranges;

    let cursor = 0;
    while (cursor < text.length) {
        const start = findNextProtocolToolResultStart(text, cursor);
        if (start === -1) break;

        const end = findToolResultEnd(text, start);
        if (end === -1) {
            ranges.push({ start, end: text.length, closed: false });
            break;
        }

        ranges.push({ start, end, closed: true });
        cursor = end;
    }

    return ranges;
}

/** 返回包含 index 的工具结果区间；不在任何区间内时返回 null。 */
export function findToolResultRangeAt(index, ranges) {
    if (!ranges) return null;
    for (const range of ranges) {
        if (index < range.start) return null;
        if (index < range.end) return range;
    }
    return null;
}

/**
 * 与 String#indexOf 相同，但跳过落在工具结果区间内的命中。
 * 用于外层协议块寻找结束标记：工具数据里的同名结束标记不能提前闭合外层块。
 */
export function indexOfOutsideToolResults(text, token, fromIndex, ranges) {
    let cursor = Math.max(0, fromIndex);
    while (cursor <= text.length) {
        const index = text.indexOf(token, cursor);
        if (index === -1) return -1;
        const range = findToolResultRangeAt(index, ranges);
        if (!range) return index;
        cursor = range.end;
    }
    return -1;
}

/**
 * 只对工具结果区间之外的片段应用 transform，工具结果原样保留。
 * 片段以工具结果为硬边界，transform 内“剥离到文末”之类的行为不会越过工具结果。
 */
export function transformOutsideToolResults(text, transform, ranges = collectToolDataRanges(text)) {
    if (typeof text !== 'string' || ranges.length === 0) return transform(text);

    let result = '';
    let cursor = 0;
    for (const range of ranges) {
        if (range.start > cursor) result += transform(text.slice(cursor, range.start));
        result += text.slice(range.start, range.end);
        cursor = range.end;
    }
    if (cursor < text.length) result += transform(text.slice(cursor));
    return result;
}

/**
 * 以等长空白遮蔽工具结果区间，保持原始偏移与换行结构不变。
 * 语义等价于完整渲染中“工具结果先替换为不透明占位符”的顺序：
 * 工具数据内的反引号/围栏不再参与任何 Markdown 代码域配对。
 * 保留换行，确保区间之后内容的行首判定（围栏开启等）不受影响。
 */
export function maskToolResults(text, ranges) {
    if (typeof text !== 'string' || !ranges || ranges.length === 0) return text;

    let result = '';
    let cursor = 0;
    for (const range of ranges) {
        result += text.slice(cursor, range.start) + text.slice(range.start, range.end).replace(/[^\n]/g, ' ');
        cursor = range.end;
    }
    return result + text.slice(cursor);
}

/** 只返回已闭合的最外层工具结果区间；完整渲染、删除定位、TTS 剥离共用这一配对规则。 */
export function collectClosedToolResultRanges(text) {
    return collectToolResultRanges(text).filter(range => range.closed);
}

/** 收集工具结果区间之外的 Markdown 代码域；返回的偏移基于原始 text。 */
export function collectCodeDomainsOutsideToolResults(text, ranges, options = {}) {
    return collectMarkdownCodeDomains(maskToolResults(text, ranges), options);
}

/**
 * 已闭合的工具请求 [start, end) 是代码的边界：参数里开始、越过请求结束的代码域作废，从请求结束处重新收集。
 * 没有这种代码域时原样返回 domains，不重扫。
 */
export function codeDomainsPastRequest(text, start, end, domains, from, ranges, options) {
    // 代码域有序且互不重叠，越过 end 的至多一个；from 是调用方已走到的下标。
    while (domains[from]?.end <= end) from++;
    const crossing = domains[from];
    if (!crossing || crossing.start < start || crossing.start >= end) return domains;
    // 保留所在行的缩进长度，结束符后面同一行的反引号串不会被当成围栏。
    const line = text.lastIndexOf('\n', end - 1) + 1;
    const rest = ranges.filter(range => range.end > end)
        .map(range => ({ ...range, start: Math.max(range.start, end) - line, end: range.end - line }));
    return collectCodeDomainsOutsideToolResults(' '.repeat(end - line) + text.slice(end), rest, options)
        .map(domain => ({ ...domain, start: domain.start + line, end: domain.end + line }));
}

const HIDDEN_START_REGEX = /^\[\[VCP调用结果信息汇总:\s*(?:\[HIDDEN\]|<!--HIDDEN-->|\(HIDDEN\))/i;

/**
 * 判断一个工具结果块是否被标记为隐藏（不注入上下文）。
 * 支持起始标记后标注 [HIDDEN] 或首部包含 "- 注入上下文: 隐藏" 等元数据。
 * @param {string} raw
 * @returns {boolean}
 */
export function isToolResultHidden(raw) {
    if (typeof raw !== 'string') return false;
    if (HIDDEN_START_REGEX.test(raw)) return true;
    // 兼容元数据行形式
    const firstFewLines = raw.slice(0, 300);
    return /^[ \t]*-[ \t]*(?:注入上下文|上下文注入|上下文状态|Context):\s*(?:隐藏|hidden|false|否)/im.test(firstFewLines);
}

/**
 * 设置工具结果块的隐藏状态。
 * @param {string} raw - 原始工具结果文本（包含完整的起止标记）
 * @param {boolean} hidden - 是否隐藏
 * @returns {string} - 更新后的文本
 */
export function setToolResultHidden(raw, hidden = true) {
    if (typeof raw !== 'string' || !raw.startsWith(TOOL_RESULT_START_MARKER)) return raw;
    const currentlyHidden = isToolResultHidden(raw);
    if (hidden === currentlyHidden) return raw;

    if (hidden) {
        // 标记为隐藏：在起始标记后附加 [HIDDEN]
        return raw.replace(/^\[\[VCP调用结果信息汇总:(?:\s*\[HIDDEN\])?/, `${TOOL_RESULT_START_MARKER} [HIDDEN]`);
    }

    // 恢复为正常显示（注入上下文）：移除 [HIDDEN] 及相关隐藏元数据
    let restored = raw.replace(/^\[\[VCP调用结果信息汇总:\s*(?:\[HIDDEN\]|<!--HIDDEN-->|\(HIDDEN\))[ \t]*/i, TOOL_RESULT_START_MARKER);
    restored = restored.replace(/\r?\n[ \t]*-[ \t]*(?:注入上下文|上下文注入|上下文状态|Context):\s*(?:隐藏|hidden|false|否)/i, '');
    return restored;
}

/**
 * 剥离文本中所有被标记为隐藏的工具结果块，收拢多余空行。
 * 在构建提交给 AI 的上下文时调用，实现与物理删除完全一致的 Token 节省与上下文净化效果。
 * @param {string} text
 * @returns {string}
 */
export function stripHiddenToolResults(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_RESULT_START_MARKER)) return text;
    const ranges = collectClosedToolResultRanges(text);
    if (ranges.length === 0) return text;

    const hiddenRanges = ranges.filter(range => isToolResultHidden(text.slice(range.start, range.end)));
    if (hiddenRanges.length === 0) return text;

    let result = '';
    let cursor = 0;
    for (const range of hiddenRanges) {
        const before = text.slice(cursor, range.start);
        result += before;
        cursor = range.end;
    }
    result += text.slice(cursor);

    // 收拢因剔除块可能留下的连续3个及以上换行
    return result.replace(/\n{3,}/g, '\n\n');
}

/**
 * 统计文本中所有已闭合最外层工具结果块的显隐分布。
 * @param {string} text
 * @returns {{ total: number, hidden: number, visible: number, items: Array<{ ordinal: number, start: number, end: number, hidden: boolean, raw: string }> }}
 */
export function inspectToolResultsVisibility(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_RESULT_START_MARKER)) {
        return { total: 0, hidden: 0, visible: 0, items: [] };
    }
    const ranges = collectClosedToolResultRanges(text);
    if (ranges.length === 0) {
        return { total: 0, hidden: 0, visible: 0, items: [] };
    }
    let hiddenCount = 0;
    const items = ranges.map((range, ordinal) => {
        const raw = text.slice(range.start, range.end);
        const hidden = isToolResultHidden(raw);
        if (hidden) hiddenCount += 1;
        return { ordinal, start: range.start, end: range.end, hidden, raw };
    });
    return {
        total: items.length,
        hidden: hiddenCount,
        visible: items.length - hiddenCount,
        items,
    };
}

/**
 * 单趟批量设置文本中所有已闭合最外层工具结果块的隐藏状态。
 * @param {string} text
 * @param {boolean} [hidden=true]
 * @returns {{ text: string, total: number, changedCount: number, blocks: Array<{ ordinal: number, start: number, end: number, previousRaw: string, raw: string, changed: boolean }> }}
 */
export function setAllToolResultsHidden(text, hidden = true) {
    if (typeof text !== 'string' || !text.includes(TOOL_RESULT_START_MARKER)) {
        return { text: typeof text === 'string' ? text : '', total: 0, changedCount: 0, blocks: [] };
    }
    const ranges = collectClosedToolResultRanges(text);
    if (ranges.length === 0) {
        return { text, total: 0, changedCount: 0, blocks: [] };
    }
    const targetHidden = Boolean(hidden);
    let result = '';
    let cursor = 0;
    let changedCount = 0;
    const blocks = ranges.map((range, ordinal) => {
        const previousRaw = text.slice(range.start, range.end);
        const updatedRaw = setToolResultHidden(previousRaw, targetHidden);
        const changed = updatedRaw !== previousRaw;
        if (changed) changedCount += 1;
        result += text.slice(cursor, range.start) + updatedRaw;
        cursor = range.end;
        return {
            ordinal,
            start: range.start,
            end: range.end,
            previousRaw,
            raw: updatedRaw,
            changed,
        };
    });
    result += text.slice(cursor);
    return {
        text: changedCount > 0 ? result : text,
        total: blocks.length,
        changedCount,
        blocks,
    };
}

/**
 * 将基于完整平面文本坐标系的有序不重叠区间替换精确同步至 FC 分段数组 assistantSegments，
 * 保持 segments.map(s => s?.content ?? '').join('') === newText 不变量，且不破坏多轮 tool_calls 与 receipt 元数据。
 * @param {Array<object>} segments
 * @param {string} sourceText
 * @param {Array<{ start: number, end: number, raw: string }>} replacements
 * @returns {Array<object>}
 */
export function applyTextReplacementsToAssistantSegments(segments, sourceText, replacements) {
    if (!Array.isArray(segments) || typeof sourceText !== 'string' || !Array.isArray(replacements) || replacements.length === 0) {
        return segments;
    }
    const flat = segments.map(seg => (typeof seg?.content === 'string' ? seg.content : '')).join('');
    if (flat !== sourceText) return segments;

    const effective = replacements
        .filter(r => r && Number.isInteger(r.start) && Number.isInteger(r.end) && r.start < r.end && typeof r.raw === 'string' && sourceText.slice(r.start, r.end) !== r.raw)
        .sort((a, b) => a.start - b.start);
    if (effective.length === 0) return segments;

    let offset = 0;
    let mutated = false;
    const nextSegments = segments.map(segment => {
        if (typeof segment?.content !== 'string') return segment;
        const segContent = segment.content;
        const segStart = offset;
        const segEnd = segStart + segContent.length;
        offset = segEnd;
        if (segStart === segEnd) return segment;

        const overlapping = effective.filter(r => r.start < segEnd && r.end > segStart);
        if (overlapping.length === 0) return segment;

        let localCursor = 0;
        let nextContent = '';
        for (const r of overlapping) {
            const localFrom = Math.max(0, r.start - segStart);
            const localTo = Math.min(segContent.length, r.end - segStart);
            nextContent += segContent.slice(localCursor, localFrom);
            if (r.start >= segStart) {
                nextContent += r.raw;
            }
            localCursor = localTo;
        }
        nextContent += segContent.slice(localCursor);
        if (nextContent === segContent) return segment;
        mutated = true;
        return { ...segment, content: nextContent };
    });

    return mutated ? nextSegments : segments;
}

/**
 * 综合探查单条消息块中所有已闭合工具结果与附件的上下文显隐状态，
 * 并按楼层实际包含的目标类型生成右键菜单动态文案、图标、提示与汇总通知。
 * 规则：只要至少有 1 项未被隐藏，动作即为全隐藏；全部均已隐藏，动作即为全开启。
 * @param {object} message
 * @param {{ isCheckpoint?: boolean }} [options]
 */
export function inspectMessageContextVisibility(message, { isCheckpoint = false } = {}) {
    const empty = {
        total: 0,
        hidden: 0,
        visible: 0,
        toolTotal: 0,
        toolHidden: 0,
        toolVisible: 0,
        attachmentTotal: 0,
        attachmentHidden: 0,
        attachmentVisible: 0,
        action: null,
    };
    if (!message || typeof message !== 'object' || isCheckpoint || message.__vcpContextCheckpoint === true) {
        return empty;
    }

    const rawText = typeof message.content === 'string'
        ? message.content
        : (typeof message.content?.text === 'string' ? message.content.text : '');
    const toolStats = inspectToolResultsVisibility(rawText);
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const attachmentTotal = attachments.length;
    let attachmentHidden = 0;
    for (const att of attachments) {
        if (att?.hiddenInContext === true) attachmentHidden += 1;
    }
    const attachmentVisible = attachmentTotal - attachmentHidden;

    const total = toolStats.total + attachmentTotal;
    if (total === 0) return empty;

    const hidden = toolStats.hidden + attachmentHidden;
    const visible = toolStats.visible + attachmentVisible;
    const targetHidden = visible > 0;
    const hasTools = toolStats.total > 0;
    const hasAttachments = attachmentTotal > 0;

    let label;
    if (hasTools && hasAttachments) {
        label = targetHidden ? '一键全隐藏' : '一键全开启';
    } else if (hasTools) {
        label = targetHidden ? '全隐藏结果' : '全开启结果';
    } else {
        label = targetHidden ? '全隐藏附件' : '全开启附件';
    }

    const summaryParts = [];
    if (hasTools) summaryParts.push(`${toolStats.total} 个工具结果`);
    if (hasAttachments) summaryParts.push(`${attachmentTotal} 个附件`);
    const summary = summaryParts.join('与 ');

    return {
        total,
        hidden,
        visible,
        toolTotal: toolStats.total,
        toolHidden: toolStats.hidden,
        toolVisible: toolStats.visible,
        attachmentTotal,
        attachmentHidden,
        attachmentVisible,
        action: {
            targetHidden,
            label,
            icon: targetHidden ? 'fa-eye-slash' : 'fa-eye',
            summary,
            title: targetHidden
                ? `在上下文中隐藏本消息全部 ${summary}（不发送给 AI）`
                : `恢复开启本消息全部 ${summary}（重新发送给 AI）`,
            toast: targetHidden
                ? `已在上下文中隐藏本消息全部 ${summary}`
                : `已恢复开启本消息全部 ${summary}`,
        },
    };
}