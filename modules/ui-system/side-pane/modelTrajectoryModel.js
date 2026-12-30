/**
 * modules/ui-system/side-pane/modelTrajectoryModel.js
 * 「调用轨迹」侧栏标签的纯数据层：把记录器给的调用记录整理成界面要画的时间线，不碰 DOM。
 *
 * 取舍与算法照 ZCode 的 ModelTrajectory*
 * （https://github.com/zai-org/ZCode ，Apache-2.0，packages/ui/src/ModelTrajectoryTimeline.tsx / ModelTrajectorySearch.ts /
 * ModelTrajectoryToolPayload.ts / ModelTrajectoryFormat.ts）：
 * - 主会话的调用只展示相对上一次调用新增的输入消息（首条展示完整上下文，后续把 assistant 消息交给上一条的输出展示）；
 *   标题生成等辅助请求有独立 prompt，永远完整展示。
 * - 搜索按「折叠空白 + 不区分大小写」匹配，并能命中工具名 / 工具 ID，命中位置映射回原文偏移。
 * VCPChat 与原实现不同的地方：工具调用不是 OpenAI tool_calls，而是写在助手回答原文里的 TOOL_REQUEST 块，
 * 工具结果则是下一轮 user 消息里的「VCP调用结果」块，所以这里先把它们从文本里还原成 tool-call / tool-result 分段，再套用原实现的展示模型。
 */

'use strict';

import { replaceToolRequestBlocks } from '../../renderer/toolRequestScanner.js';
import { collectToolBatchRanges, stripToolBatches, TOOL_BATCH_START_PREFIX } from '../../renderer/toolBatchRegions.js';
import { collectToolResultRanges, TOOL_RESULT_START_MARKER, TOOL_RESULT_END_MARKER } from '../../renderer/toolResultRegions.js';
import { isVcpResultStatusSuccess, pairBatchToolResults, parseHostedToolBatch } from '../../renderer/hostedToolSummary.js';
import { parseToolFields } from '../message-file-changes.js';

// ------------------------------------------------------------------ 格式化

export function formatClockTime(value) {
    const time = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(time)) return '';
    return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function formatDateTime(value) {
    const time = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '';
}

export function formatDuration(durationMs) {
    if (!Number.isFinite(durationMs)) return '—';
    if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
    return `${(durationMs / 1000).toFixed(durationMs < 10000 ? 2 : 1)}s`;
}

const FINISH_LABELS = { stop: '正常结束', 'tool-call': '工具调用', 'tool-calls': '工具调用', 'tool-limit': '工具轮数上限', length: '达到长度限制', 'content-filter': '内容过滤', error: '服务端报错' };
/**
 * 一次调用的结束原因。VCP 服务器在连不上上游模型时会照常以 200 流式返回一段 `[ERROR] …` 文本，
 * 上游给的 finish_reason 仍是 stop；只看 finish_reason 会把失败显示成「正常结束」。
 */
export function effectiveFinishReason(response) {
    const reason = response?.finishReason;
    if ((!reason || String(reason).toLowerCase() === 'stop') && /^\s*\[ERROR\]/.test(response?.text || '')) return 'error';
    return reason;
}

export function finishReasonLabel(reason) {
    const key = String(reason || '').toLowerCase().replaceAll('_', '-');
    return FINISH_LABELS[key] || String(reason || '');
}

const SOURCE_LABELS = { main: '主会话', group: '群聊', title: '标题生成', compact: '上下文压缩', sidecar: '辅助请求' };
export function sourceLabel(source) {
    return SOURCE_LABELS[source?.kind] || SOURCE_LABELS.main;
}

export const ROLE_LABELS = { system: '系统提示词', user: '用户消息', assistant: '助手消息', tool: '工具结果' };

// ------------------------------------------------------------------ VCP 文本 → 分段

