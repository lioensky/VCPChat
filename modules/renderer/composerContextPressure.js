import { createPressureReports, renderInputSources } from './contextPressureReport.js';
/**
 * 聊天输入栏「动态上下文压力」图标与详情浮卡控制器。
 *
 * 计量口径与 VCPChat 发送前压缩判断 100% 同源：
 * - 复用 `measureContextTokens`（优先锚定最近一条 assistant 的上游实报 usage，再叠加之后增量与本地估算）；
 * - 对齐 `shouldCompactContext` 的 `limit * 0.85` 自动压缩触发阈值与 `enableContextCompaction` 开关；
 * - 实时叠加当前话题的流式增长文本/工具调用与未发送草稿/附件估算。
 */

import {
    estimateTextTokens,
    measureContextTokens,
} from '../chat/contextCompactionService.js';
import {
    effectiveContextHistory,
    isContextCheckpoint,
} from '../chat/contextCompactionState.js';
import { createReplyTokenReader } from '../chat/replyTokenEstimate.js';
import { warnStreamFactsFallback } from '../chat/streamFactsFallback.js';
import { normalizeStreamChunk } from '../chat/contentRuntime.js';
import { stripHiddenToolResults, TOOL_RESULT_START_MARKER } from './toolResultRegions.js';
import { normalizeAgentContextWindowSize, selectAgentContextHistory } from '../chat/chatContextPipeline.js';

/** 宽松地找隐藏标记，写法见 isToolResultHidden；多认几处只是多算一次全文。 */
const MAYBE_HIDDEN_RESULT = /HIDDEN|注入上下文|上下文注入|上下文状态|Context:/i;
export const PRESSURE_RING_RADIUS = 8;
export const PRESSURE_RING_CIRCUMFERENCE = 2 * Math.PI * PRESSURE_RING_RADIUS;
export const AUTO_COMPACT_RATIO = 0.85;
export const REMIND_RATIO = 0.65;

const IMAGE_TOKEN_ESTIMATE = 765;
const IMAGE_ATTACHMENT_RE = /^image\//i;
const FAST_DRAFT_ESTIMATE_THRESHOLD = 200_000;

const LEVEL_META = Object.freeze({
    idle: Object.freeze({ label: '待命', shortLabel: '空闲' }),
    cool: Object.freeze({ label: '健康', shortLabel: '充裕' }),
    warm: Object.freeze({ label: '黄灯注意', shortLabel: '注意' }),
    high: Object.freeze({ label: '高压预警', shortLabel: '高压' }),
    critical: Object.freeze({ label: '临近上限', shortLabel: '临界' }),
    unbounded: Object.freeze({ label: '未设上限', shortLabel: '无上限' }),
});

/**
 * 将 token 数量格式化为紧凑易读字符串（如 `842`、`12.4K`、`370K`、`1M`）。
 */
export function formatTokenCount(tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n < 1000) return String(Math.round(n));
    if (n < 100_000) {
        return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    }
    if (n < 1_000_000) {
        return `${Math.round(n / 1000)}K`;
    }
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/**
 * 将 0..N 比例格式化为百分比文本。
 */
export function formatPressurePercent(ratio, { precise = false } = {}) {
    const n = Number(ratio);
    if (!Number.isFinite(n) || n <= 0) return '0%';
    const pct = n * 100;
    if (pct > 0 && pct < 1) return precise ? `${pct.toFixed(1)}%` : '<1%';
    if (precise && pct < 100) {
        return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
    }
    return `${Math.round(pct)}%`;
}

/**
 * 估算输入框当前未发送草稿与待发附件的 token 增量。
 */
export function estimateDraftTokens({ text = '', attachments = [] } = {}) {
    let tokens = 0;
    const raw = typeof text === 'string' ? stripHiddenToolResults(text) : '';
    if (raw.length > 0) {
        if (raw.length > FAST_DRAFT_ESTIMATE_THRESHOLD) {
            tokens += Math.ceil((raw.length * 1.35) / 3);
        } else {
            tokens += estimateTextTokens(raw);
        }
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
        for (const attachment of attachments) {
            if (!attachment || typeof attachment !== 'object') continue;
            const data = attachment._fileManagerData || attachment;
            if (attachment.hiddenInContext === true || data?.hiddenInContext === true) continue;
            const name = attachment.name || attachment.originalName || attachment.file?.name
                || data.name || data.originalName || '';
            const mimeType = data.type || attachment.type || attachment.file?.type || data.fileType || '';
            const extracted = data.extractedText || attachment.extractedText || '';
            if (name || extracted) {
                const combined = `${name}${extracted}`;
                tokens += combined.length > FAST_DRAFT_ESTIMATE_THRESHOLD
                    ? Math.ceil((combined.length * 1.35) / 3)
                    : estimateTextTokens(combined);
            }
            const frames = Array.isArray(data.imageFrames) && data.imageFrames.length > 0
                ? data.imageFrames
                : attachment.imageFrames;
            if (Array.isArray(frames) && frames.length > 0) {
                tokens += frames.length * IMAGE_TOKEN_ESTIMATE;
            } else if (IMAGE_ATTACHMENT_RE.test(String(mimeType))) {
                tokens += IMAGE_TOKEN_ESTIMATE;
            }
        }
    }
    return tokens;
}

