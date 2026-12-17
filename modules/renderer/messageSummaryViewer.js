// modules/renderer/messageSummaryViewer.js
import {
    parseHostedToolSummaryText,
    pairBatchToolResults,
    extractHostedCallInfo
} from './hostedToolSummary.js';
import { collectToolBatchRanges } from './toolBatchRegions.js';
import { extractToolCallHighlights } from './toolCallSummaryExtractor.js';
import {
    openToolRecordViewerModal,
    formatToolPayloadText,
    splitTextIntoChunks,
    isLikelyJsonText,
    renderHighlightedPre
} from '../ui-system/tool-record-viewer-modal.js';

const MICROCARD_FIRST_MAX_LINES = 45;
const MICROCARD_CHUNK_MAX_LINES = 100;
const MICROCARD_CHUNK_MAX_BYTES = 16 * 1024;
const MAX_LOCAL_CACHE_RECORDS = 500;
const INPUT_MAX_HEIGHT_STORAGE_KEY = 'vcp.summaryCard.inputMaxHeight.v1';
const OUTPUT_MAX_HEIGHT_STORAGE_KEY = 'vcp.summaryCard.outputMaxHeight.v1';
const INPUT_DEFAULT_MAX_HEIGHT = 120;
const INPUT_MIN_MAX_HEIGHT = 64;
const INPUT_MAX_MAX_HEIGHT = 560;
const OUTPUT_DEFAULT_MAX_HEIGHT = 280;
const OUTPUT_MIN_MAX_HEIGHT = 96;
const OUTPUT_MAX_MAX_HEIGHT = 720;

function clampHeight(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.max(min, Math.min(max, n)));
}

function h(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
}

function formatDuration(durationMs) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '';
    if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
    return `${(durationMs / 1000).toFixed(2)}s`;
}