const unquote = value => String(value || '').replace(/["'「」]/gu, '').trim();

/** 一个 TOOL_REQUEST 块 → 工具调用分段；input 是逐行的 `字段: 值`，与原文一一对应。 */
function toolCallFromRequest(content) {
    const fields = parseToolFields(content);
    const nameKey = Object.keys(fields).find(key => key.toLowerCase() === 'tool_name');
    const toolName = nameKey ? unquote(fields[nameKey]) : '';
    const lines = Object.entries(fields)
        .filter(([key]) => key !== nameKey)
        .map(([key, value]) => `${key}: ${value}`);
    return { kind: 'tool-call', toolName: toolName || 'unknown', input: lines.length ? lines.join('\n') : String(content || '').trim() };
}

/** 文本里的 TOOL_REQUEST 块 → { text: 去掉工具块后的正文, toolCalls }。 */
export function extractToolCalls(text) {
    const source = typeof text === 'string' ? text : '';
    const toolCalls = [];
    const stripped = replaceToolRequestBlocks(source, (_match, content) => {
        toolCalls.push(toolCallFromRequest(content));
        return '';
    });
    return { text: stripped.replace(/\n{3,}/g, '\n\n').trim(), toolCalls };
}

function toolResultFromBlock(block) {
    let body = block;
    if (body.startsWith(TOOL_RESULT_START_MARKER)) body = body.slice(TOOL_RESULT_START_MARKER.length);
    if (body.endsWith(TOOL_RESULT_END_MARKER)) body = body.slice(0, -TOOL_RESULT_END_MARKER.length);
    body = body.trim();
    const toolName = /工具名称:\s*([^\n]+)/u.exec(body)?.[1]?.trim() || '';
    const status = /执行状态:\s*([^\n]+)/u.exec(body)?.[1]?.trim() || '';
    const failed = status !== '' && !isVcpResultStatusSuccess(status);
    return { kind: 'tool-result', toolName, output: failed ? { type: 'error-text', value: body } : body };
}

/** 一段文本 → 按「正文 / VCP调用结果块」切开的有序分段。 */
function splitToolResults(text) {
    const ranges = collectToolResultRanges(text);
    if (ranges.length === 0) return [{ type: 'text', text }];
    const pieces = [];
    let cursor = 0;
    for (const range of ranges) {
        if (range.start > cursor) pieces.push({ type: 'text', text: text.slice(cursor, range.start) });
        pieces.push({ type: 'result', text: text.slice(range.start, range.end) });
        cursor = range.end;
    }
    if (cursor < text.length) pieces.push({ type: 'text', text: text.slice(cursor) });
    return pieces;
}

function partsText(message) {
    return (message.parts || []).map(part => (part.kind === 'text' ? part.text : '')).filter(Boolean).join('\n\n');
}

/**
 * 记录里的一条消息 → 界面里的若干条：user 消息里的「VCP调用结果」块拆成单独的 tool 消息，
 * assistant 消息里的 TOOL_REQUEST 块拆成 tool-call 分段。其它消息原样。
 */
export function expandMessage(message) {
    if (!message || !Array.isArray(message.parts)) return [];
    const nonText = message.parts.filter(part => part.kind !== 'text');
    const text = partsText(message);
    if (message.role === 'user' && text.includes(TOOL_RESULT_START_MARKER)) {
        const expanded = [];
        for (const piece of splitToolResults(text)) {
            if (piece.type === 'result') expanded.push({ role: 'tool', parts: [toolResultFromBlock(piece.text)] });
            else if (piece.text.trim()) expanded.push({ role: 'user', ...(message.name ? { name: message.name } : {}), parts: [{ kind: 'text', text: piece.text.trim() }] });
        }
        if (nonText.length && expanded.length) expanded[expanded.length - 1].parts.push(...nonText);
        return expanded.length ? expanded : [message];
    }
    if (message.role === 'assistant' && text.includes('TOOL_REQUEST')) {
        const { text: plain, toolCalls } = extractToolCalls(text);
        if (toolCalls.length === 0) return [message];
        return [{ role: 'assistant', ...(message.name ? { name: message.name } : {}), parts: [...(plain ? [{ kind: 'text', text: plain }] : []), ...toolCalls, ...nonText] }];
    }
    return [message];
}

const HOSTED_PLACEHOLDER_SUMMARY = '原始结果保留上下文摘要';
const HOSTED_RECEIPT_USER_RE = /^\s*(?:<<<\[ROLE_DIVIDE_USER\]>>>\s*)?<<<\[VCP_TOOL_BATCH_START:/u;
const ROLE_DIVIDE_WRAPPER_RE = /<<<\[(?:END_)?ROLE_DIVIDE_USER\]>>>/gu;

function stripBatchBoundaryWrappers(text, { stripLeadingEnd = false, stripTrailingStart = false } = {}) {
    let result = String(text || '');
    if (stripLeadingEnd) result = result.replace(/^\s*<<<\[END_ROLE_DIVIDE_USER\]>>>/u, '');
    if (stripTrailingStart) result = result.replace(/<<<\[ROLE_DIVIDE_USER\]>>>\s*$/u, '');
    return result.trim();
}

function opensFence(line) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    let indent = 0;
    while (indent < trimmed.length && (trimmed[indent] === ' ' || trimmed[indent] === '\t')) indent += 1;
    if (indent > 3 || indent >= trimmed.length) return null;
    const marker = trimmed[indent];
    if (marker !== '`' && marker !== '~') return null;
    let len = 0;
    while (indent + len < trimmed.length && trimmed[indent + len] === marker) len += 1;
    if (len < 3) return null;
    // 同行后续再含反引号属于单行行内代码（如 ```foo```），不开启多行代码围栏。
    if (marker === '`' && trimmed.indexOf('`', indent + len) !== -1) return null;
    return { marker, len };
}

function closesFence(line, fence) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    let indent = 0;
    while (indent < trimmed.length && (trimmed[indent] === ' ' || trimmed[indent] === '\t')) indent += 1;
    if (indent > 3 || indent >= trimmed.length) return false;
    let len = 0;
    while (indent + len < trimmed.length && trimmed[indent + len] === fence.marker) len += 1;
    if (len < fence.len) return false;
    for (let i = indent + len; i < trimmed.length; i += 1) {
        if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return false;
    }
    return true;
}

function collectLineStartHostedBatches(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_BATCH_START_PREFIX)) return [];
    const ranges = [];
    // 与记录器 scanLineStartHostedBatches 同构：跳过围栏代码块及已确认批次正文，防止字面示例或残缺反引号截断后续轮次
    let fence = null;
    let cursor = 0;
    while (cursor <= text.length) {
        const nl = text.indexOf('\n', cursor);
        const lineEnd = nl === -1 ? text.length : nl;
        const line = text.slice(cursor, lineEnd);
        if (fence) {
            if (closesFence(line, fence)) fence = null;
        } else {
            const opened = opensFence(line);
            if (opened) {
                fence = opened;
            } else if (line.startsWith(TOOL_BATCH_START_PREFIX)) {
                const match = /^<<<\[VCP_TOOL_BATCH_START:([^\]\r\n]+)\]>>>/.exec(line);
                if (match) {
                    const contentStart = cursor + match[0].length;
                    const endToken = `<<<[VCP_TOOL_BATCH_END:${match[1]}]>>>`;
                    const contentEnd = text.indexOf(endToken, contentStart);
                    const closed = contentEnd !== -1;
                    const end = closed ? contentEnd + endToken.length : text.length;
                    ranges.push({
                        start: cursor,
                        end,
                        contentStart,
                        contentEnd: closed ? contentEnd : text.length,
                        closed,
                        batchId: match[1]
                    });
                    if (!closed) break;
                    cursor = end;
                    continue;
                }
            }
        }
        if (nl === -1) break;
        cursor = nl + 1;
    }
    return ranges;
}