/**
 * 计算无上限模式下的柔和视觉填充比（对数软曲线，参考点 128K，上限封顶 0.86）。
 */
function unboundedFillRatio(tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return 0;
    const ratio = Math.log10(1 + tokens / 2000) / Math.log10(1 + 128_000 / 2000);
    return Math.max(0.06, Math.min(0.86, ratio));
}

/**
 * 依据真实窗口占比与自动压缩线判定压力等级。
 */
export function resolvePressureLevel({
    hasConversation = false,
    totalTokens = 0,
    limit = null,
    remindTokens = null,
    autoCompactTokens = null,
    compactionEnabled = true,
} = {}) {
    if (!hasConversation) return 'idle';
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) {
        return limit ? 'cool' : 'idle';
    }
    if (!Number.isFinite(limit) || limit <= 0) {
        return 'unbounded';
    }
    const windowRatio = totalTokens / limit;
    const effectiveAuto = Number.isFinite(autoCompactTokens) && autoCompactTokens > 0
        ? autoCompactTokens
        : Math.floor(limit * AUTO_COMPACT_RATIO);
    const effectiveRemind = Number.isFinite(remindTokens) && remindTokens > 0
        ? remindTokens
        : Math.floor(limit * REMIND_RATIO);

    if (windowRatio >= 0.88 || totalTokens >= limit) {
        return 'critical';
    }
    if (
        windowRatio >= 0.72
        || (compactionEnabled && totalTokens >= effectiveAuto)
    ) {
        return 'high';
    }
    if (windowRatio >= 0.50 || totalTokens >= effectiveRemind) {
        return 'warm';
    }
    return 'cool';
}

function matchesLiveConversation(stream, item, topicId) {
    return Boolean(stream && stream.active !== false && item?.id && topicId
        && stream.itemId === item.id && stream.topicId === topicId
        && (!stream.itemType || stream.itemType === item.type));
}

function resolveReportFixedTokens(report, baseTokens, { liveMatchesScope, effective, measured }) {
    if (!report) return { fixedTokens: Math.max(0, Number(measured?.fixed) || 0), fixedKnown: true };
    const cpSystem = report.checkpoint?.tokenParts?.system;
    if (report.estimated) {
        return Number.isSafeInteger(cpSystem)
            ? { fixedTokens: Math.min(baseTokens, cpSystem), fixedKnown: true }
            : { fixedTokens: 0, fixedKnown: false };
    }
    const auditItems = report.audit?.items;
    if (Array.isArray(auditItems) && auditItems.length > 0) {
        let systemEst = 0;
        let hasSystem = false;
        let auditSum = 0;
        for (const item of auditItems) {
            if (Number.isSafeInteger(item?.tokensEstimate) && item.tokensEstimate >= 0) {
                auditSum += item.tokensEstimate;
                if (item.kind === 'system') {
                    systemEst += item.tokensEstimate;
                    hasSystem = true;
                }
            }
        }
        if (hasSystem) {
            const inputTotal = report.input ?? report.total;
            const scale = Math.max(auditSum, inputTotal, 1);
            return { fixedTokens: Math.min(baseTokens, Math.round((systemEst / scale) * inputTotal)), fixedKnown: true };
        }
    }
    if (Number.isSafeInteger(cpSystem)) {
        return { fixedTokens: Math.min(baseTokens, cpSystem), fixedKnown: true };
    }
    const lastMsg = !liveMatchesScope ? effective?.at(-1) : null;
    if (lastMsg?.id === report.messageId && measured?.source === 'provider_usage'
        && lastMsg?.contextUsage?.inputTokens === report.input) {
        return { fixedTokens: Math.min(baseTokens, Math.max(0, Number(measured.fixed) || 0)), fixedKnown: true };
    }
    return { fixedTokens: 0, fixedKnown: false };
}

/**
 * 构建当前会话的完整上下文压力快照（纯函数，无副作用）。
 */
