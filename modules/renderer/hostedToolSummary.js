// modules/renderer/hostedToolSummary.js
import {
    TOOL_RESULT_END_MARKER,
    TOOL_RESULT_START_MARKER,
    collectToolResultRanges
} from './toolResultRegions.js';

export const HOSTED_TOOL_SUMMARY_START = '[本轮工具调用摘要:]';
export const HOSTED_TOOL_SUMMARY_END = '[本轮工具调用摘要结束]';

const SUMMARY_BLOCK_REGEX = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/g;

const ENTRY_STATUS_PATTERNS = [
    [/^(?:调用)?(?:拒绝|被拒)|^(?:denied|rejected|refused)$/iu, 'rejected', true],
    [/^(?:调用)?(?:失败|错误|异常)|^(?:error|failed)$/iu, 'failure', true],
    [/^(?:调用)?超时|^(?:timeout|timed\s*out)$/iu, 'timeout', true],
    [/^(?:调用)?(?:成功|完成)|^(?:已)?(?:成功|完成)|^(?:success|succeeded|ok)$/iu, 'success', false],
    [/^(?:调用)?(?:取消|中止)|^cancel(?:led|ed)?$/iu, 'cancelled', false],
    [/^(?:调用)?跳过|^skip(?:ped)?$/iu, 'skipped', false]
];

const ENTRY_SHAPE_REGEX = /^(.+?)\s+(调用(?:成功|失败|拒绝|超时|取消|跳过)|(?:已)?(?:成功|完成|失败|错误|异常|拒绝|被拒|超时|取消|中止|跳过)|success|succeeded|ok|failed|error|rejected|refused|denied|timeout|timed\s*out|cancel(?:led|ed)?|skipped)$/iu;

const RECORD_ID_TAIL_REGEX = /(?:[（(]\s*记录\s*ID\s*[:：]\s*([^)\s）]+)\s*[）)]|[,，]\s*记录\s*ID\s*[:：]\s*([^\s,，;；。]+))/iu;

export const HOSTED_TOOL_STATUS_LABELS = Object.freeze({
    success: '成功',
    failure: '失败',
    rejected: '拒绝',
    timeout: '超时',
    cancelled: '取消',
    skipped: '跳过',
    unknown: '未知'
});

export function getHostedToolStatusLabel(status) {
    return HOSTED_TOOL_STATUS_LABELS[status] || HOSTED_TOOL_STATUS_LABELS.unknown;
}