function formatByteLabel(charCount) {
    const approxBytes = Number(charCount) || 0;
    if (approxBytes < 1024) return `${approxBytes} B`;
    if (approxBytes < 1024 * 1024) return `${(approxBytes / 1024).toFixed(1)} KB`;
    return `${(approxBytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatJsonInputText(raw) {
    if (raw === undefined || raw === null) return '';
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return '';
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
                return '';
            }
            return JSON.stringify(parsed, null, 2);
        } catch {
            return trimmed === '{}' ? '' : trimmed;
        }
    }
    if (typeof raw === 'object') {
        if (!Array.isArray(raw) && Object.keys(raw).length === 0) return '';
        try {
            return JSON.stringify(raw, null, 2);
        } catch {
            return String(raw);
        }
    }
    return String(raw);
}

function extractSummaryBlocksFromText(text) {
    if (typeof text !== 'string' || !text) return [];
    const batchRanges = collectToolBatchRanges(text);
    let scoped = '';
    if (batchRanges.length > 0) {
        scoped = batchRanges.map(r => text.slice(r.contentStart, r.contentEnd)).join('\n');
    } else if (text.includes('<<<[ROLE_DIVIDE_USER]>>>')) {
        const roleRegex = /<<<\[ROLE_DIVIDE_USER\]>>>([\s\S]*?)<<<\[END_ROLE_DIVIDE_USER\]>>>/g;
        scoped = [...text.matchAll(roleRegex)].map(m => m[1] || '').join('\n');
    } else {
        scoped = text;
    }
    const regex = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/g;
    const blocks = [];
    for (const m of scoped.matchAll(regex)) {
        blocks.push(m[1] || '');
    }
    return blocks;
}

function extractSegmentCallInputs(message) {
    const segments = Array.isArray(message?.assistantSegments) ? message.assistantSegments : null;
    if (!segments || !segments.length) return { pairedBySummaryIndex: [], extraSilentCalls: [] };

    const pairedBySummaryIndex = [];
    const extraSilentCalls = [];
    let activeCalls = [];
    let nextCallUid = 0;

    const flushUnmatchedCalls = () => {
        for (const entry of activeCalls) {
            if (!entry.matched) {
                extraSilentCalls.push(entry);
            }
        }
        activeCalls = [];
    };

    for (const seg of segments) {
        if (!seg || typeof seg !== 'object') continue;
        if (Array.isArray(seg.tool_calls) && seg.tool_calls.length > 0) {
            flushUnmatchedCalls();
            activeCalls = seg.tool_calls.map((tc, idx) => ({
                uid: `seg-tc-${nextCallUid++}`,
                key: `tool-call:${nextCallUid}`,
                toolName: tc?.function?.name || tc?.name || 'vcptools',
                toolCallId: tc?.id || `call_${idx}`,
                input: tc?.function?.arguments ?? tc?.arguments ?? '',
                matched: false
            }));
            continue;
        }
        if (typeof seg.content !== 'string') continue;
        const blocks = extractSummaryBlocksFromText(seg.content);
        if (!blocks.length) continue;

        for (const blockBody of blocks) {
            const parsed = parseHostedToolSummaryText(blockBody);
            const entries = parsed.hasStructuredSummary
                ? parsed.entries.map(e => ({ ...e, kind: 'summary' }))
                : blockBody.split(/[；;。\r\n]+/u).map(s => s.trim()).filter(Boolean).map(raw => ({
                    kind: 'summary',
                    toolName: (raw.match(/^(.+?)\s*调用/u)?.[1] || '').trim(),
                    isError: /失败|错误|拒绝|超时|error|failed|rejected|denied/iu.test(raw),
                    rawEntry: raw
                }));
            const remainingCalls = activeCalls.filter(c => !c.matched);
            const pairings = pairBatchToolResults(remainingCalls, entries);
            for (let i = 0; i < entries.length; i++) {
                const pair = pairings[i];
                let matchedCall = null;
                if (pair?.pairedToolCallKey) {
                    matchedCall = remainingCalls.find(c => c.key === pair.pairedToolCallKey) || null;
                } else if (pair?.toolCallId) {
                    matchedCall = remainingCalls.find(c => c.toolCallId === pair.toolCallId) || null;
                }
                if (matchedCall) matchedCall.matched = true;
                pairedBySummaryIndex.push({
                    toolName: entries[i]?.toolName || '',
                    tcrId: entries[i]?.tcrId || '',
                    matchedCall
                });
            }
        }
    }
    flushUnmatchedCalls();
    return { pairedBySummaryIndex, extraSilentCalls };
}

function extractDomFallbackCalls(messageItem, summaryBubbles) {
    if (!messageItem || !summaryBubbles.length) return new Map();
    const bubbleSet = new Set(summaryBubbles);
    const callSelector = '.vcp-hosted-tool-call, .vcp-tool-use-bubble';
    const allNodes = [...messageItem.querySelectorAll(`${callSelector}, .vcp-tool-call-summary-bubble`)];
    const groups = new Map();
    let pendingCalls = [];
    let uid = 0;

    for (const node of allNodes) {
        if (bubbleSet.has(node)) {
            groups.set(node, pendingCalls);
            pendingCalls = [];
            continue;
        }
        const toolName = node.getAttribute('data-tool-name')
            || node.querySelector('.vcp-tool-name, .vcp-tool-request-title, .vcp-tool-use-title')?.textContent?.trim()
            || 'vcptools';
        const tpl = node.querySelector('template.vcp-tool-details-template');
        const detailPre = tpl?.content?.querySelector('pre') || node.querySelector('.vcp-tool-details pre, pre');
        const inputText = detailPre?.textContent?.trim() || '';
        pendingCalls.push({
            uid: `dom-tc-${uid++}`,
            key: `dom-call:${uid}`,
            toolName,
            toolCallId: node.getAttribute('data-vcp-tool-call-id') || '',
            input: inputText,
            matched: false
        });
    }
    return groups;
}

export function collectMessageSummarySession({
    messageItem,
    message = null,
    clickedChip = null,
    selectedItem = null,
    topicId = ''
}) {
    if (!messageItem) return null;
    const summaryBubbles = [...messageItem.querySelectorAll('.vcp-tool-call-summary-bubble')];
    if (!summaryBubbles.length) return null;

    const { pairedBySummaryIndex, extraSilentCalls } = extractSegmentCallInputs(message);
    const pairedByTcrId = new Map();
    for (const item of pairedBySummaryIndex) {
        if (item.tcrId && item.matchedCall && !pairedByTcrId.has(item.tcrId)) {
            pairedByTcrId.set(item.tcrId, item.matchedCall);
        }
    }
    const domCallGroups = (!pairedBySummaryIndex.length)
        ? extractDomFallbackCalls(messageItem, summaryBubbles)
        : null;

    const allSteps = [];
    let globalSummaryCursor = 0;

    summaryBubbles.forEach((bubbleEl, bubbleIndex) => {
        const chips = [...bubbleEl.querySelectorAll('.vcp-tool-call-summary-chip')];
        const fallbackGroup = domCallGroups?.get?.(bubbleEl) || [];
        chips.forEach((chipEl) => {
            const toolName = chipEl.dataset.toolName
                || chipEl.querySelector('.vcp-tool-call-summary-tool')?.textContent?.trim()
                || 'Tool';
            const statusClass = [...chipEl.classList].find(c => c.startsWith('status-'))?.slice(7) || 'unknown';
            const status = chipEl.dataset.toolStatus || statusClass;
            const statusLabel = chipEl.querySelector('.vcp-tool-call-summary-status')?.textContent?.trim() || '未知';
            const tcrId = (chipEl.dataset.tcrId || '').trim();
            const rawSummary = (chipEl.dataset.toolSummary || `${toolName} ${statusLabel}`).trim();
            const isError = status === 'failure' || status === 'rejected' || status === 'timeout';

            let matchedCall = null;
            if (tcrId && pairedByTcrId.has(tcrId)) {
                matchedCall = pairedByTcrId.get(tcrId);
            } else if (pairedBySummaryIndex.length > globalSummaryCursor) {
                const candidate = pairedBySummaryIndex[globalSummaryCursor];
                if (!candidate.tcrId || !tcrId || candidate.tcrId === tcrId) {
                    matchedCall = candidate.matchedCall || null;
                }
            }
            if (!matchedCall && fallbackGroup.length > 0) {
                const remaining = fallbackGroup.filter(c => !c.matched);
                const [pair] = pairBatchToolResults(remaining, [{ kind: 'summary', toolName, isError, rawEntry: rawSummary }]);
                if (pair?.pairedToolCallKey) {
                    matchedCall = remaining.find(c => c.key === pair.pairedToolCallKey) || null;
                    if (matchedCall) matchedCall.matched = true;
                }
            }
            globalSummaryCursor += 1;

            const rawInput = matchedCall?.input ?? '';
            const callInfo = matchedCall ? extractHostedCallInfo(matchedCall) : null;
            const displayToolName = (callInfo?.realToolName && toolName === 'vcptools')
                ? callInfo.realToolName
                : toolName;

            const globalIdx = allSteps.length;
            allSteps.push({
                index: globalIdx,
                viewerRowKey: `tool-result:${globalIdx}`,
                bubbleIndex,
                bubbleEl,
                chipEl,
                toolName: displayToolName,
                status,
                statusLabel,
                isError,
                tcrId,
                rawSummary,
                rawInput,
                localInputText: formatJsonInputText(rawInput),
                toolCallId: matchedCall?.toolCallId || ''
            });
        });
    });

    if (!allSteps.length) return null;

    const targetBubble = clickedChip?.closest?.('.vcp-tool-call-summary-bubble') || allSteps[0].bubbleEl;
    // 气泡微卡左右切换仅针对同一排并排胶囊，不跨越到消息上方或下方的其他摘要气泡
    const steps = allSteps
        .filter(s => s.bubbleEl === targetBubble)
        .map((s, idx) => ({ ...s, index: idx }));
    if (!steps.length) return null;

    let activeIndex = clickedChip ? steps.findIndex(s => s.chipEl === clickedChip) : 0;
    if (activeIndex === -1) activeIndex = 0;

    const messageId = message?.id || messageItem.dataset?.messageId || `msg-${Date.now()}`;
    const sessionKey = (selectedItem?.id && topicId) ? `${selectedItem.id}__${topicId}` : '';

    // 构造供大屏步骤工作台（viewMode: 'message'）消费的单轮扁平结构（保留整条消息供大屏浏览）
    const outputRows = [];
    const callKeyByStepIndex = new Map();
    let callCounter = 0;
    for (const step of allSteps) {
        if (step.rawInput || step.toolCallId) {
            const callKey = `tool-call:${callCounter++}`;
            callKeyByStepIndex.set(step.index, callKey);
            outputRows.push({
                key: callKey,
                visualRole: 'tool-call',
                subRound: { index: step.bubbleIndex + 1, label: `Round ${step.bubbleIndex + 1}` },
                message: {
                    parts: [{
                        kind: 'tool-call',
                        toolName: step.toolName,
                        toolCallId: step.toolCallId || undefined,
                        input: step.rawInput
                    }]
                }
            });
        }
        outputRows.push({
            key: `tool-result:${step.index}`,
            visualRole: 'tool-result',
            subRound: { index: step.bubbleIndex + 1, label: `Round ${step.bubbleIndex + 1}` },
            message: {
                parts: [{
                    kind: 'tool-result',
                    toolName: step.toolName,
                    status: step.status,
                    statusText: step.statusLabel,
                    tcrId: step.tcrId || undefined,
                    toolCallId: step.toolCallId || undefined,
                    pairedToolCallKey: callKeyByStepIndex.get(step.index),
                    batchIndex: step.bubbleIndex,
                    output: step.isError
                        ? { type: 'error-text', value: step.rawSummary }
                        : step.rawSummary
                }]
            }
        });
    }

    for (const silentCall of extraSilentCalls) {
        const info = extractHostedCallInfo(silentCall);
        outputRows.push({
            key: `tool-call:${callCounter++}`,
            visualRole: 'tool-call',
            subRound: { index: 1, label: 'Round 1' },
            message: {
                parts: [{
                    kind: 'tool-call',
                    toolName: info.realToolName || silentCall.toolName || 'vcptools',
                    toolCallId: silentCall.toolCallId || undefined,
                    input: silentCall.input
                }]
            }
        });
    }

    const viewerItemKey = `message-summary:${messageId}`;
    const viewerItems = [{
        key: viewerItemKey,
        record: {
            id: messageId,
            requestId: messageId,
            source: { kind: 'main', label: '本条消息工具流' }
        },
        outputRows
    }];

    return {
        steps,
        activeIndex,
        sessionKey,
        viewerItemKey,
        viewerItems
    };
}

export function createMessageSummaryViewer(refs = {}) {
    const recordCache = new Map();
    const copyTimers = new WeakMap();
    let activeCard = null;
    let activeModal = null;
    let activePointerCleanup = null;
    let memInputMaxHeight = INPUT_DEFAULT_MAX_HEIGHT;
    let memOutputMaxHeight = OUTPUT_DEFAULT_MAX_HEIGHT;

    const getDoc = () => refs.document || refs.chatMessagesDiv?.ownerDocument || globalThis.document;
    const getWin = () => refs.realm || getDoc()?.defaultView || globalThis.window;
    const getHljs = () => refs.hljs || refs.realm?.hljs || getDoc()?.defaultView?.hljs || globalThis.hljs || null;

    function readStoredHeight(storageKey, min, max, fallback) {
        try {
            const raw = getWin()?.localStorage?.getItem(storageKey);
            if (raw === null || raw === undefined || raw === '') return fallback;
            return clampHeight(Number(raw), min, max, fallback);
        } catch {
            return fallback;
        }
    }

    function writeStoredHeight(storageKey, value) {
        try {
            getWin()?.localStorage?.setItem(storageKey, String(Math.round(value)));
        } catch { /* ignore */ }
    }

    function lockInnerWheelScroll(boxEl) {
        if (!boxEl) return;
        boxEl.addEventListener('wheel', (event) => {
            if (event.ctrlKey || event.metaKey) return;
            const deltaY = Number(event.deltaY) || 0;
            const deltaX = Number(event.deltaX) || 0;
            if (!deltaY && !deltaX) return;

            const maxTop = Math.max(0, boxEl.scrollHeight - boxEl.clientHeight);
            const maxLeft = Math.max(0, boxEl.scrollWidth - boxEl.clientWidth);
            const effectiveHorizontal = Math.abs(deltaX) > Math.abs(deltaY)
                || (event.shiftKey && deltaX === 0 && deltaY !== 0);
            if (effectiveHorizontal) {
                const effX = deltaX !== 0 ? deltaX : deltaY;
                const canScrollX = maxLeft > 1 && (
                    (effX < 0 && boxEl.scrollLeft > 0.5)
                    || (effX > 0 && boxEl.scrollLeft < maxLeft - 1)
                );
                if (!canScrollX) event.preventDefault();
                return;
            }
            const canScrollY = maxTop > 1 && (
                (deltaY < 0 && boxEl.scrollTop > 0.5)
                || (deltaY > 0 && boxEl.scrollTop < maxTop - 1)
            );
            if (!canScrollY) event.preventDefault();
        }, { passive: false });
    }

    function syncHeightPrefsFromStorage() {
        memInputMaxHeight = readStoredHeight(
            INPUT_MAX_HEIGHT_STORAGE_KEY,
            INPUT_MIN_MAX_HEIGHT,
            INPUT_MAX_MAX_HEIGHT,
            memInputMaxHeight
        );
        memOutputMaxHeight = readStoredHeight(
            OUTPUT_MAX_HEIGHT_STORAGE_KEY,
            OUTPUT_MIN_MAX_HEIGHT,
            OUTPUT_MAX_MAX_HEIGHT,
            memOutputMaxHeight
        );
    }

    function applyHeightPrefs(cardEl) {
        if (!cardEl?.style) return;
        cardEl.style.setProperty('--vcp-summary-input-max-height', `${memInputMaxHeight}px`);
        cardEl.style.setProperty('--vcp-summary-output-max-height', `${memOutputMaxHeight}px`);
    }

    function bindVerticalResizer({
        doc,
        win,
        cardEl,
        resizerEl,
        targetEl,
        storageKey,
        cssVarName,
        minHeight,
        maxHeight,
        defaultHeight,
        getCurrentHeight,
        setCurrentHeight
    }) {
        const applyHeight = (px, { persist = false } = {}) => {
            const clamped = clampHeight(px, minHeight, maxHeight, defaultHeight);
            setCurrentHeight(clamped);
            cardEl.style.setProperty(cssVarName, `${clamped}px`);
            if (persist) writeStoredHeight(storageKey, clamped);
            return clamped;
        };

        resizerEl.addEventListener('click', (e) => e.stopPropagation());
        resizerEl.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            applyHeight(defaultHeight, { persist: true });
        });

        resizerEl.addEventListener('pointerdown', (e) => {
            if (typeof e.button === 'number' && e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            activePointerCleanup?.();

            const startY = Number(e?.clientY);
            if (!Number.isFinite(startY)) return;
            const storedBase = getCurrentHeight();
            let renderedHeight = 0;
            try {
                renderedHeight = targetEl.getBoundingClientRect?.().height || 0;
            } catch {
                renderedHeight = 0;
            }
            const shrinkBase = (renderedHeight > 0 && renderedHeight < storedBase)
                ? Math.max(minHeight, Math.round(renderedHeight))
                : storedBase;

            let moved = false;
            let dragBase = null;
            let latestHeight = storedBase;
            resizerEl.classList.add('is-dragging');
            cardEl.classList.add('is-resizing');
            try {
                resizerEl.setPointerCapture?.(e.pointerId);
            } catch { /* ignore */ }

            const finish = (shouldPersist) => {
                if (activePointerCleanup) {
                    const cleanup = activePointerCleanup;
                    activePointerCleanup = null;
                    cleanup(!shouldPersist || !moved);
                }
                if (shouldPersist && moved) {
                    applyHeight(latestHeight, { persist: true });
                } else {
                    applyHeight(storedBase, { persist: false });
                }
            };

            const onMove = (moveEvent) => {
                const currentY = Number(moveEvent?.clientY);
                if (!Number.isFinite(currentY)) return;
                const deltaY = currentY - startY;
                if (!moved) {
                    if (Math.abs(deltaY) <= 1) return;
                    moved = true;
                    dragBase = deltaY < 0 ? shrinkBase : storedBase;
                }
                latestHeight = applyHeight(dragBase + deltaY, { persist: false });
            };
            const onUp = () => finish(true);
            const onCancel = () => finish(false);

            doc.addEventListener('pointermove', onMove);
            doc.addEventListener('pointerup', onUp);
            doc.addEventListener('pointercancel', onCancel);
            win?.addEventListener?.('blur', onCancel);

            activePointerCleanup = (revert = true) => {
                doc.removeEventListener('pointermove', onMove);
                doc.removeEventListener('pointerup', onUp);
                doc.removeEventListener('pointercancel', onCancel);
                win?.removeEventListener?.('blur', onCancel);
                resizerEl.classList.remove('is-dragging');
                cardEl.classList.remove('is-resizing');
                try {
                    if (resizerEl.hasPointerCapture?.(e.pointerId)) {
                        resizerEl.releasePointerCapture(e.pointerId);
                    }
                } catch { /* ignore */ }
                if (revert) {
                    applyHeight(storedBase, { persist: false });
                }
            };
        });
    }

    function rememberRecord(tcrId, value) {
        if (!tcrId) return;
        if (recordCache.has(tcrId)) recordCache.delete(tcrId);
        recordCache.set(tcrId, value);
        while (recordCache.size > MAX_LOCAL_CACHE_RECORDS) {
            const oldestKey = recordCache.keys().next().value;
            recordCache.delete(oldestKey);
        }
    }

    async function fetchRecordsWithCache(sessionKey, ids, { forceRefresh = false } = {}) {
        const uniqueIds = [...new Set((ids || []).filter(Boolean))];
        if (!uniqueIds.length) {
            return { ok: true, authStatus: 'ok', records: {}, missingIds: [] };
        }
        const resultRecords = {};
        const pendingIds = [];
        for (const id of uniqueIds) {
            if (!forceRefresh && recordCache.has(id)) {
                const cached = recordCache.get(id);
                if (cached) resultRecords[id] = cached;
            } else {
                pendingIds.push(id);
            }
        }
        if (!pendingIds.length) {
            return { ok: true, authStatus: 'ok', records: resultRecords, missingIds: [] };
        }

        const api = refs.electronAPI?.modelTrajectoryGetToolRecords;
        if (typeof api !== 'function') {
            return {
                ok: false,
                authStatus: 'unavailable',
                records: resultRecords,
                missingIds: pendingIds,
                errorMessage: '当前环境不支持拉取远端工具记录'
            };
        }
        if (!sessionKey) {
            return {
                ok: false,
                authStatus: 'unavailable',
                records: resultRecords,
                missingIds: pendingIds,
                errorMessage: '当前会话尚未就绪，暂无法拉取远端记录'
            };
        }

        const resp = await api(sessionKey, pendingIds, { forceRefresh });
        if (!resp?.success) {
            return {
                ok: false,
                authStatus: 'network-error',
                records: resultRecords,
                missingIds: pendingIds,
                errorMessage: resp?.error || '读取工具记录失败'
            };
        }
        const data = (resp.data && typeof resp.data === 'object') ? resp.data : {};
        const remoteMap = (data.records && typeof data.records === 'object') ? data.records : {};
        const respMissing = Array.isArray(data.missingIds) ? data.missingIds : [];
        const authStatus = data.authStatus || 'ok';
        for (const id of pendingIds) {
            if (remoteMap[id]) {
                rememberRecord(id, remoteMap[id]);
                resultRecords[id] = remoteMap[id];
            } else if (respMissing.includes(id) && authStatus === 'ok') {
                rememberRecord(id, null);
            }
        }
        return {
            ok: authStatus === 'ok',
            authStatus,
            records: resultRecords,
            missingIds: respMissing,
            errorMessage: data.errorMessage || ''
        };
    }

    function resetCopyFeedback(btn) {
        if (!btn) return;
        const prevTimer = copyTimers.get(btn);
        if (prevTimer) {
            clearTimeout(prevTimer);
            copyTimers.delete(btn);
        }
        btn.classList.remove('is-copied');
        const label = btn.querySelector('.vcp-summary-card-btn-label');
        if (label && btn.dataset.defaultLabel) {
            label.textContent = btn.dataset.defaultLabel;
        }
    }

    function copyWithFeedback(btn, text) {
        if (!btn) return;
        const win = getWin();
        const label = btn.querySelector('.vcp-summary-card-btn-label');
        if (label && !btn.dataset.defaultLabel) {
            btn.dataset.defaultLabel = label.textContent || '复制';
        }
        const write = win?.navigator?.clipboard?.writeText
            ? win.navigator.clipboard.writeText(text)
            : Promise.reject(new Error('Clipboard unavailable'));
        Promise.resolve(write).then(() => {
            if (!label) return;
            const prevTimer = copyTimers.get(btn);
            if (prevTimer) clearTimeout(prevTimer);
            label.textContent = '已复制';
            btn.classList.add('is-copied');
            const timer = setTimeout(() => {
                label.textContent = btn.dataset.defaultLabel || '复制';
                btn.classList.remove('is-copied');
                copyTimers.delete(btn);
            }, 1200);
            if (typeof timer.unref === 'function') timer.unref();
            copyTimers.set(btn, timer);
        }).catch(() => {});
    }

    function clearChipActiveState() {
        if (!activeCard) return;
        if (activeCard.chipEl) {
            activeCard.chipEl.classList.remove('is-active');
            activeCard.chipEl.setAttribute('aria-expanded', 'false');
        }
        if (activeCard.bubbleEl) {
            activeCard.bubbleEl.classList.remove('has-microcard-open');
        }
    }

    function closeMicrocard({ restoreFocus = false } = {}) {
        activePointerCleanup?.(true);
        activePointerCleanup = null;
        if (!activeCard) return;
        const prevChip = activeCard.chipEl;
        resetCopyFeedback(activeCard.ui?.copyBtn);
        clearChipActiveState();
        if (activeCard.cardEl?.parentNode) {
            activeCard.cardEl.remove();
        }
        activeCard = null;
        if (restoreFocus && prevChip?.isConnected && typeof prevChip.focus === 'function') {
            prevChip.focus();
        }
    }

    function closeBigScreenModal() {
        if (activeModal) {
            const modal = activeModal;
            activeModal = null;
            modal.close?.();
        }
    }

    function resolveMountHost(bubbleEl) {
        if (!bubbleEl) return null;
        return bubbleEl.querySelector(':scope > .vcp-tool-call-summary-content') || bubbleEl;
    }

    function buildNoticeText(step, fetchResp) {
        if (!step.tcrId) return '该工具未记录 ID，当前显示本地参数与摘要';
        if (!fetchResp || (fetchResp.ok && fetchResp.records?.[step.tcrId])) return '';
        if (fetchResp.authStatus === 'no-credentials') return '未配置面板凭据，当前仅显示本地参数与摘要';
        if (fetchResp.authStatus === 'unauthorized') return '面板凭据校验未通过，请重新登录后重试';
        if (fetchResp.authStatus === 'unavailable') return '当前窗口不支持拉取完整输出，仅显示本地摘要';
        if (fetchResp.errorMessage) return fetchResp.errorMessage;
        return '服务端暂无该次工具详情记录，当前显示本地摘要';
    }

    function buildMicrocardDom(doc, state) {
        const card = h(doc, 'div', 'vcp-tool-summary-microcard');
        card.setAttribute('role', 'region');
        card.setAttribute('aria-label', '工具调用详情微卡');

        const head = h(doc, 'div', 'vcp-summary-card-head');
        const headLeft = h(doc, 'div', 'vcp-summary-card-head-left');
        const dot = h(doc, 'span', 'vcp-summary-card-dot');
        dot.setAttribute('aria-hidden', 'true');
        const toolEl = h(doc, 'span', 'vcp-summary-card-title');
        const headlineEl = h(doc, 'span', 'vcp-summary-card-headline');
        const durationEl = h(doc, 'span', 'vcp-summary-card-meta');
        headLeft.append(dot, toolEl, headlineEl, durationEl);

        const headActions = h(doc, 'div', 'vcp-summary-card-actions');
        const navGroup = h(doc, 'div', 'vcp-summary-card-nav');
        const prevBtn = h(doc, 'button', 'vcp-summary-card-btn vcp-summary-card-icon-btn', '‹');
        prevBtn.type = 'button';
        prevBtn.title = '上一个工具';
        prevBtn.setAttribute('aria-label', '上一个工具');
        const stepCounter = h(doc, 'span', 'vcp-summary-card-counter');
        const nextBtn = h(doc, 'button', 'vcp-summary-card-btn vcp-summary-card-icon-btn', '›');
        nextBtn.type = 'button';
        nextBtn.title = '下一个工具';
        nextBtn.setAttribute('aria-label', '下一个工具');
        navGroup.append(prevBtn, stepCounter, nextBtn);

        const copyBtn = h(doc, 'button', 'vcp-summary-card-btn');
        copyBtn.type = 'button';
        copyBtn.title = '复制完整输出';
        copyBtn.append(h(doc, 'span', 'vcp-summary-card-btn-label', '复制'));

        const bigScreenBtn = h(doc, 'button', 'vcp-summary-card-btn vcp-summary-card-btn-primary', '↗ 大屏');
        bigScreenBtn.type = 'button';
        bigScreenBtn.title = '在大屏工作台分栏精读';

        const closeBtn = h(doc, 'button', 'vcp-summary-card-btn vcp-summary-card-icon-btn', '×');
        closeBtn.type = 'button';
        closeBtn.title = '收起 (Esc)';
        closeBtn.setAttribute('aria-label', '收起');

        headActions.append(navGroup, copyBtn, bigScreenBtn, closeBtn);
        head.append(headLeft, headActions);

        const noticeBar = h(doc, 'div', 'vcp-summary-card-notice');
        noticeBar.hidden = true;
        const noticeText = h(doc, 'span', 'vcp-summary-card-notice-text');
        const retryBtn = h(doc, 'button', 'vcp-summary-card-btn', '重试');
        retryBtn.type = 'button';
        retryBtn.hidden = true;
        noticeBar.append(noticeText, retryBtn);

        const inputSection = h(doc, 'div', 'vcp-summary-card-input');
        const inputToggle = h(doc, 'button', 'vcp-summary-card-section-toggle');
        inputToggle.type = 'button';
        inputToggle.setAttribute('aria-expanded', 'true');
        const inputLabel = h(doc, 'span', 'vcp-summary-card-section-title', '输入参数');
        const inputMeta = h(doc, 'span', 'vcp-summary-card-section-meta');
        const inputArrow = h(doc, 'span', 'vcp-summary-card-section-arrow', '▾');
        inputToggle.append(inputLabel, inputMeta, inputArrow);
        const inputBody = h(doc, 'div', 'vcp-summary-card-input-body');
        const inputPre = h(doc, 'pre', 'vcp-summary-card-pre vcp-summary-card-input-pre');
        inputBody.appendChild(inputPre);
        const inputResizer = h(doc, 'div', 'vcp-summary-card-resizer vcp-summary-card-input-resizer');
        inputResizer.setAttribute('role', 'separator');
        inputResizer.setAttribute('aria-orientation', 'horizontal');
        inputResizer.title = '上下拖动调整输入参数框高度，双击恢复默认';
        inputSection.append(inputToggle, inputBody, inputResizer);

        const outputSection = h(doc, 'div', 'vcp-summary-card-output');
        const outputHead = h(doc, 'div', 'vcp-summary-card-output-head');
        const outputTitle = h(doc, 'span', 'vcp-summary-card-section-title', '返回结果');
        const outputMeta = h(doc, 'span', 'vcp-summary-card-section-meta');
        outputHead.append(outputTitle, outputMeta);
        const outputBody = h(doc, 'div', 'vcp-summary-card-output-body');
        const outputResizer = h(doc, 'div', 'vcp-summary-card-resizer vcp-summary-card-output-resizer');
        outputResizer.setAttribute('role', 'separator');
        outputResizer.setAttribute('aria-orientation', 'horizontal');
        outputResizer.title = '上下拖动调整返回结果框高度，双击恢复默认';
        const chunkBar = h(doc, 'div', 'vcp-summary-card-chunk-bar');
        chunkBar.hidden = true;
        const chunkMeta = h(doc, 'span', 'vcp-summary-card-chunk-meta');
        const moreBtn = h(doc, 'button', 'vcp-summary-card-btn', '+100 行');
        moreBtn.type = 'button';
        const expandAllBtn = h(doc, 'button', 'vcp-summary-card-btn', '展开全部');
        expandAllBtn.type = 'button';
        chunkBar.append(chunkMeta, moreBtn, expandAllBtn);
        outputSection.append(outputHead, outputBody, outputResizer, chunkBar);

        card.append(head, noticeBar, inputSection, outputSection);

        lockInnerWheelScroll(inputBody);
        lockInnerWheelScroll(outputBody);

        const win = getWin();
        bindVerticalResizer({
            doc,
            win,
            cardEl: card,
            resizerEl: inputResizer,
            targetEl: inputBody,
            storageKey: INPUT_MAX_HEIGHT_STORAGE_KEY,
            cssVarName: '--vcp-summary-input-max-height',
            minHeight: INPUT_MIN_MAX_HEIGHT,
            maxHeight: INPUT_MAX_MAX_HEIGHT,
            defaultHeight: INPUT_DEFAULT_MAX_HEIGHT,
            getCurrentHeight: () => memInputMaxHeight,
            setCurrentHeight: v => { memInputMaxHeight = v; }
        });
        bindVerticalResizer({
            doc,
            win,
            cardEl: card,
            resizerEl: outputResizer,
            targetEl: outputBody,
            storageKey: OUTPUT_MAX_HEIGHT_STORAGE_KEY,
            cssVarName: '--vcp-summary-output-max-height',
            minHeight: OUTPUT_MIN_MAX_HEIGHT,
            maxHeight: OUTPUT_MAX_MAX_HEIGHT,
            defaultHeight: OUTPUT_DEFAULT_MAX_HEIGHT,
            getCurrentHeight: () => memOutputMaxHeight,
            setCurrentHeight: v => { memOutputMaxHeight = v; }
        });

        // 阻止点击微卡内部控件冒泡到外层工具卡片或气泡动作
        card.addEventListener('click', event => event.stopPropagation());
        card.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Escape') {
                event.preventDefault();
                closeMicrocard({ restoreFocus: true });
            }
        });

        prevBtn.addEventListener('click', () => goToStep(state.activeIndex - 1));
        nextBtn.addEventListener('click', () => goToStep(state.activeIndex + 1));
        closeBtn.addEventListener('click', () => closeMicrocard({ restoreFocus: true }));
        copyBtn.addEventListener('click', () => copyWithFeedback(copyBtn, state.currentOutputText || ''));
        bigScreenBtn.addEventListener('click', () => openBigScreenFromState(state));
        retryBtn.addEventListener('click', () => {
            const step = state.steps[state.activeIndex];
            if (step?.tcrId) {
                recordCache.delete(step.tcrId);
                void loadStepRecord(state, state.activeIndex, { forceRefresh: true });
            }
        });
        inputToggle.addEventListener('click', () => {
            state.inputCollapsed = !state.inputCollapsed;
            inputSection.classList.toggle('is-collapsed', state.inputCollapsed);
            inputBody.hidden = state.inputCollapsed;
            inputResizer.hidden = state.inputCollapsed;
            inputToggle.setAttribute('aria-expanded', String(!state.inputCollapsed));
            inputArrow.textContent = state.inputCollapsed ? '▸' : '▾';
        });
        moreBtn.addEventListener('click', () => {
            if (!state.outputChunkInfo) return;
            const total = state.outputChunkInfo.chunks.length;
            if (state.outputChunkCount < total) {
                appendOutputChunks(doc, state, state.outputChunkCount + 1);
            }
        });
        expandAllBtn.addEventListener('click', () => {
            if (!state.outputChunkInfo) return;
            appendOutputChunks(doc, state, state.outputChunkInfo.chunks.length);
        });

        state.ui = {
            dot,
            toolEl,
            headlineEl,
            durationEl,
            navGroup,
            prevBtn,
            stepCounter,
            nextBtn,
            copyBtn,
            bigScreenBtn,
            noticeBar,
            noticeText,
            retryBtn,
            inputSection,
            inputMeta,
            inputBody,
            inputPre,
            inputResizer,
            inputToggle,
            inputArrow,
            outputMeta,
            outputBody,
            outputResizer,
            chunkBar,
            chunkMeta,
            moreBtn,
            expandAllBtn
        };
        return card;
    }

    function appendOutputChunks(doc, state, targetCount) {
        const info = state.outputChunkInfo;
        const { outputBody, chunkBar, chunkMeta, moreBtn, expandAllBtn } = state.ui;
        if (!info) return;
        const clamped = Math.min(info.chunks.length, Math.max(1, targetCount));
        const hljs = getHljs();
        for (let i = state.outputChunkCount; i < clamped; i++) {
            const chunk = info.chunks[i];
            const pre = h(doc, 'pre', 'vcp-summary-card-pre vcp-summary-card-output-pre');
            const isJson = isLikelyJsonText(chunk.text);
            renderHighlightedPre(doc, pre, chunk.text, '', [], { hljs, isJson });
            outputBody.appendChild(pre);
        }
        state.outputChunkCount = clamped;

        if (clamped >= info.chunks.length) {
            chunkBar.hidden = true;
            return;
        }
        chunkBar.hidden = false;
        const shown = info.chunks[clamped - 1];
        const shownLines = Math.max(1, shown.endLine);
        const totalLines = Math.max(1, info.totalLines);
        const isSingleGiantLine = totalLines <= 2 && info.totalChars > MICROCARD_CHUNK_MAX_BYTES;
        chunkMeta.textContent = isSingleGiantLine
            ? `已显示 ${formatByteLabel(shown.endChar)} / ${formatByteLabel(info.totalChars)}`
            : `已显示 ${shownLines} / ${totalLines} 行（${formatByteLabel(shown.endChar)} / ${formatByteLabel(info.totalChars)}）`;
        moreBtn.textContent = info.chunks[clamped]?.lineCount <= 1 ? `+${Math.round(MICROCARD_CHUNK_MAX_BYTES / 1024)} KB` : '+100 行';
        expandAllBtn.hidden = false;
    }

    function renderMicrocardContent(state) {
        const doc = getDoc();
        if (!doc || !state?.ui) return;
        const step = state.steps[state.activeIndex];
        if (!step) return;
        const record = step.tcrId ? (recordCache.get(step.tcrId) || null) : null;
        const {
            dot, toolEl, headlineEl, durationEl, navGroup, prevBtn, stepCounter, nextBtn,
            noticeBar, noticeText, retryBtn, inputSection, inputMeta, inputBody, inputPre,
            inputResizer, inputToggle, inputArrow, outputMeta, outputBody
        } = state.ui;

        syncHeightPrefsFromStorage();
        applyHeightPrefs(state.cardEl);

        dot.dataset.status = step.status;
        const effectiveToolName = record?.toolName || step.toolName || 'Tool';
        toolEl.textContent = effectiveToolName;

        const callSource = record?.callContent !== undefined ? record.callContent : step.rawInput;
        const highlights = extractToolCallHighlights(callSource, effectiveToolName);
        headlineEl.textContent = highlights.headline ? `· ${highlights.headline}` : '';
        headlineEl.title = highlights.headline || '';

        const dur = formatDuration(record?.durationMs);
        durationEl.textContent = dur;
        durationEl.hidden = !dur;

        const totalSteps = state.steps.length;
        navGroup.hidden = totalSteps <= 1;
        stepCounter.textContent = `${state.activeIndex + 1} / ${totalSteps}`;
        prevBtn.disabled = state.activeIndex <= 0;
        nextBtn.disabled = state.activeIndex >= totalSteps - 1;

        const inputText = record?.callContent !== undefined
            ? formatToolPayloadText(record.callContent)
            : step.localInputText;
        const cleanInput = formatJsonInputText(inputText) || (typeof inputText === 'string' && inputText.trim() !== '{}' ? inputText.trim() : '');
        if (!cleanInput) {
            inputSection.hidden = true;
            inputResizer.hidden = true;
            inputPre.textContent = '';
        } else {
            inputSection.hidden = false;
            inputSection.classList.toggle('is-collapsed', state.inputCollapsed);
            inputBody.hidden = state.inputCollapsed;
            inputResizer.hidden = state.inputCollapsed;
            inputToggle.setAttribute('aria-expanded', String(!state.inputCollapsed));
            inputArrow.textContent = state.inputCollapsed ? '▸' : '▾';
            const inputLines = cleanInput.split('\n').length;
            inputMeta.textContent = `${inputLines} 行`;
            const hljs = getHljs();
            renderHighlightedPre(doc, inputPre, cleanInput, '', [], {
                hljs,
                isJson: isLikelyJsonText(cleanInput, { allowTruncated: true })
            });
        }

        let outputText;
        if (record) {
            outputText = formatToolPayloadText(record.returnContent);
            if (!outputText && record.errorText) outputText = String(record.errorText);
            if (!outputText) outputText = step.rawSummary || '（无输出内容）';
        } else {
            outputText = step.rawSummary || '（无输出摘要）';
        }

        state.currentOutputText = outputText;
        const chunkInfo = splitTextIntoChunks(outputText, {
            initialMaxLines: MICROCARD_FIRST_MAX_LINES,
            stepMaxLines: MICROCARD_CHUNK_MAX_LINES,
            maxChunkChars: MICROCARD_CHUNK_MAX_BYTES
        });
        state.outputChunkInfo = chunkInfo;
        state.outputChunkCount = 0;
        outputMeta.textContent = `${chunkInfo.totalLines} 行 · ${formatByteLabel(chunkInfo.totalChars)}`;
        outputBody.textContent = '';
        outputBody.scrollTop = 0;
        appendOutputChunks(doc, state, 1);

        if (state.isLoading) {
            noticeBar.hidden = false;
            noticeText.textContent = '正在加载完整工具详情...';
            retryBtn.hidden = true;
        } else {
            const msg = buildNoticeText(step, state.lastFetchResp);
            noticeBar.hidden = !msg;
            noticeText.textContent = msg;
            retryBtn.hidden = !(
                step.tcrId
                && state.lastFetchResp
                && !state.lastFetchResp.records?.[step.tcrId]
                && state.lastFetchResp.authStatus !== 'unavailable'
            );
        }
    }

    async function loadStepRecord(state, targetIdx, { forceRefresh = false } = {}) {
        const seq = ++state.requestSeq;
        const step = state.steps[targetIdx];
        if (!step?.tcrId) {
            state.isLoading = false;
            state.lastFetchResp = null;
            renderMicrocardContent(state);
            return;
        }
        if (!forceRefresh && recordCache.has(step.tcrId)) {
            state.isLoading = false;
            state.lastFetchResp = { ok: true, authStatus: 'ok', records: { [step.tcrId]: recordCache.get(step.tcrId) } };
            renderMicrocardContent(state);
            return;
        }
        if (typeof refs.electronAPI?.modelTrajectoryGetToolRecords !== 'function') {
            state.isLoading = false;
            state.lastFetchResp = { ok: false, authStatus: 'unavailable', records: {}, missingIds: [step.tcrId] };
            renderMicrocardContent(state);
            return;
        }

        state.isLoading = true;
        state.lastFetchResp = null;
        renderMicrocardContent(state);

        try {
            const resp = await fetchRecordsWithCache(state.sessionKey, [step.tcrId], { forceRefresh });
            if (!activeCard || activeCard !== state || state.requestSeq !== seq || state.activeIndex !== targetIdx) return;
            state.isLoading = false;
            state.lastFetchResp = resp;
            renderMicrocardContent(state);
        } catch (err) {
            if (!activeCard || activeCard !== state || state.requestSeq !== seq || state.activeIndex !== targetIdx) return;
            state.isLoading = false;
            state.lastFetchResp = {
                ok: false,
                authStatus: 'error',
                errorMessage: err?.message || '拉取工具详情失败'
            };
            renderMicrocardContent(state);
        }
    }

    function syncMicrocardHost(state) {
        const step = state.steps[state.activeIndex];
        if (!step) return;
        clearChipActiveState();

        state.chipEl = step.chipEl;
        state.bubbleEl = step.bubbleEl;
        step.chipEl.classList.add('is-active');
        step.chipEl.setAttribute('aria-expanded', 'true');
        step.bubbleEl.classList.add('has-microcard-open');

        const host = resolveMountHost(step.bubbleEl);
        if (host && state.cardEl.parentNode !== host) {
            host.appendChild(state.cardEl);
        }
        if (typeof step.chipEl.scrollIntoView === 'function') {
            step.chipEl.scrollIntoView({ block: 'nearest' });
        }
    }

    function goToStep(nextIndex) {
        if (!activeCard) return;
        const clamped = Math.max(0, Math.min(activeCard.steps.length - 1, nextIndex));
        if (clamped === activeCard.activeIndex && activeCard.cardEl.isConnected) return;
        activeCard.activeIndex = clamped;
        activeCard.outputChunkCount = 0;
        resetCopyFeedback(activeCard.ui?.copyBtn);
        syncMicrocardHost(activeCard);
        void loadStepRecord(activeCard, clamped);
    }

    function openBigScreenFromState(state) {
        const step = state?.steps?.[state.activeIndex];
        if (!step) return;
        closeBigScreenModal();
        const doc = getDoc();
        const win = getWin();
        const hljs = getHljs();
        const VCPIcons = win?.VCPIcons || globalThis.VCPIcons || null;
        const initialRowKey = step.viewerRowKey || `tool-result:${step.index}`;
        activeModal = openToolRecordViewerModal({
            items: state.viewerItems,
            initialItemKey: state.viewerItemKey,
            initialRowKey,
            sessionKey: state.sessionKey,
            viewMode: 'message',
            fetchRecords: ({ sessionKey, ids, forceRefresh }) => fetchRecordsWithCache(sessionKey, ids, { forceRefresh }),
            win,
            doc,
            VCPIcons,
            hljs,
            onClose: () => {
                activeModal = null;
            }
        });
    }

    function openFromChip(chipEl, { messageItem, message = null } = {}) {
        const doc = getDoc();
        if (!doc || !chipEl || !messageItem) return false;
        const win = getWin();
        const sel = win?.getSelection?.();
        const selectedText = sel?.toString?.() || '';
        if (selectedText.trim()) {
            let overlapsChip = false;
            if (sel?.rangeCount > 0) {
                for (let i = 0; i < sel.rangeCount; i++) {
                    const range = sel.getRangeAt(i);
                    if (typeof range?.intersectsNode === 'function') {
                        if (range.intersectsNode(chipEl)) {
                            overlapsChip = true;
                            break;
                        }
                    } else if (typeof sel.containsNode === 'function' && sel.containsNode(chipEl, true)) {
                        overlapsChip = true;
                        break;
                    }
                }
            } else if (typeof sel?.containsNode === 'function') {
                overlapsChip = sel.containsNode(chipEl, true);
            }
            if (overlapsChip) return false;
        }

        if (activeCard && !activeCard.cardEl?.isConnected) {
            closeMicrocard();
        }

        // 再次点击当前已展开的同一胶囊：收起微卡
        if (activeCard && activeCard.chipEl === chipEl && activeCard.cardEl.isConnected) {
            closeMicrocard();
            return true;
        }

        const selectedItem = refs.currentSelectedItemRef?.get?.() || null;
        const topicId = refs.currentTopicIdRef?.get?.() || '';
        const session = collectMessageSummarySession({
            messageItem,
            message,
            clickedChip: chipEl,
            selectedItem,
            topicId
        });
        if (!session) return false;

        // 同一消息内切换胶囊：原地复用当前微卡与宿主迁移
        if (activeCard && activeCard.messageItem === messageItem && activeCard.cardEl.isConnected) {
            activeCard.steps = session.steps;
            activeCard.viewerItemKey = session.viewerItemKey;
            activeCard.viewerItems = session.viewerItems;
            activeCard.sessionKey = session.sessionKey;
            activeCard.activeIndex = session.activeIndex;
            activeCard.outputChunkCount = 0;
            resetCopyFeedback(activeCard.ui?.copyBtn);
            syncMicrocardHost(activeCard);
            void loadStepRecord(activeCard, session.activeIndex);
            return true;
        }

        closeMicrocard();

        const state = {
            messageItem,
            bubbleEl: null,
            chipEl: null,
            cardEl: null,
            steps: session.steps,
            activeIndex: session.activeIndex,
            sessionKey: session.sessionKey,
            viewerItemKey: session.viewerItemKey,
            viewerItems: session.viewerItems,
            requestSeq: 0,
            isLoading: false,
            lastFetchResp: null,
            inputCollapsed: false,
            outputChunkCount: 0,
            outputChunkInfo: null,
            currentOutputText: '',
            ui: null
        };
        state.cardEl = buildMicrocardDom(doc, state);
        activeCard = state;
        syncMicrocardHost(state);
        void loadStepRecord(state, session.activeIndex);
        return true;
    }

    return {
        openFromChip,
        closeMicrocard,
        closeAll: () => {
            closeMicrocard();
            closeBigScreenModal();
        },
        cleanupForMessage: (messageItem) => {
            if (!messageItem || !activeCard) return;
            if (activeCard.messageItem === messageItem || !activeCard.cardEl?.isConnected) {
                closeMicrocard();
            }
        },
        hasOpenMicrocardIn: (contentEl) => {
            if (!contentEl || !activeCard?.cardEl?.isConnected) return false;
            return contentEl.contains(activeCard.cardEl);
        },
        dispose: () => {
            closeMicrocard();
            closeBigScreenModal();
            recordCache.clear();
        }
    };
}