export function computeContextPressureSnapshot({
    selectedItem = null,
    topicId = null,
    history = [],
    settings = {},
    liveStream = null,
    report = null,
    draft = null,
    isCompacting = false,
    compactionBlockReason = '',
} = {}) {
    const itemId = selectedItem?.id ?? null;
    const itemType = selectedItem?.type ?? null;
    const hasConversation = Boolean(itemId && topicId && (itemType === 'agent' || itemType === 'group'));
    const compactionEnabled = Boolean(settings?.enableContextCompaction);

    if (!hasConversation) {
        return {
            hasConversation: false,
            itemId: null,
            itemType: null,
            topicId: null,
            level: 'idle',
            levelLabel: LEVEL_META.idle.label,
            badgeText: '--',
            totalTokens: 0,
            baseTokens: 0,
            fixedTokens: 0,
            fixedKnown: false,
            historyTokens: 0,
            draftTokens: 0,
            liveStreamTokens: 0,
            limit: null,
            windowRatio: null,
            fillRatio: 0,
            remindTokens: null,
            autoCompactTokens: null,
            source: 'estimate',
            compactionEnabled,
            isCompacting: Boolean(isCompacting),
            isStreaming: false,
            checkpointCount: 0,
            messageCount: 0,
            effectiveMessageCount: 0,
            canCompact: false,
            compactDisabledReason: '请先打开一个单聊话题',
        };
    }

    const config = selectedItem?.config && typeof selectedItem.config === 'object'
        ? selectedItem.config
        : (selectedItem || {});
    const rawHistory = Array.isArray(history) ? history : [];

    let checkpointCount = 0;
    for (const msg of rawHistory) {
        if (isContextCheckpoint(msg)) checkpointCount++;
    }

    const liveMatchesScope = matchesLiveConversation(liveStream, selectedItem, topicId);

    // 已有增量算好的数时，生成中的回复只占位，数在最后加上。
    const knownTokens = liveMatchesScope ? liveStream.tokens : undefined;
    const liveMessage = liveMatchesScope ? {
        id: liveStream.messageId || '__live_stream__',
        role: 'assistant',
        content: knownTokens === undefined && typeof liveStream.text === 'string' ? liveStream.text : '',
        ...(knownTokens === undefined && Array.isArray(liveStream.tool_calls) && liveStream.tool_calls.length > 0
            ? { tool_calls: liveStream.tool_calls }
            : {}),
    } : null;
    const workingHistory = liveMatchesScope
        ? [...rawHistory.filter(msg => !liveStream.messageId || msg?.id !== liveStream.messageId), liveMessage]
        : rawHistory;

    const systemPrompt = itemType === 'agent' ? String(config.systemPrompt || '') : '';
    const windowSize = itemType === 'agent'
        ? normalizeAgentContextWindowSize(config.contextMessageWindowSize)
        : 0;

    const effective = effectiveContextHistory(workingHistory);
    const hasPendingDraft = Boolean(draft?.text?.trim?.() || draft?.attachments?.length);
    // The draft takes a slot in the outbound window. Its tokens are estimated
    // separately below, so only reserve its position here.
    const pendingSlot = { role: 'user', content: '' };
    const retained = windowSize > 0
        ? selectAgentContextHistory(hasPendingDraft ? [...effective, pendingSlot] : effective, config)
        : effective;
    const effectiveCount = retained.length - Number(retained.includes(pendingSlot));
    // A windowed request never uses a whole-topic provider usage anchor,
    // including when the current history happens to fit in the window.
    const measured = measureContextTokens(windowSize > 0
        ? retained.map(({ contextUsage, ...entry }) => entry)
        : retained, systemPrompt);
    if (knownTokens !== undefined && retained.includes(liveMessage)) measured.total += knownTokens;

    const liveStreamTokens = knownTokens !== undefined ? knownTokens : liveMatchesScope
        ? estimateTextTokens(typeof liveStream.text === 'string' ? liveStream.text : '')
            + (Array.isArray(liveStream.tool_calls) && liveStream.tool_calls.length > 0
                ? estimateTextTokens(JSON.stringify(liveStream.tool_calls))
                : 0)
        : 0;

    const draftTokens = draft ? estimateDraftTokens(draft) : 0;
    const current = itemType === 'agent' && !windowSize && report &&
        (liveMatchesScope ? liveStream.messageId : effective.at(-1)?.id) === report.messageId ? report : null;
    const increment = liveMatchesScope && current ? Math.max(0, liveStreamTokens - (current.offset || 0)) : 0;
    const baseTokens = current ? current.total + increment : Math.max(0, Number(measured?.total) || 0);
    const { fixedTokens, fixedKnown } = resolveReportFixedTokens(current, baseTokens, { liveMatchesScope, effective, measured });
    const historyTokens = Math.max(0, baseTokens - fixedTokens);
    const totalTokens = baseTokens + draftTokens;
    const source = current?.estimated ? 'checkpoint' : current || measured?.source === 'provider_usage' ? 'provider_usage' : 'estimate';

    const rawLimit = Number(config.contextTokenLimit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : null;

    const remindTokens = limit !== null ? Math.floor(limit * REMIND_RATIO) : null;
    const autoCompactTokens = limit !== null ? Math.floor(limit * AUTO_COMPACT_RATIO) : null;
    const level = resolvePressureLevel({
        hasConversation,
        totalTokens,
        limit,
        remindTokens,
        autoCompactTokens,
        compactionEnabled,
    });
    const windowRatio = limit !== null ? totalTokens / limit : null;
    const fillRatio = limit !== null
        ? Math.max(0, Math.min(1, windowRatio))
        : unboundedFillRatio(totalTokens);

    const badgeText = isCompacting
        ? '压缩'
        : (windowRatio !== null
            ? formatPressurePercent(windowRatio)
            : (totalTokens > 0 ? formatTokenCount(totalTokens) : '0'));

    // Manual compaction operates on stored history, not the preview window.
    const compactableHistory = liveMatchesScope ? effectiveContextHistory(rawHistory) : effective;
    const singleCheckpointOnly = compactableHistory.length === 1 && isContextCheckpoint(compactableHistory[0]);

    let compactDisabledReason = '';
    if (itemType !== 'agent') {
        compactDisabledReason = '当前为群聊，手动压缩仅支持单聊话题';
    } else if (!compactionEnabled) {
        compactDisabledReason = '请先在设置中开启上下文智能压缩';
    } else if (isCompacting) {
        compactDisabledReason = '正在压缩当前会话上下文…';
    } else if (compactionBlockReason || liveMatchesScope) {
        compactDisabledReason = compactionBlockReason || '请等待当前回复结束后再压缩';
    } else if (!compactableHistory.length || singleCheckpointOnly) {
        compactDisabledReason = '暂无可压缩的有效历史消息';
    }

    return {
        hasConversation,
        itemId,
        itemType,
        topicId,
        level,
        levelLabel: isCompacting ? '压缩中' : (LEVEL_META[level]?.label || '待命'),
        badgeText,
        totalTokens,
        baseTokens,
        fixedTokens,
        fixedKnown,
        historyTokens,
        draftTokens,
        report: current,
        liveStreamTokens: current ? increment : liveStreamTokens,
        limit,
        windowRatio,
        fillRatio,
        remindTokens,
        autoCompactTokens,
        source,
        compactionEnabled,
        isCompacting: Boolean(isCompacting),
        isStreaming: liveMatchesScope,
        checkpointCount,
        messageCount: rawHistory.length,
        effectiveMessageCount: effectiveCount,
        canCompact: compactDisabledReason === '',
        compactDisabledReason,
    };
}

function buildButtonSummary(snapshot) {
    if (!snapshot.hasConversation) {
        return '上下文压力：未选择对话（点击查看详情）';
    }
    const sourceText = snapshot.source === 'checkpoint' ? '存档后估算'
        : snapshot.source === 'provider_usage' ? '上游实报' : '本地估算';
    const compactState = snapshot.isCompacting
        ? ' · 正在压缩'
        : (!snapshot.compactionEnabled ? ' · 压缩已关闭' : '');
    if (snapshot.limit !== null) {
        const pct = formatPressurePercent(snapshot.windowRatio, { precise: true });
        return `上下文压力 ${pct}（${snapshot.levelLabel}）· ${formatTokenCount(snapshot.totalTokens)} / ${formatTokenCount(snapshot.limit)} tokens（${sourceText}${compactState}）· 点击查看详情`;
    }
    return `当前上下文约 ${formatTokenCount(snapshot.totalTokens)} tokens（未设上限 · ${sourceText}${compactState}）· 点击查看详情`;
}

function createPopoverDom(doc) {
    const root = doc.createElement('div');
    root.className = 'vcp-context-pressure-popover';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '上下文压力详情');
    root.hidden = true;

    const header = doc.createElement('div');
    header.className = 'vcp-pressure-popover-header';
    const title = doc.createElement('span');
    title.className = 'vcp-pressure-popover-title';
    title.textContent = '上下文压力';
    const pill = doc.createElement('span');
    pill.className = 'vcp-pressure-status-pill';
    header.append(title, pill);

    const headline = doc.createElement('div');
    headline.className = 'vcp-pressure-headline';
    const tokensEl = doc.createElement('span');
    tokensEl.className = 'vcp-pressure-tokens';
    const percentEl = doc.createElement('span');
    percentEl.className = 'vcp-pressure-percent';
    headline.append(tokensEl, percentEl);

    const barTrack = doc.createElement('div');
    barTrack.className = 'vcp-pressure-bar-track';
    const barFill = doc.createElement('div');
    barFill.className = 'vcp-pressure-bar-fill';
    const remindTick = doc.createElement('span');
    remindTick.className = 'vcp-pressure-bar-tick is-remind';
    remindTick.hidden = true;
    const autoTick = doc.createElement('span');
    autoTick.className = 'vcp-pressure-bar-tick is-auto';
    autoTick.hidden = true;
    barTrack.append(barFill, remindTick, autoTick);

    const grid = doc.createElement('div');
    grid.className = 'vcp-pressure-metrics-grid';
    const makeCell = (labelText) => {
        const cell = doc.createElement('div');
        cell.className = 'vcp-pressure-metric-cell';
        const label = doc.createElement('span');
        label.className = 'vcp-pressure-metric-label';
        label.textContent = labelText;
        const value = doc.createElement('span');
        value.className = 'vcp-pressure-metric-value';
        cell.append(label, value);
        grid.appendChild(cell);
        return value;
    };
    const sourceVal = makeCell('计量口径');
    const fixedVal = makeCell('固定底噪');
    const historyVal = makeCell('有效历史');
    const thresholdVal = makeCell('自动压缩线');

    const extraNote = doc.createElement('div');
    extraNote.className = 'vcp-pressure-extra-note';
    extraNote.hidden = true;

    const actions = doc.createElement('div');
    actions.className = 'vcp-pressure-popover-actions';
    const compactBtn = doc.createElement('button');
    compactBtn.type = 'button';
    compactBtn.className = 'vcp-pressure-action-btn is-primary';
    compactBtn.textContent = '立即压缩';
    const refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'vcp-pressure-action-btn';
    refreshBtn.textContent = '刷新';
    actions.append(compactBtn, refreshBtn);

    const sources = doc.createElement('div');
    sources.className = 'vcp-pressure-sources';
    const segments = doc.createElement('div');
    segments.className = 'vcp-pressure-segments';
    const budget = doc.createElement('div');
    budget.className = 'vcp-pressure-budget';
    root.append(header, headline, barTrack, budget, segments, sources, grid, extraNote, actions);
    return {
        root, sources, segments, budget,
        pill,
        tokensEl,
        percentEl,
        barFill,
        remindTick,
        autoTick,
        sourceVal,
        fixedVal,
        historyVal,
        thresholdVal,
        extraNote,
        compactBtn,
        refreshBtn,
    };
}