const ISO_BATCH_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
function parseBatchTimestamp(batchId) {
    if (typeof batchId !== 'string' || !ISO_BATCH_TS_RE.test(batchId)) return undefined;
    const parsed = Date.parse(batchId);
    return Number.isFinite(parsed) ? parsed : undefined;
}

const finiteTimestamp = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** 响应 → 输出区的行：思考过程 / 助手回答 / 托管批次结果 / 每个工具调用（OpenAI tool_calls 与回答原文里的 TOOL_REQUEST 都算）。 */
export function buildOutputRows(response, callMeta = null) {
    if (!response) return [];
    const rows = [];
    const rawReasoning = typeof response.reasoningText === 'string' ? response.reasoningText : '';
    const rawResponseText = response.text || '';
    const rawBatchRanges = collectLineStartHostedBatches(rawResponseText);
    const responseToolCalls = response.toolCalls || [];
    let text = rawResponseText;
    const textToolCalls = [];
    if (rawBatchRanges.length === 0) {
        const extracted = extractToolCalls(rawResponseText);
        text = extracted.text;
        textToolCalls.push(...extracted.toolCalls);
    } else if (rawResponseText.includes('<<<[TOOL_REQUEST]>>>')) {
        const stripOutsideSlice = (slice) => {
            if (!slice.includes('<<<[TOOL_REQUEST]>>>')) return slice;
            const extracted = extractToolCalls(slice);
            textToolCalls.push(...extracted.toolCalls);
            if (extracted.toolCalls.length === 0) return slice;
            const leadNl = /^\n/.test(slice) ? '\n' : '';
            const trailNl = /\n$/.test(slice) ? '\n' : '';
            return extracted.text ? `${leadNl}${extracted.text}${trailNl}` : (leadNl || trailNl);
        };
        const parts = [];
        let cursor = 0;
        for (const range of rawBatchRanges) {
            if (range.start > cursor) parts.push(stripOutsideSlice(rawResponseText.slice(cursor, range.start)));
            parts.push(rawResponseText.slice(range.start, range.end));
            cursor = range.end;
        }
        if (cursor < rawResponseText.length) parts.push(stripOutsideSlice(rawResponseText.slice(cursor)));
        text = parts.join('');
    }
    const allToolCalls = [...responseToolCalls, ...textToolCalls];
    const timings = response.timings && typeof response.timings === 'object' ? response.timings : null;
    const callStartedAt = finiteTimestamp(callMeta?.startedAt) ?? finiteTimestamp(timings?.roundStarts?.[0]);
    const callEndedAt = typeof callMeta?.endedAt === 'number' && Number.isFinite(callMeta.endedAt) && callMeta.endedAt > 0 ? callMeta.endedAt : undefined;
    const toolCallTimestamp = (index, fallbackTs) => finiteTimestamp(timings?.toolCallStarts?.[index]) ?? fallbackTs;

    const pushAllToolCalls = () => {
        allToolCalls.forEach((toolCall, index) => {
            const ts = toolCallTimestamp(index, callStartedAt);
            rows.push({
                key: `tool-call:${index}`,
                visualRole: 'tool-call',
                roleLabel: '工具调用',
                ...(ts !== undefined ? { timestamp: ts } : {}),
                message: { role: 'assistant', parts: [toolCall] }
            });
        });
    };
    const ranges = collectLineStartHostedBatches(text);
    const batchEndedAt = index => (
        index >= 0 && index < ranges.length
            ? (finiteTimestamp(timings?.batchReceived?.[index]) ?? parseBatchTimestamp(ranges[index].batchId))
            : undefined
    );
    const roundStartAt = roundIdx => {
        const direct = finiteTimestamp(timings?.roundStarts?.[roundIdx]);
        if (direct !== undefined) return direct;
        if (roundIdx === 0) return callStartedAt;
        return batchEndedAt(roundIdx - 1) ?? callStartedAt;
    };
    const makeSubRound = (roundIdx, usage, isFinal) => {
        const startedAt = roundStartAt(roundIdx);
        const endedAt = roundIdx < ranges.length ? batchEndedAt(roundIdx) : callEndedAt;
        const durationMs = startedAt !== undefined && endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined;
        return {
            index: roundIdx + 1,
            label: `Round ${roundIdx + 1}`,
            usage,
            isFinal,
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {})
        };
    };

    const reasoningBreaks = Array.isArray(response.reasoningBatchBreaks) && ranges.length > 0 && rawReasoning
        ? response.reasoningBatchBreaks
        : null;
    if (!reasoningBreaks && rawReasoning) {
        const ts = finiteTimestamp(timings?.reasoningStarts?.[0]) ?? callStartedAt;
        rows.push({
            key: 'reasoning',
            visualRole: 'reasoning',
            roleLabel: '思考过程',
            ...(ts !== undefined ? { timestamp: ts } : {}),
            message: { role: 'assistant', parts: [{ kind: 'text', text: rawReasoning }] }
        });
    }
    if (ranges.length === 0) {
        if (text) {
            const ts = finiteTimestamp(timings?.proseStarts?.[0]) ?? callEndedAt ?? callStartedAt;
            rows.push({
                key: 'message',
                visualRole: 'assistant',
                roleLabel: ROLE_LABELS.assistant,
                ...(ts !== undefined ? { timestamp: ts } : {}),
                message: { role: 'assistant', parts: [{ kind: 'text', text }] }
            });
        }
        pushAllToolCalls();
        return rows;
    }
    let reasoningCount = 0;
    const clampReasoningBreak = index => {
        if (!reasoningBreaks || index >= reasoningBreaks.length) return rawReasoning.length;
        const val = Number(reasoningBreaks[index]);
        return Number.isFinite(val) ? Math.max(0, Math.min(rawReasoning.length, val)) : rawReasoning.length;
    };
    const pushReasoningSlice = (start, end, subRound = null) => {
        if (!reasoningBreaks || end <= start) return;
        const slice = rawReasoning.slice(start, end).trim();
        if (!slice) return;
        const roundIdx = subRound ? subRound.index - 1 : 0;
        const ts = finiteTimestamp(timings?.reasoningStarts?.[roundIdx]) ?? subRound?.startedAt ?? callStartedAt;
        rows.push({
            key: reasoningCount === 0 ? 'reasoning' : `reasoning:${reasoningCount}`,
            visualRole: 'reasoning',
            roleLabel: '思考过程',
            ...(subRound ? { subRound } : {}),
            ...(ts !== undefined ? { timestamp: ts } : {}),
            message: { role: 'assistant', parts: [{ kind: 'text', text: slice }] }
        });
        reasoningCount += 1;
    };
    const batchIndices = Array.isArray(response.toolCallBatchIndices)
        && response.toolCallBatchIndices.length === responseToolCalls.length
        ? response.toolCallBatchIndices
        : null;
    const batchUsages = Array.isArray(response.batchUsages) ? response.batchUsages : null;
    const finalRoundUsage = Object.prototype.hasOwnProperty.call(response, 'trailingRoundUsage')
        ? (response.trailingRoundUsage || null)
        : (Number(response.usage?.rounds) > ranges.length ? (response.usage?.lastRound || null) : null);
    let cursor = 0;
    let proseCount = 0;
    let resultCount = 0;
    const pushProse = (rawGap, opts, roundMeta = null, proseRoundIdx = 0) => {
        const clean = stripBatchBoundaryWrappers(rawGap, opts);
        if (!clean) return;
        const ts = finiteTimestamp(timings?.proseStarts?.[proseRoundIdx])
            ?? (proseRoundIdx === ranges.length
                ? (callEndedAt ?? roundMeta?.subRound?.startedAt)
                : (roundMeta?.subRound?.startedAt ?? (proseRoundIdx === 0 ? callStartedAt : batchEndedAt(proseRoundIdx))))
            ?? callStartedAt;
        rows.push({
            key: proseCount === 0 ? 'message' : `message:${proseCount}`,
            visualRole: 'assistant',
            roleLabel: ROLE_LABELS.assistant,
            ...(roundMeta ? { roundUsage: roundMeta.usage, roundNumber: roundMeta.round, subRound: roundMeta.subRound } : {}),
            ...(ts !== undefined ? { timestamp: ts } : {}),
            message: { role: 'assistant', parts: [{ kind: 'text', text: clean }] }
        });
        proseCount += 1;
    };
    const emitBatchResults = (body, batchIndex, subRound, ru, batchCalls, resultTs) => {
        const parsed = parseHostedToolBatch(body);
        if (!parsed.hasStructuredSummary || !parsed.items.length) {
            rows.push({
                key: `tool-result:${resultCount++}`,
                visualRole: 'tool-result',
                roleLabel: ROLE_LABELS.tool,
                ...(ru ? { roundUsage: ru, roundNumber: batchIndex + 1 } : {}),
                subRound,
                ...(resultTs !== undefined ? { timestamp: resultTs } : {}),
                message: { role: 'tool', parts: [{ kind: 'tool-result', batchIndex, output: body }] }
            });
            return;
        }
        const pairs = pairBatchToolResults(batchCalls, parsed.items);
        parsed.items.forEach((item, idx) => {
            const paired = pairs[idx];
            const isLast = idx === parsed.items.length - 1;
            const part = {
                kind: 'tool-result',
                toolName: item.toolName,
                status: item.status,
                statusText: item.statusText,
                batchIndex,
                ...(item.tcrId ? { tcrId: item.tcrId } : {}),
                ...(paired?.toolCallId ? { toolCallId: paired.toolCallId } : {}),
                ...(paired?.pairedToolCallKey ? { pairedToolCallKey: paired.pairedToolCallKey } : {}),
                ...(paired?.matchMode ? { pairMatchMode: paired.matchMode } : {}),
                output: item.isError ? { type: 'error-text', value: item.displayText } : item.displayText
            };
            rows.push({
                key: `tool-result:${resultCount++}`,
                visualRole: 'tool-result',
                roleLabel: ROLE_LABELS.tool,
                ...(isLast && ru ? { roundUsage: ru, roundNumber: batchIndex + 1 } : {}),
                subRound,
                ...(resultTs !== undefined ? { timestamp: resultTs } : {}),
                message: { role: 'tool', parts: [part] }
            });
        });
    };
    pushProse(text.slice(0, ranges[0].start), { stripLeadingEnd: false, stripTrailingStart: true }, null, 0);
    if (!batchIndices) {
        // 旧轨迹无批次游标时回退为「前置说明 → 工具调用 → 工具结果 → 最终答复」
        const allCalls = responseToolCalls.map((toolCall, k) => ({ ...toolCall, key: `tool-call:${k}` }));
        pushAllToolCalls();
        for (let i = 0; i < ranges.length; i++) {
            const range = ranges[i];
            if (i > 0) pushProse(text.slice(cursor, range.start), { stripLeadingEnd: true, stripTrailingStart: true }, null, i);
            const body = text.slice(range.contentStart, range.contentEnd).trim();
            const ru = batchUsages?.[i] || null;
            const subRound = makeSubRound(i, ru, false);
            pushReasoningSlice(i === 0 ? 0 : clampReasoningBreak(i - 1), clampReasoningBreak(i), subRound);
            if (body) {
                const resultTs = batchEndedAt(i) ?? subRound?.startedAt ?? callStartedAt;
                emitBatchResults(body, i, subRound, ru, ranges.length === 1 ? allCalls : [], resultTs);
            }
            cursor = range.end;
        }
        const finalRound = ranges.length + 1;
        const finalSubRound = makeSubRound(ranges.length, finalRoundUsage, true);
        pushReasoningSlice(clampReasoningBreak(ranges.length - 1), rawReasoning.length, finalSubRound);
        pushProse(
            text.slice(cursor),
            { stripLeadingEnd: true, stripTrailingStart: false },
            { usage: finalRoundUsage, round: finalRoundUsage ? finalRound : null, subRound: finalSubRound },
            ranges.length
        );
        return rows;
    }
    // 有批次游标时严格按「第 i 轮思考 → 第 i 轮调用 → 第 i 轮结果」逐轮交错展开，并附带所属小轮分组信息
    const pushed = new Array(responseToolCalls.length).fill(false);
    const pushBatchCalls = (maxBatch, subRound) => {
        const pushedCalls = [];
        for (let k = 0; k < responseToolCalls.length; k++) {
            if (pushed[k] || batchIndices[k] > maxBatch) continue;
            pushed[k] = true;
            const key = `tool-call:${k}`;
            pushedCalls.push({ ...responseToolCalls[k], key });
            const ts = toolCallTimestamp(k, subRound?.startedAt ?? callStartedAt);
            rows.push({
                key,
                visualRole: 'tool-call',
                roleLabel: '工具调用',
                subRound,
                ...(ts !== undefined ? { timestamp: ts } : {}),
                message: { role: 'assistant', parts: [responseToolCalls[k]] }
            });
        }
        return pushedCalls;
    };
    for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i];
        const ru = batchUsages?.[i] || null;
        const subRound = makeSubRound(i, ru, false);
        pushReasoningSlice(i === 0 ? 0 : clampReasoningBreak(i - 1), clampReasoningBreak(i), subRound);
        if (i > 0) {
            pushProse(text.slice(cursor, range.start), { stripLeadingEnd: true, stripTrailingStart: true }, { usage: null, round: null, subRound }, i);
        }
        const batchCalls = pushBatchCalls(i, subRound);
        const body = text.slice(range.contentStart, range.contentEnd).trim();
        if (body) {
            const resultTs = batchEndedAt(i) ?? subRound?.startedAt ?? callStartedAt;
            emitBatchResults(body, i, subRound, ru, batchCalls, resultTs);
        }
        cursor = range.end;
    }
    const trailingProse = stripBatchBoundaryWrappers(text.slice(cursor), { stripLeadingEnd: true, stripTrailingStart: false });
    const trailingRound = ranges.length + 1;
    const trailingSubRound = makeSubRound(ranges.length, finalRoundUsage, Boolean(trailingProse));
    pushReasoningSlice(clampReasoningBreak(ranges.length - 1), rawReasoning.length, trailingSubRound);
    pushBatchCalls(Number.POSITIVE_INFINITY, trailingSubRound);
    textToolCalls.forEach((toolCall, j) => {
        const ts = toolCallTimestamp(responseToolCalls.length + j, trailingSubRound.startedAt ?? callStartedAt);
        rows.push({
            key: `tool-call:${responseToolCalls.length + j}`,
            visualRole: 'tool-call',
            roleLabel: '工具调用',
            subRound: trailingSubRound,
            ...(ts !== undefined ? { timestamp: ts } : {}),
            message: { role: 'assistant', parts: [toolCall] }
        });
    });
    if (trailingProse) {
        const ts = finiteTimestamp(timings?.proseStarts?.[ranges.length]) ?? callEndedAt ?? trailingSubRound.startedAt ?? callStartedAt;
        rows.push({
            key: proseCount === 0 ? 'message' : `message:${proseCount}`,
            visualRole: 'assistant',
            roleLabel: ROLE_LABELS.assistant,
            ...(finalRoundUsage ? { roundUsage: finalRoundUsage, roundNumber: trailingRound } : {}),
            subRound: trailingSubRound,
            ...(ts !== undefined ? { timestamp: ts } : {}),
            message: { role: 'assistant', parts: [{ kind: 'text', text: trailingProse }] }
        });
    }
    return rows;
}