function normalizeToolName(name) {
    return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function classifyStatusText(statusText) {
    const clean = typeof statusText === 'string' ? statusText.trim() : '';
    for (const [pattern, status, isError] of ENTRY_STATUS_PATTERNS) {
        if (pattern.test(clean)) return { status, isError };
    }
    return { status: 'unknown', isError: false };
}

export function isVcpResultStatusSuccess(status) {
    const clean = typeof status === 'string'
        ? status.replace(/^[\s✅✔☑❌✖⚠!]+/u, '').trim()
        : '';
    if (!clean) return true;
    return /^(?:调用)?(?:success|succeeded|ok|成功|完成)/iu.test(clean);
}

export function parseHostedToolSummaryEntry(rawEntry) {
    const trimmed = typeof rawEntry === 'string'
        ? rawEntry.trim().replace(/[。．.]+$/u, '').trim()
        : '';
    if (!trimmed) return null;

    let working = trimmed;
    let tcrId;
    const idMatch = RECORD_ID_TAIL_REGEX.exec(working);
    if (idMatch) {
        tcrId = (idMatch[1] || idMatch[2] || '').trim() || undefined;
        working = `${working.slice(0, idMatch.index)} ${working.slice(idMatch.index + idMatch[0].length)}`.trim();
    }

    // 剥离附加在尾部的括号备注（如审批留言），保留核心「工具名 + 状态词」
    working = working.replace(/(?:\s*[（(][^()（）]*[）)])+\s*$/u, '').trim();

    const shape = ENTRY_SHAPE_REGEX.exec(working);
    if (!shape) return null;

    const toolName = shape[1].trim();
    const statusText = shape[2].trim();
    if (!toolName || !statusText) return null;

    const { status, isError } = classifyStatusText(statusText);
    return {
        toolName,
        status,
        statusText,
        isError,
        ...(tcrId ? { tcrId } : {}),
        rawEntry: trimmed
    };
}

export function parseHostedToolSummaryText(summaryContent) {
    if (typeof summaryContent !== 'string') return { entries: [], hasStructuredSummary: false };
    const chunks = summaryContent
        .split(/[；;。\r\n]+/u)
        .map(part => part.trim().replace(/[。．]+$/u, '').trim())
        .filter(Boolean);
    if (!chunks.length) return { entries: [], hasStructuredSummary: false };

    const entries = [];
    for (const chunk of chunks) {
        const parsed = parseHostedToolSummaryEntry(chunk);
        if (!parsed) {
            return { entries: [], hasStructuredSummary: false };
        }
        entries.push(parsed);
    }
    return { entries, hasStructuredSummary: entries.length > 0 };
}

function parseInlineToolResultBlock(block) {
    let body = block;
    if (body.startsWith(TOOL_RESULT_START_MARKER)) body = body.slice(TOOL_RESULT_START_MARKER.length);
    if (body.endsWith(TOOL_RESULT_END_MARKER)) body = body.slice(0, -TOOL_RESULT_END_MARKER.length);
    body = body.trim();
    const toolName = /工具名称:\s*([^\n]+)/u.exec(body)?.[1]?.trim() || '';
    const statusText = /执行状态:\s*([^\n]+)/u.exec(body)?.[1]?.trim() || '';
    const isError = statusText !== '' && !isVcpResultStatusSuccess(statusText);
    return {
        toolName,
        status: isError ? 'failure' : 'success',
        statusText: statusText || (isError ? '失败' : '成功'),
        isError,
        displayText: body,
        rawBlock: block.trim()
    };
}

export function parseHostedToolBatch(batchBody) {
    const rawText = typeof batchBody === 'string' ? batchBody : '';
    if (!rawText.trim()) {
        return { hasStructuredSummary: false, items: [], rawText };
    }

    const inlineRanges = collectToolResultRanges(rawText, []);
    const inlineBlocks = [];
    let outsideInlineText = '';
    let cursor = 0;

    for (const range of inlineRanges) {
        outsideInlineText += rawText.slice(cursor, range.start);
        inlineBlocks.push(parseInlineToolResultBlock(rawText.slice(range.start, range.end)));
        cursor = range.end;
    }
    outsideInlineText += rawText.slice(cursor);

    SUMMARY_BLOCK_REGEX.lastIndex = 0;
    const summaryEntries = [];
    let hasSummaryBlock = false;
    let validSummary = true;
    let match;

    while ((match = SUMMARY_BLOCK_REGEX.exec(outsideInlineText)) !== null) {
        hasSummaryBlock = true;
        const parsed = parseHostedToolSummaryText(match[1]);
        if (!parsed.hasStructuredSummary) {
            validSummary = false;
            break;
        }
        summaryEntries.push(...parsed.entries);
    }

    if (hasSummaryBlock && validSummary && summaryEntries.length > 0) {
        const consumedInline = new Array(inlineBlocks.length).fill(false);
        const items = summaryEntries.map(entry => {
            const targetKey = normalizeToolName(entry.toolName);
            const inlineIdx = inlineBlocks.findIndex((blk, idx) => !consumedInline[idx] && normalizeToolName(blk.toolName) === targetKey);
            let inlineBlock;
            if (inlineIdx !== -1) {
                consumedInline[inlineIdx] = true;
                inlineBlock = inlineBlocks[inlineIdx].rawBlock;
            }
            const displayText = inlineBlock ? `${entry.rawEntry}\n\n${inlineBlock}` : entry.rawEntry;
            return {
                kind: 'summary',
                toolName: entry.toolName,
                status: entry.status,
                statusText: entry.statusText,
                isError: entry.isError,
                ...(entry.tcrId ? { tcrId: entry.tcrId } : {}),
                ...(inlineBlock ? { inlineBlock } : {}),
                displayText
            };
        });

        // 未被摘要消费的独立详块（例如带 mark_history 且静默成功的 archery 调用）按原顺序补齐
        inlineBlocks.forEach((blk, idx) => {
            if (consumedInline[idx]) return;
            items.push({
                kind: 'inline-block',
                toolName: blk.toolName,
                status: blk.status,
                statusText: blk.statusText,
                isError: blk.isError,
                inlineBlock: blk.rawBlock,
                displayText: blk.displayText
            });
        });

        return { hasStructuredSummary: true, items, rawText };
    }

    // 无摘要块但存在多个 [[VCP调用结果信息汇总:...]] 详块（如全量直出模式）
    if (!hasSummaryBlock && inlineBlocks.length > 0 && !outsideInlineText.trim()) {
        const items = inlineBlocks.map(blk => ({
            kind: 'inline-block',
            toolName: blk.toolName,
            status: blk.status,
            statusText: blk.statusText,
            isError: blk.isError,
            inlineBlock: blk.rawBlock,
            displayText: blk.displayText
        }));
        return { hasStructuredSummary: true, items, rawText };
    }

    return { hasStructuredSummary: false, items: [], rawText };
}

export function extractHostedCallInfo(toolCall) {
    const rawName = typeof toolCall?.toolName === 'string' ? toolCall.toolName.trim() : '';
    if (!/^vcptools$/iu.test(rawName)) {
        return {
            realToolName: rawName,
            isArchery: false,
            isJev: /^jev$/iu.test(rawName)
        };
    }

    const input = toolCall?.input;
    if (input && typeof input === 'object') {
        const toolName = typeof input.tool_name === 'string' ? input.tool_name.trim() : '';
        const isJev = typeof input.JEV === 'string' && input.JEV.trim().length > 0;
        const isArchery = typeof input.archery === 'string' && input.archery.trim().toLowerCase() === 'no_reply';
        return {
            realToolName: toolName || (isJev ? 'JEV' : rawName),
            isArchery,
            isJev
        };
    }

    if (typeof input === 'string' && input.trim()) {
        try {
            const parsed = JSON.parse(input);
            if (parsed && typeof parsed === 'object') {
                const toolName = typeof parsed.tool_name === 'string' ? parsed.tool_name.trim() : '';
                const isJev = typeof parsed.JEV === 'string' && parsed.JEV.trim().length > 0;
                const isArchery = typeof parsed.archery === 'string' && parsed.archery.trim().toLowerCase() === 'no_reply';
                return {
                    realToolName: toolName || (isJev ? 'JEV' : rawName),
                    isArchery,
                    isJev
                };
            }
        } catch {
            // 超长入参被录盘截断或流式半成品 JSON 时，退回前缀正则提取
        }

        const toolNameMatch = /"tool_name"\s*:\s*"([^"\\]+)"/u.exec(input);
        const archeryMatch = /"archery"\s*:\s*"([^"\\]+)"/u.exec(input);
        const isJev = /"(?:JEV|jev)"\s*:\s*"/u.test(input);
        return {
            realToolName: toolNameMatch?.[1]?.trim() || (isJev ? 'JEV' : rawName),
            isArchery: archeryMatch?.[1]?.trim().toLowerCase() === 'no_reply',
            isJev
        };
    }

    return { realToolName: rawName, isArchery: false, isJev: false };
}