/**
 * 在聊天输入栏挂载动态上下文压力图标与详情浮卡。
 */
export function mountComposerContextPressure({
    button,
    composerCard = null,
    input = null,
    getSelectedItem,
    getTopicId,
    getHistory,
    getSettings,
    getAttachments = () => [],
    isCompactionBusy = () => false,
    getCompactionBlockReason = () => '',
    onCompact = null,
    watchConversationCurrent = null,
    followConversationSelection = null,
    onExternalSettingsUpdated = null,
    settingsEvents = typeof window !== 'undefined' ? window : null,
    notify = () => {},
    debounceMs = 180,
    streamThrottleMs = 240,
    createReplyReader = createReplyTokenReader,
} = {}) {
    if (!button) {
        return {
            refresh() {},
            setLiveStream() {},
            clearLiveStream() {},
            acceptPressureEvent() {},
            setCompacting() {},
            getSnapshot() { return null; },
            dispose() {},
        };
    }

    const doc = button.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
    const hostCard = composerCard || button.closest?.('.chat-input-card') || button.parentElement;

    const ringProgressEl = button.querySelector?.('.vcp-pressure-ring-progress') || null;
    const badgeEl = button.querySelector?.('.vcp-pressure-badge') || null;

    if (ringProgressEl) {
        ringProgressEl.setAttribute('stroke-dasharray', PRESSURE_RING_CIRCUMFERENCE.toFixed(2));
    }

    const popover = doc && hostCard ? createPopoverDom(doc) : null;
    if (popover && hostCard) {
        hostCard.appendChild(popover.root);
    }

    let disposed = false;
    let popoverOpen = false;
    const liveStreams = new Map();
    const observedChunks = new Map();
    const reports = createPressureReports(win);
    let forcedCompacting = false;
    let manualCompactRunning = false;
    let draftTimer = null;
    let streamTimer = null;
    let lastStreamRenderAt = 0;
    let currentSnapshot = null;

    const readDraft = () => ({
        text: typeof input?.value === 'string' ? input.value : '',
        attachments: typeof getAttachments === 'function' ? (getAttachments() || []) : [],
    });

    const renderPopover = (snapshot) => {
        if (!popover) return;
        popover.root.dataset.pressureLevel = snapshot.level;
        popover.root.dataset.compacting = String(snapshot.isCompacting);
        popover.pill.textContent = snapshot.levelLabel;
        renderInputSources(popover.sources, popover.segments, snapshot.report, formatTokenCount);
        const cp = snapshot.report?.checkpoint;
        const local = snapshot.compactionEnabled && snapshot.autoCompactTokens;
        const remaining = line => formatTokenCount(Math.max(0, line - snapshot.totalTokens));
        popover.budget.textContent = [
            local && `距本地自动压缩 ${remaining(local)}`,
            cp && `存档已生效 ${formatTokenCount(cp.tokensBefore)} → ${formatTokenCount(cp.tokensAfter)}`,
            cp?.triggerTokens && `服务端触发线 ${formatTokenCount(cp.triggerTokens)}（余 ${remaining(cp.triggerTokens)}）`,
            cp?.waitTokens && `等待线 ${formatTokenCount(cp.waitTokens)}`,
        ].filter(Boolean).join(' · ');

        if (!snapshot.hasConversation) {
            popover.tokensEl.textContent = '未选择会话';
            popover.percentEl.textContent = '--';
            popover.barFill.style.width = '0%';
            popover.remindTick.hidden = true;
            popover.autoTick.hidden = true;
            popover.sourceVal.textContent = '--';
            popover.fixedVal.textContent = '--';
            popover.historyVal.textContent = '--';
            popover.thresholdVal.textContent = '--';
            popover.extraNote.hidden = true;
            popover.compactBtn.disabled = true;
            popover.compactBtn.title = snapshot.compactDisabledReason;
            popover.compactBtn.textContent = '立即压缩';
            return;
        }

        if (snapshot.limit !== null) {
            popover.tokensEl.textContent = `${formatTokenCount(snapshot.totalTokens)} / ${formatTokenCount(snapshot.limit)}`;
            popover.percentEl.textContent = formatPressurePercent(snapshot.windowRatio, { precise: true });
            popover.barFill.style.width = `${(snapshot.fillRatio * 100).toFixed(1)}%`;

            const remindPct = snapshot.remindTokens !== null
                ? Math.max(0, Math.min(100, (snapshot.remindTokens / snapshot.limit) * 100))
                : null;
            if (remindPct !== null && remindPct > 0 && remindPct < 100) {
                popover.remindTick.hidden = false;
                popover.remindTick.style.left = `${remindPct.toFixed(1)}%`;
                popover.remindTick.title = `提醒线 ${formatTokenCount(snapshot.remindTokens)}`;
            } else {
                popover.remindTick.hidden = true;
            }

            const autoPct = snapshot.autoCompactTokens !== null
                ? Math.max(0, Math.min(100, (snapshot.autoCompactTokens / snapshot.limit) * 100))
                : null;
            if (autoPct !== null && autoPct > 0 && autoPct <= 100) {
                popover.autoTick.hidden = false;
                popover.autoTick.style.left = `${autoPct.toFixed(1)}%`;
                popover.autoTick.title = `自动压缩线 ${formatTokenCount(snapshot.autoCompactTokens)}`;
            } else {
                popover.autoTick.hidden = true;
            }

        } else {
            popover.tokensEl.textContent = `${formatTokenCount(snapshot.totalTokens)} tokens`;
            popover.percentEl.textContent = snapshot.itemType === 'group' ? '群聊' : '无上限';
            popover.barFill.style.width = `${(snapshot.fillRatio * 100).toFixed(1)}%`;
            popover.remindTick.hidden = true;
            popover.autoTick.hidden = true;
        }

        popover.sourceVal.textContent = snapshot.source === 'checkpoint' ? '存档后估算'
            : snapshot.source === 'provider_usage' ? '上游实报锚定' : '本地算法估算';
        const cpHint = snapshot.checkpointCount > 0 ? ` · ${snapshot.checkpointCount} 压缩点` : '';
        if (snapshot.report && !snapshot.fixedKnown) {
            popover.fixedVal.textContent = '未单独计量';
            popover.historyVal.textContent = `${formatTokenCount(snapshot.historyTokens)} (含底噪 · ${snapshot.effectiveMessageCount}条${cpHint})`;
        } else {
            popover.fixedVal.textContent = `${formatTokenCount(snapshot.fixedTokens)} tokens`;
            popover.historyVal.textContent = `${formatTokenCount(snapshot.historyTokens)} (${snapshot.effectiveMessageCount}条${cpHint})`;
        }
        if (!snapshot.compactionEnabled) {
            popover.thresholdVal.textContent = '已关闭';
        } else if (snapshot.autoCompactTokens !== null) {
            popover.thresholdVal.textContent = formatTokenCount(snapshot.autoCompactTokens);
        } else {
            popover.thresholdVal.textContent = '未设置上限';
        }

        const notes = [];
        if (snapshot.isStreaming) {
            notes.push(snapshot.liveStreamTokens ? `流式生成中（本轮约 +${formatTokenCount(snapshot.liveStreamTokens)}）` : '流式生成中');
        }
        if (snapshot.draftTokens > 0) {
            notes.push(`含输入框草稿/附件 +${formatTokenCount(snapshot.draftTokens)}`);
        }
        if (snapshot.limit === null && snapshot.itemType === 'agent') {
            notes.push('可在右侧 Agent 设置填写「上下文Token上限」以启用百分比预警');
        }
        if (notes.length > 0) {
            popover.extraNote.textContent = notes.join(' · ');
            popover.extraNote.hidden = false;
        } else {
            popover.extraNote.hidden = true;
        }

        const busy = snapshot.isCompacting || manualCompactRunning;
        popover.compactBtn.textContent = busy ? '压缩中…' : '立即压缩';
        popover.compactBtn.disabled = busy || !snapshot.canCompact || typeof onCompact !== 'function';
        popover.compactBtn.title = snapshot.canCompact
            ? '立即压缩当前会话上下文'
            : snapshot.compactDisabledReason;
    };

    /** 返回 undefined 时照旧重算全文：可能含隐藏的工具结果（不计入上下文），或增量出过错。 */
    const readReplyTokens = stream => {
        const { read } = stream;
        if (read.failed || (stream.text?.includes(TOOL_RESULT_START_MARKER) && MAYBE_HIDDEN_RESULT.test(stream.text))) return undefined;
        try {
            read.tokens ??= createReplyReader();
            return read.tokens(stream.text || '', stream.tool_calls);
        } catch (error) {
            read.failed = true;
            warnStreamFactsFallback('上下文压力计', error);
            return undefined;
        }
    };

    const render = () => {
        if (disposed) return null;
        const settings = getSettings?.() || {};
        button.hidden = settings.showComposerContextPressure === false;
        if (button.hidden) {
            setPopoverOpen(false);
            clearTimeout(draftTimer);
            clearTimeout(streamTimer);
            draftTimer = null;
            streamTimer = null;
            currentSnapshot = null;
            return null;
        }
        const busy = forcedCompacting || manualCompactRunning || Boolean(isCompactionBusy?.());
        const selectedItem = getSelectedItem?.() || null;
        const topicId = getTopicId?.() ?? null;
        let liveStream = null;
        for (const stream of liveStreams.values()) {
            if (matchesLiveConversation(stream, selectedItem, topicId)) liveStream = stream;
        }
        if (liveStream && settings.contextPressureStreamFacts !== false) {
            liveStream = { ...liveStream, tokens: readReplyTokens(liveStream) };
        }
        const snapshot = computeContextPressureSnapshot({
            selectedItem,
            topicId,
            history: getHistory?.() || [],
            report: selectedItem?.type === 'agent' && topicId ? reports.get(selectedItem.id, topicId) : null,
            settings,
            liveStream,
            draft: readDraft(),
            isCompacting: busy,
            compactionBlockReason: getCompactionBlockReason?.(),
        });
        currentSnapshot = snapshot;

        button.dataset.pressureLevel = snapshot.level;
        button.dataset.compacting = String(snapshot.isCompacting);
        button.dataset.streaming = String(snapshot.isStreaming);
        button.dataset.compactionEnabled = String(snapshot.compactionEnabled);
        button.dataset.pressureSource = snapshot.source;

        if (ringProgressEl) {
            const dashOffset = snapshot.isCompacting
                ? PRESSURE_RING_CIRCUMFERENCE * 0.65
                : PRESSURE_RING_CIRCUMFERENCE * (1 - snapshot.fillRatio);
            const dashOffsetText = dashOffset.toFixed(2);
            ringProgressEl.setAttribute('stroke-dashoffset', dashOffsetText);
            ringProgressEl.style.strokeDashoffset = dashOffsetText;
        }
        if (badgeEl) {
            badgeEl.textContent = snapshot.badgeText;
        }

        const summary = buildButtonSummary(snapshot);
        button.title = summary;
        button.setAttribute('aria-label', summary);

        if (popoverOpen) {
            renderPopover(snapshot);
        }
        return snapshot;
    };

    const positionPopover = () => {
        if (!popover || !hostCard) return;
        const cardRect = hostCard.getBoundingClientRect?.();
        const btnRect = button.getBoundingClientRect?.();
        if (!cardRect || !btnRect || cardRect.width <= 0) return;
        const popWidth = Math.min(296, Math.max(220, cardRect.width - 16));
        const rawLeft = btnRect.left - cardRect.left;
        const clampedLeft = Math.max(8, Math.min(rawLeft, Math.max(8, cardRect.width - popWidth - 8)));
        popover.root.style.left = `${Math.round(clampedLeft)}px`;
        popover.root.style.width = `${Math.round(popWidth)}px`;
        if (cardRect.top > 0) popover.root.style.maxHeight = `${Math.max(80, cardRect.top - 22)}px`;
    };

    const setPopoverOpen = (nextOpen) => {
        if (!popover) return;
        const open = Boolean(nextOpen);
        if (popoverOpen === open || (open && button.hidden)) return;
        popoverOpen = open;
        popover.root.hidden = !open;
        button.setAttribute('aria-expanded', String(open));
        button.classList.toggle('is-popover-open', open);
        if (open) {
            render();
            positionPopover();
        }
    };

    const onButtonClick = (event) => {
        event?.stopPropagation?.();
        if (disposed) return;
        setPopoverOpen(!popoverOpen);
    };

    const onDocumentPointerDown = (event) => {
        if (!popoverOpen || !popover) return;
        const target = event?.target;
        if (button.contains(target) || popover.root.contains(target)) return;
        setPopoverOpen(false);
    };

    const onDocumentKeyDown = (event) => {
        if (!popoverOpen) return;
        if (event?.key === 'Escape') {
            event.stopPropagation?.();
            setPopoverOpen(false);
            button.focus?.();
        }
    };

    const onWindowBlur = () => {
        if (popoverOpen) setPopoverOpen(false);
    };

    const onCompactClick = async () => {
        if (disposed || manualCompactRunning || typeof onCompact !== 'function') return;
        const snap = render();
        if (!snap?.canCompact) {
            if (snap?.compactDisabledReason) notify?.(snap.compactDisabledReason, 'info');
            return;
        }
        manualCompactRunning = true;
        render();
        try {
            await onCompact();
        } catch (error) {
            const detail = error?.message || '未知错误';
            notify?.(detail.startsWith('上下文压缩失败') ? detail : `上下文压缩失败：${detail}`, 'error');
        } finally {
            manualCompactRunning = false;
            if (!disposed) render();
        }
    };

    const onRefreshClick = () => {
        if (disposed) return;
        render();
    };

    const scheduleDraftRefresh = () => {
        if (disposed || button.hidden) return;
        if (draftTimer !== null) clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
            draftTimer = null;
            if (!disposed) render();
        }, debounceMs);
    };

    const setLiveStream = (payload) => {
        if (disposed || !payload?.messageId) return;
        if (payload.active === false) {
            clearLiveStream(payload.messageId);
            return;
        }
        const context = payload.context;
        const stream = {
            messageId: payload.messageId,
            itemId: payload.itemId ?? context?.groupId ?? context?.agentId ?? null,
            itemType: payload.itemType ?? (context?.groupId || context?.isGroupMessage ? 'group' : context?.agentId ? 'agent' : null),
            topicId: payload.topicId ?? context?.topicId ?? null,
            text: typeof payload.text === 'string' ? payload.text : '',
            tool_calls: Array.isArray(payload.tool_calls) ? payload.tool_calls : [],
            read: liveStreams.get(payload.messageId)?.read ?? {},
        };
        if (!stream.itemId || !stream.topicId) return;
        liveStreams.delete(stream.messageId);
        liveStreams.set(stream.messageId, stream);
        if (button.hidden || !matchesLiveConversation(stream, getSelectedItem?.(), getTopicId?.())) return;
        const now = Date.now();
        const wait = streamThrottleMs - (now - lastStreamRenderAt);
        if (wait <= 0) {
            if (streamTimer !== null) {
                clearTimeout(streamTimer);
                streamTimer = null;
            }
            lastStreamRenderAt = now;
            render();
        } else if (streamTimer === null) {
            streamTimer = setTimeout(() => {
                streamTimer = null;
                lastStreamRenderAt = Date.now();
                if (!disposed) render();
            }, wait);
        }
    };

    const clearLiveStream = (messageId = null) => {
        if (messageId) {
            const stream = liveStreams.get(messageId);
            liveStreams.delete(messageId);
            observedChunks.delete(messageId);
            if (!matchesLiveConversation(stream, getSelectedItem?.(), getTopicId?.())) return;
        } else {
            liveStreams.clear();
            observedChunks.clear();
        }
        if (streamTimer !== null) {
            clearTimeout(streamTimer);
            streamTimer = null;
        }
        if (!disposed) render();
    };

    const setCompacting = (busy) => {
        forcedCompacting = Boolean(busy);
        if (!disposed) render();
    };

    const onSettingsUpdated = () => {
        if (!disposed) render();
    };

    const onWindowResize = () => {
        if (popoverOpen) positionPopover();
    };

    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', onButtonClick);
    popover?.compactBtn?.addEventListener('click', onCompactClick);
    popover?.refreshBtn?.addEventListener('click', onRefreshClick);
    input?.addEventListener?.('input', scheduleDraftRefresh);
    doc?.addEventListener?.('pointerdown', onDocumentPointerDown);
    doc?.addEventListener?.('keydown', onDocumentKeyDown);
    win?.addEventListener?.('blur', onWindowBlur);
    win?.addEventListener?.('resize', onWindowResize);
    settingsEvents?.addEventListener?.('global-settings-updated', onSettingsUpdated);
    settingsEvents?.addEventListener?.('vcp-context-pressure-refresh', onSettingsUpdated);

    const disposers = [];
    if (typeof watchConversationCurrent === 'function') {
        const off = watchConversationCurrent(() => {
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }
    if (typeof followConversationSelection === 'function') {
        const off = followConversationSelection(() => {
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }
    if (typeof onExternalSettingsUpdated === 'function') {
        const off = onExternalSettingsUpdated(() => {
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }

    render();

    return {
        refresh: render,
        acceptPressureEvent(event) {
            if (disposed || !event?.messageId) return;
            if (event.type === 'end' || event.type === 'error') {
                observedChunks.delete(event.messageId);
                if (liveStreams.get(event.messageId)?.reportOnly) clearLiveStream(event.messageId);
                return;
            }
            if (event.type !== 'data') return;
            const chunk = event.chunk;
            const deltaPiece = normalizeStreamChunk(chunk);
            const choice = chunk?.choices?.find?.(c => (c?.index ?? 0) === 0) ?? chunk?.choices?.[0];
            const deltaCalls = choice?.message?.tool_calls ?? choice?.delta?.tool_calls;
            if (deltaPiece || (Array.isArray(deltaCalls) && deltaCalls.length)) {
                const prevObs = observedChunks.get(event.messageId) || { text: '', callChars: '' };
                if (deltaPiece) prevObs.text += deltaPiece;
                if (Array.isArray(deltaCalls) && deltaCalls.length) prevObs.callChars += JSON.stringify(deltaCalls);
                observedChunks.set(event.messageId, prevObs);
            }
            if (!(chunk?.usage || chunk?.vcp_checkpoint)) return;
            const stream = liveStreams.get(event.messageId);
            const streamOffset = estimateTextTokens(stream?.text || '') + (stream?.tool_calls?.length
                ? estimateTextTokens(JSON.stringify(stream.tool_calls)) : 0);
            const obs = observedChunks.get(event.messageId);
            const observedOffset = obs ? estimateTextTokens(obs.text) + (obs.callChars ? estimateTextTokens(obs.callChars) : 0) : 0;
            const offset = Math.max(streamOffset, observedOffset);
            const update = reports.accept(event, offset);
            if (!update) return;
            if (!stream) liveStreams.set(event.messageId, {
                reportOnly: true, messageId: event.messageId, read: {},
                itemId: event.context.agentId, itemType: 'agent', topicId: event.context.topicId,
            });
            if (!matchesLiveConversation(liveStreams.get(event.messageId), getSelectedItem?.(), getTopicId?.())) return;
            const snapshot = render();
            if (update.applied && snapshot?.report) notify('上下文存档已生效', 'info');
        },
        setLiveStream,
        clearLiveStream,
        setCompacting,
        openPopover: () => setPopoverOpen(true),
        closePopover: () => setPopoverOpen(false),
        getSnapshot: () => currentSnapshot,
        dispose() {
            if (disposed) return;
            disposed = true;
            liveStreams.clear();
            observedChunks.clear();
            if (draftTimer !== null) {
                clearTimeout(draftTimer);
                draftTimer = null;
            }
            if (streamTimer !== null) {
                clearTimeout(streamTimer);
                streamTimer = null;
            }
            button.removeEventListener('click', onButtonClick);
            popover?.compactBtn?.removeEventListener('click', onCompactClick);
            popover?.refreshBtn?.removeEventListener('click', onRefreshClick);
            input?.removeEventListener?.('input', scheduleDraftRefresh);
            doc?.removeEventListener?.('pointerdown', onDocumentPointerDown);
            doc?.removeEventListener?.('keydown', onDocumentKeyDown);
            win?.removeEventListener?.('blur', onWindowBlur);
            win?.removeEventListener?.('resize', onWindowResize);
            settingsEvents?.removeEventListener?.('global-settings-updated', onSettingsUpdated);
            settingsEvents?.removeEventListener?.('vcp-context-pressure-refresh', onSettingsUpdated);
            for (const off of disposers) {
                try {
                    off();
                } catch (error) {
                    console.warn('[ComposerContextPressure] dispose listener failed:', error);
                }
            }
            disposers.length = 0;
            popover?.root?.remove?.();
        },
    };
}