// ------------------------------------------------------------------ 工具负载

function isErrorText(value) {
    return typeof value === 'object' && value !== null && value.type === 'error-text' && typeof value.value === 'string';
}

export function formatToolPayload(value) {
    if (typeof value === 'string') return value;
    if (isErrorText(value)) return value.value;
    if (value && typeof value === 'object' && typeof value.content === 'string') return value.content;
    if (value === undefined || value === null) return '—';
    try { return JSON.stringify(value, null, 2); } catch (_error) { return String(value); }
}

export const toolOutputs = message => (message.parts || []).flatMap(part => (part.kind === 'tool-result' ? [formatToolPayload(part.output)] : []));
export const toolCallInputs = message => (message.parts || []).flatMap(part => (part.kind === 'tool-call' ? [formatToolPayload(part.input)] : []));
export const toolHasError = message => (message.parts || []).some(part => (part.kind === 'tool-result' && isErrorText(part.output)) || (part.kind === 'tool-call' && isErrorText(part.input)));

export function toolMetadata(message) {
    const parts = (message.parts || []).filter(part => part.kind === 'tool-result' || part.kind === 'tool-call');
    const recordIds = [...new Set(parts.flatMap(part => (part.tcrId ? [part.tcrId] : [])))].join(', ');
    return {
        names: parts.flatMap(part => (part.toolName ? [part.toolName] : [])).join(', '),
        ids: parts.flatMap(part => (part.toolCallId ? [part.toolCallId.startsWith('call_') ? part.toolCallId.slice(5) : part.toolCallId] : [])).join(', '),
        ...(recordIds ? { recordIds } : {})
    };
}