export function pairBatchToolResults(batchCalls, resultItems) {
    const items = Array.isArray(resultItems) ? resultItems : [];
    const calls = Array.isArray(batchCalls) ? batchCalls : [];
    if (!items.length || !calls.length) return items.map(() => null);

    const meta = calls.map(call => ({
        call,
        ...extractHostedCallInfo(call),
        matched: false
    }));

    // 数学不变量：每个普通调用必定进入摘要 1 次，静默成功的 archery 永不进摘要；
    // 因此同名摘要总数超过普通调用数的部分，才是在摘要头部前置排队的失败 archery 数量。
    const summaryCountByName = new Map();
    for (const item of items) {
        if (item.kind !== 'summary') continue;
        const key = normalizeToolName(item.toolName);
        if (!key) continue;
        summaryCountByName.set(key, (summaryCountByName.get(key) || 0) + 1);
    }
    const normalCountByName = new Map();
    for (const m of meta) {
        if (m.isArchery) continue;
        const key = normalizeToolName(m.realToolName);
        if (!key) continue;
        normalCountByName.set(key, (normalCountByName.get(key) || 0) + 1);
    }
    const failedArcheryQuotaByName = new Map();
    for (const [key, sumCount] of summaryCountByName.entries()) {
        const extra = sumCount - (normalCountByName.get(key) || 0);
        if (extra > 0) failedArcheryQuotaByName.set(key, extra);
    }

    return items.map(item => {
        const targetName = normalizeToolName(item.toolName);
        const allowArchery = Boolean(item.isError || item.kind === 'inline-block');

        let chosenIdx = -1;
        if (targetName) {
            const archeryQuota = failedArcheryQuotaByName.get(targetName) || 0;
            if (item.isError && item.kind === 'summary' && archeryQuota > 0) {
                chosenIdx = meta.findIndex(m => !m.matched && m.isArchery && normalizeToolName(m.realToolName) === targetName);
                if (chosenIdx !== -1) {
                    failedArcheryQuotaByName.set(targetName, archeryQuota - 1);
                }
            }
            if (chosenIdx === -1) {
                chosenIdx = meta.findIndex(m => !m.matched && normalizeToolName(m.realToolName) === targetName && !m.isArchery);
            }
            if (chosenIdx === -1 && allowArchery) {
                chosenIdx = meta.findIndex(m => !m.matched && normalizeToolName(m.realToolName) === targetName);
            }
        }

        if (chosenIdx !== -1) {
            meta[chosenIdx].matched = true;
            const chosen = meta[chosenIdx].call;
            return {
                ...(chosen.toolCallId ? { toolCallId: chosen.toolCallId } : {}),
                ...(chosen.key ? { pairedToolCallKey: chosen.key } : {}),
                matchMode: 'exact-name'
            };
        }

        // JEV 语义路由会在后端展开成具体工具名（如 VSearch），按未配对 JEV 调用兜底
        const jevIdx = meta.findIndex(m => !m.matched && m.isJev && (allowArchery || !m.isArchery));
        if (jevIdx !== -1) {
            meta[jevIdx].matched = true;
            const chosen = meta[jevIdx].call;
            return {
                ...(chosen.toolCallId ? { toolCallId: chosen.toolCallId } : {}),
                ...(chosen.key ? { pairedToolCallKey: chosen.key } : {}),
                matchMode: 'jev-fallback'
            };
        }

        return null;
    });
}