/** 一条消息的可复制 / 可搜索正文。 */
export function messageContent(message) {
    if ((message.parts || []).some(part => part.kind === 'tool-result')) return toolOutputs(message).join('\n\n');
    if ((message.parts || []).some(part => part.kind === 'tool-call')) return toolCallInputs(message).join('\n\n');
    return (message.parts || []).map(part => (typeof part.text === 'string' ? part.text : part.kind === 'image' ? `[image${part.mediaType ? ` · ${part.mediaType}` : ''}]` : '')).filter(Boolean).join('\n\n');
}

export function visualRoleOf(message, override) {
    if (override) return override;
    if (message.parts?.some(part => part.kind === 'tool-result')) return 'tool-result';
    if (message.parts?.some(part => part.kind === 'tool-call')) return 'tool-call';
    return message.role === 'tool' ? 'tool-result' : message.role;
}

const compact = text => String(text || '').replace(/\s+/g, ' ').trim();

/** 折叠时显示的一行预览。 */
export function messagePreview(message) {
    if ((message.parts || []).some(part => part.kind === 'tool-result')) return compact(toolOutputs(message).join(' ')) || '—';
    if ((message.parts || []).some(part => part.kind === 'tool-call')) return compact(toolCallInputs(message).join(', ')) || '—';
    if (message.role === 'system') {
        const first = messageContent(message).split(/\r?\n/).map(line => line.trim()).find(Boolean);
        return first || '—';
    }
    return compact(messageContent(message)) || '—';
}

// ------------------------------------------------------------------ 时间线

const usesConversationDelta = record => {
    const kind = record?.source?.kind;
    return kind === undefined || kind === 'main' || kind === 'group';
};

function assistantToolCallInfo(message) {
    let hasToolCalls = false;
    const ids = new Set();
    for (const part of message?.parts || []) {
        if (part.kind !== 'tool-call') continue;
        hasToolCalls = true;
        if (part.toolCallId) ids.add(part.toolCallId);
    }
    return { hasToolCalls, ids };
}

function isHostedToolPlaceholder(message, activeToolIds) {
    if (message?.role !== 'tool' || !Array.isArray(message.parts) || message.parts.length === 0) return false;
    return message.parts.every(part => {
        if (part.kind !== 'tool-result') return false;
        if (activeToolIds?.size && part.toolCallId && !activeToolIds.has(part.toolCallId)) return false;
        const text = typeof part.output === 'string' ? part.output : '';
        return text.trim() === HOSTED_PLACEHOLDER_SUMMARY;
    });
}

const TRUNCATED_SUFFIX_RE = /\n…\[已截断 \d+ 个字符\]\s*$/;

function isHostedReceiptUser(message) {
    if (message?.role !== 'user') return false;
    if (!Array.isArray(message.parts) || message.parts.length === 0 || !message.parts.every(part => part?.kind === 'text')) {
        return false;
    }
    const text = partsText(message);
    if (!HOSTED_RECEIPT_USER_RE.test(text)) return false;
    const ranges = collectToolBatchRanges(text);
    if (ranges.length === 0) return false;
    if (ranges.some(range => !range.closed) && !TRUNCATED_SUFFIX_RE.test(text)) return false;
    return stripToolBatches(text).replace(ROLE_DIVIDE_WRAPPER_RE, '').trim() === '';
}

/**
 * 过滤掉切片里上一轮已经展示过的 assistant 消息及其随行托管工具历史回执：
 * - 旧版三件套：assistant(tool_calls) → tool("原始结果保留上下文摘要")… → user(VCP_TOOL_BATCH_START)
 * - 新版直出：  [assistant(正文可选)] → user(VCP_TOOL_BATCH_START)…
 */
function filterHostedIncrementalInputs(messages) {
    const out = [];
    let hostedIds = null;
    for (const message of messages) {
        if (message?.role === 'assistant') {
            const info = assistantToolCallInfo(message);
            hostedIds = info.hasToolCalls ? info.ids : null;
            continue;
        }
        if (hostedIds && isHostedToolPlaceholder(message, hostedIds)) {
            continue;
        }
        if (isHostedReceiptUser(message)) {
            hostedIds = null;
            continue;
        }
        hostedIds = null;
        out.push(message);
    }
    return out;
}

/**
 * 每条调用要展示的输入消息。主会话首条完整、后续只展示相对上一条新增的非 assistant 消息；
 * 标题生成等辅助请求完整展示。消息数变少（历史被截断 / 删除）时回退为完整展示。
 */
export function buildTimeline(records) {
    let previousCount = 0;
    const seenBaseKeys = new Map();
    return (records || []).map((record, index) => {
        const messages = record.request?.messages || [];
        let inputs = messages;
        if (usesConversationDelta(record)) {
            if (index === 0) inputs = messages;
            else if (messages.length > previousCount) inputs = filterHostedIncrementalInputs(messages.slice(previousCount));
            else if (messages.length < previousCount) inputs = filterHostedIncrementalInputs(messages);
            else inputs = [];
            previousCount = messages.length;
        }
        const inputMessages = inputs.flatMap(expandMessage);
        const baseKey = String(record.id || record.requestId || `anon-${record.startedAt ?? index}`);
        const occurrence = seenBaseKeys.get(baseKey) || 0;
        seenBaseKeys.set(baseKey, occurrence + 1);
        return {
            key: occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`,
            record,
            inputMessages,
            outputRows: buildOutputRows(record.response, { startedAt: record.startedAt, endedAt: record.endedAt })
        };
    });
}

export function summarizeRecords(records) {
    let totalTokens = 0;
    let estimated = false;
    const models = new Set();
    for (const record of records || []) {
        const usage = record.response?.usage;
        if (typeof usage?.totalTokens === 'number') {
            totalTokens += usage.totalTokens;
            if (usage.estimated) estimated = true;
        }
        const model = record.model?.modelId || record.response?.modelId;
        if (model) models.add(model);
    }
    return { totalTokens, estimated, models: [...models] };
}

// ------------------------------------------------------------------ 搜索

/** 折叠空白、转小写，并保留每个归一化字符对应的原文偏移，命中后能映射回原文。 */
function normalizeSearchText(source) {
    let text = '';
    const starts = [];
    const ends = [];
    let inWhitespace = false;
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (/\s/.test(character)) {
            if (!inWhitespace) {
                text += ' ';
                starts.push(index);
                ends.push(index + 1);
                inWhitespace = true;
            } else {
                ends[ends.length - 1] = index + 1;
            }
            continue;
        }
        inWhitespace = false;
        const lowered = character.toLocaleLowerCase();
        text += lowered;
        for (let offset = 0; offset < lowered.length; offset += 1) {
            starts.push(index);
            ends.push(index + 1);
        }
    }
    return { text, starts, ends };
}

export function normalizeQuery(query) {
    return normalizeSearchText(String(query || '')).text.trim();
}

export function findTextMatches(source, normalizedQuery) {
    const normalized = normalizeSearchText(String(source || ''));
    const matches = [];
    let searchStart = 0;
    while (normalizedQuery && searchStart < normalized.text.length) {
        const at = normalized.text.indexOf(normalizedQuery, searchStart);
        if (at === -1) break;
        const end = at + normalizedQuery.length;
        const sourceStart = normalized.starts[at] ?? 0;
        matches.push({ sourceStart, sourceEnd: normalized.ends[end - 1] ?? sourceStart });
        searchStart = end;
    }
    return matches;
}

/** 一行消息的搜索目标：正文、工具名、工具 ID 各一个。 */
function messageTargets(callKey, callIndex, expansionKey, message) {
    const metadata = toolMetadata(message);
    const content = messageContent(message);
    const base = { callKey, callIndex, expansionKey };
    return [
        ...(content ? [{ ...base, field: 'content', text: content }] : []),
        ...(metadata.names ? [{ ...base, field: 'tool-name', text: metadata.names }] : []),
        ...(metadata.ids ? [{ ...base, field: 'tool-id', text: metadata.ids }] : [])
    ];
}

export const inputRowKey = (item, index) => `${item.key}:input:${index}`;
export const outputRowKey = (item, row) => `${item.key}:output:${row.key}`;

export function buildSearchIndex(items, query) {
    const normalizedQuery = normalizeQuery(query);
    if (!normalizedQuery) return { query: '', matches: [] };
    const matches = [];
    items.forEach((item, callIndex) => {
        const targets = [
            ...item.inputMessages.flatMap((message, index) => messageTargets(item.key, callIndex, inputRowKey(item, index), message)),
            ...item.outputRows.flatMap(row => messageTargets(item.key, callIndex, outputRowKey(item, row), row.message))
        ];
        for (const target of targets) {
            findTextMatches(target.text, normalizedQuery).forEach(({ sourceStart, sourceEnd }, fieldMatchIndex) => {
                matches.push({ ...target, key: `${target.expansionKey}:${target.field}:${fieldMatchIndex}:${sourceStart}`, fieldMatchIndex, sourceStart, sourceEnd });
            });
        }
    });
    return { query: normalizedQuery, matches };
}
