// modules/ui-system/tool-record-viewer-modal.js
import { messageContent, toolHasError } from './side-pane/modelTrajectoryModel.js';
import { extractHostedCallInfo } from '../renderer/hostedToolSummary.js';
import { extractToolCallHighlights } from '../renderer/toolCallSummaryExtractor.js';

function h(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
}

function makeIcon(doc, iconsApi, name, className) {
    if (iconsApi?.create) {
        const el = iconsApi.create(name, { className, size: 14 });
        if (el) return el;
    }
    const span = doc.createElement('span');
    span.className = className ? `vcp-ui-icon ${className}` : 'vcp-ui-icon';
    span.textContent = name;
    span.setAttribute('aria-hidden', 'true');
    return span;
}

function formatTurnLabel(item, turnNumber) {
    const model = item?.record?.request?.model || item?.record?.response?.modelId || '';
    const ts = item?.record?.startedAt ? new Date(item.record.startedAt) : null;
    const timeStr = ts && !Number.isNaN(ts.getTime())
        ? `${String(ts.getHours()).padStart(2, '0')}:${String(ts.getMinutes()).padStart(2, '0')}:${String(ts.getSeconds()).padStart(2, '0')}`
        : '';
    return [`#${turnNumber}`, model, timeStr].filter(Boolean).join(' · ');
}

function formatLocalCallInput(message) {
    const raw = messageContent(message);
    if (!raw) return '';
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            return JSON.stringify(parsed, null, 2);
        }
    } catch {
        // 截断或非 JSON 原样保留
    }
    return raw;
}

const INITIAL_CHUNK_LINES = 150;
const STEP_CHUNK_LINES = 100;
const MAX_CHUNK_CHARS = 24_576;

const TCR_GEOMETRY_STORAGE_KEY = 'vcp.toolRecordViewer.floatingGeometry.v1';
const TCR_SPLIT_STORAGE_KEY = 'vcp.toolRecordViewer.splitRatio.v1';
const TCR_WRAP_STORAGE_KEY = 'vcp.toolRecordViewer.wrapState.v1';
const TCR_FONT_SIZE_STORAGE_KEY = 'vcp.toolRecordViewer.fontSize.v1';
const TCR_RAIL_STORAGE_KEY = 'vcp.toolRecordViewer.railOpen.v1';
const TCR_RAIL_WIDTH_STORAGE_KEY = 'vcp.toolRecordViewer.railWidth.v1';
const TCR_DEFAULT_FONT_SIZE = 12;
const TCR_MIN_FONT_SIZE = 10;
const TCR_MAX_FONT_SIZE = 24;
const TCR_WHEEL_STEP_THRESHOLD = 48;
const TCR_MIN_WIDTH = 420;
const TCR_MIN_HEIGHT = 320;
const TCR_DEFAULT_WIDTH = 1040;
const TCR_DEFAULT_HEIGHT = 720;
const TCR_COMPACT_BREAKPOINT = 680;
const TCR_RAIL_DEFAULT_WIDTH = 224;
const TCR_RAIL_MIN_WIDTH = 160;
const TCR_RAIL_MAX_WIDTH = 420;
const TCR_AUTO_RAIL_MIN_WIDTH = 760;

function clampPaneFontSize(size) {
    const num = Number(size);
    if (!Number.isFinite(num)) return TCR_DEFAULT_FONT_SIZE;
    return Math.round(Math.min(TCR_MAX_FONT_SIZE, Math.max(TCR_MIN_FONT_SIZE, num)));
}

function readStorageJson(win, key, fallback = null) {
    try {
        const raw = win?.localStorage?.getItem?.(key);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        return parsed ?? fallback;
    } catch {
        return fallback;
    }
}

function writeStorageJson(win, key, value) {
    try {
        win?.localStorage?.setItem?.(key, JSON.stringify(value));
    } catch {
        // 隐私模式或无 localStorage 时静默忽略
    }
}

function getViewportSize(win) {
    const vw = Math.max(320, Number(win?.innerWidth) || 1280);
    const vh = Math.max(240, Number(win?.innerHeight) || 800);
    return { vw, vh };
}

function clampViewerSize(win, width, height) {
    const { vw, vh } = getViewportSize(win);
    const maxWidth = Math.max(280, vw - 16);
    const maxHeight = Math.max(220, vh - 16);
    const minWidth = Math.min(TCR_MIN_WIDTH, maxWidth);
    const minHeight = Math.min(TCR_MIN_HEIGHT, maxHeight);
    return {
        width: Math.round(Math.min(maxWidth, Math.max(minWidth, Number(width) || TCR_DEFAULT_WIDTH))),
        height: Math.round(Math.min(maxHeight, Math.max(minHeight, Number(height) || TCR_DEFAULT_HEIGHT)))
    };
}

function clampViewerPosition(win, left, top, width, height) {
    const { vw, vh } = getViewportSize(win);
    const w = Math.max(200, Number(width) || TCR_DEFAULT_WIDTH);
    const minVisibleX = Math.min(140, w);
    const minLeft = -(w - minVisibleX);
    const maxLeft = Math.max(minLeft, vw - minVisibleX);
    const minTop = 4;
    const maxTop = Math.max(minTop, vh - Math.min(52, Number(height) || 52));
    return {
        left: Math.round(Math.min(maxLeft, Math.max(minLeft, Number(left)))),
        top: Math.round(Math.min(maxTop, Math.max(minTop, Number(top))))
    };
}

function formatByteEstimate(charCount) {
    if (charCount < 1024) return `${charCount} B`;
    return `${(charCount / 1024).toFixed(1)} KB`;
}

export function splitTextIntoChunks(
    text,
    {
        initialMaxLines = INITIAL_CHUNK_LINES,
        stepMaxLines = STEP_CHUNK_LINES,
        maxChunkChars = MAX_CHUNK_CHARS
    } = {}
) {
    const raw = typeof text === 'string' ? text : '';
    const normalized = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    if (!normalized) {
        return { totalLines: 0, totalChars: raw.length, chunks: [{ text: raw, startLine: 1, endLine: 0, lineCount: 0, charCount: raw.length }] };
    }
    const lines = normalized.split('\n');
    const chunks = [];
    let idx = 0;

    while (idx < lines.length) {
        const isFirst = chunks.length === 0;
        const maxLines = isFirst ? initialMaxLines : stepMaxLines;
        const firstLine = lines[idx];

        if (firstLine.length > maxChunkChars) {
            for (let pos = 0; pos < firstLine.length; pos += maxChunkChars) {
                const slice = firstLine.slice(pos, pos + maxChunkChars);
                chunks.push({
                    text: slice,
                    startLine: idx + 1,
                    endLine: idx + 1,
                    lineCount: 1,
                    charCount: slice.length,
                    partialLongLine: true
                });
            }
            idx += 1;
            continue;
        }

        const startIdx = idx;
        let charSum = 0;
        const picked = [];
        while (idx < lines.length && picked.length < maxLines) {
            const line = lines[idx];
            const addLen = picked.length > 0 ? line.length + 1 : line.length;
            if (picked.length > 0 && charSum + addLen > maxChunkChars) break;
            picked.push(line);
            charSum += addLen;
            idx += 1;
        }

        const chunkText = picked.join('\n');
        chunks.push({
            text: chunkText,
            startLine: startIdx + 1,
            endLine: idx,
            lineCount: picked.length,
            charCount: chunkText.length,
            partialLongLine: false
        });
    }

    return { totalLines: lines.length, totalChars: raw.length, chunks };
}

function formatHostHeader(result, index) {
    const label = result.hostLabel || result.hostId || `主机 ${index + 1}`;
    const failed = result.success === false
        || result.status === 'error'
        || result.status === 'failed'
        || result.status === 'timeout'
        || (typeof result.exitCode === 'number' && result.exitCode !== 0);
    const status = result.status === 'timeout' ? '超时' : (failed ? '失败' : '成功');
    const exitPart = result.exitCode !== undefined && result.exitCode !== null ? `exit: ${result.exitCode}` : '';
    const durPart = Number.isFinite(result.durationMs) ? `${result.durationMs}ms` : '';
    return `[${[label, status, exitPart, durPart].filter(Boolean).join(' | ')}]`;
}

export function formatToolPayloadText(value, { rawJson = false } = {}) {
    if (value == null) return '';
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!rawJson && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
            try {
                return JSON.stringify(JSON.parse(trimmed), null, 2);
            } catch {
                return value;
            }
        }
        return value;
    }
    if (!rawJson && typeof value === 'object') {
        // 如 LinuxShellExecutor：content[] 含给 AI 的 100 行截断摘要，而 results[].output 保存完整未截断终端输出
        if (Array.isArray(value.results) && value.results.some(r => r && typeof r === 'object' && (
            typeof r.output === 'string'
            || typeof r.stdout === 'string'
            || ((typeof r.error === 'string' || typeof r.stderr === 'string') && ('hostId' in r || 'exitCode' in r || 'success' in r))
        ))) {
            const sections = value.results.map((r, i) => {
                const body = typeof r.output === 'string'
                    ? r.output
                    : (typeof r.stdout === 'string' ? r.stdout : '');
                const errText = typeof r.error === 'string' && r.error.trim()
                    ? `\n[错误输出]\n${r.error.trim()}`
                    : (typeof r.stderr === 'string' && r.stderr.trim() ? `\n[stderr]\n${r.stderr.trim()}` : '');
                const header = formatHostHeader(r, i);
                if (!body && !errText) return `${header}\n（无输出）`;
                return `${header}\n${body}${errText}`.trimEnd();
            }).filter(Boolean);
            if (sections.length) return sections.join('\n\n────────────────────\n\n');
        }
        const contentBlocks = Array.isArray(value)
            ? value
            : (Array.isArray(value.content) ? value.content : null);
        if (contentBlocks && contentBlocks.some(b => b && typeof b === 'object' && typeof b.type === 'string')) {
            const parts = [];
            for (const block of contentBlocks) {
                if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
                    parts.push(block.text);
                } else {
                    parts.push(JSON.stringify(block, null, 2));
                }
            }
            const joined = parts.filter(Boolean).join('\n\n---\n\n');
            if (joined) return joined;
        }
    }
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

export function buildToolViewerIndex(items = []) {
    const entries = [];
    const turns = [];

    (Array.isArray(items) ? items : []).forEach((item, idx) => {
        const turnNumber = idx + 1;
        const outputRows = Array.isArray(item?.outputRows) ? item.outputRows : [];
        const callByKey = new Map();
        const pairedCallKeys = new Set();

        for (const row of outputRows) {
            if (row?.visualRole === 'tool-call') {
                callByKey.set(row.key, row);
            }
        }

        const turnEntries = [];
        for (const row of outputRows) {
            if (row?.visualRole !== 'tool-result') continue;
            const part = row.message?.parts?.find(p => p.kind === 'tool-result') || {};
            const pairedRow = part.pairedToolCallKey ? callByKey.get(part.pairedToolCallKey) : null;
            if (part.pairedToolCallKey) pairedCallKeys.add(part.pairedToolCallKey);
            const entry = {
                itemKey: item.key,
                turnNumber,
                turnLabel: formatTurnLabel(item, turnNumber),
                roundIndex: row.subRound?.index ?? ((part.batchIndex ?? 0) + 1),
                roundLabel: row.subRound?.label || `Round ${(part.batchIndex ?? 0) + 1}`,
                rowKey: row.key,
                toolName: part.toolName || pairedRow?.message?.parts?.[0]?.toolName || '未知工具',
                status: part.status || (toolHasError(row.message) ? 'failure' : 'success'),
                statusText: part.statusText || (toolHasError(row.message) ? '失败' : '成功'),
                isError: toolHasError(row.message),
                tcrId: part.tcrId || null,
                toolCallId: part.toolCallId || null,
                pairedToolCallKey: part.pairedToolCallKey || null,
                localInputText: pairedRow ? formatLocalCallInput(pairedRow.message) : '',
                localOutputText: messageContent(row.message),
                pendingCallOnly: false
            };
            turnEntries.push(entry);
        }

        // 未返回结果的进行中或静默 tool-call（无配对 tool-result）也补入索引便于查看入参
        for (const row of outputRows) {
            if (row?.visualRole !== 'tool-call' || pairedCallKeys.has(row.key)) continue;
            const part = row.message?.parts?.[0] || {};
            const { realToolName } = extractHostedCallInfo(part);
            const entry = {
                itemKey: item.key,
                turnNumber,
                turnLabel: formatTurnLabel(item, turnNumber),
                roundIndex: row.subRound?.index ?? 1,
                roundLabel: row.subRound?.label || 'Round 1',
                rowKey: row.key,
                toolName: realToolName || part.toolName || '工具调用',
                status: 'pending',
                statusText: '无返回摘要 / 进行中',
                isError: false,
                tcrId: null,
                toolCallId: part.toolCallId || null,
                pairedToolCallKey: row.key,
                localInputText: formatLocalCallInput(row.message),
                localOutputText: '（本次调用尚无返回摘要或以静默模式成功执行）',
                pendingCallOnly: true
            };
            turnEntries.push(entry);
        }

        // 按 Round 升序重排（同一 Round 内先展示有结果项，再展示静默/进行中调用），保证上/下 Round 导航严格单调
        turnEntries.sort((a, b) => {
            if (a.roundIndex !== b.roundIndex) return a.roundIndex - b.roundIndex;
            if (a.pendingCallOnly !== b.pendingCallOnly) return a.pendingCallOnly ? 1 : -1;
            return 0;
        });
        for (const entry of turnEntries) entries.push(entry);

        if (turnEntries.length > 0) {
            turns.push({
                itemKey: item.key,
                turnNumber,
                turnLabel: formatTurnLabel(item, turnNumber),
                firstEntryIndex: entries.length - turnEntries.length,
                entryCount: turnEntries.length,
                tcrIds: [...new Set(turnEntries.map(e => e.tcrId).filter(Boolean))]
            });
        }
    });

    return { entries, turns };
}

export function isLikelyJsonText(text, { allowTruncated = false } = {}) {
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const startsLikeJson = trimmed.startsWith('{') || trimmed.startsWith('[');
    if (!startsLikeJson) return false;

    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        if (trimmed.length <= 300_000) {
            try {
                const parsed = JSON.parse(trimmed);
                return Boolean(parsed && typeof parsed === 'object');
            } catch {
                // 非法 JSON 不按纯 JSON 上色，除非允许截断 JSON 且形态高度匹配
            }
        } else {
            return true;
        }
    }

    if (allowTruncated) {
        return /^\{\s*"[^"\n]{1,64}"\s*:/u.test(trimmed) || /^\[\s*(?:\{|"|-?\d|true|false|null)/u.test(trimmed);
    }
    return false;
}

function collectSearchRanges(text, query) {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery || !text) return [];
    const lowerText = text.toLowerCase();
    const lowerQuery = cleanQuery.toLowerCase();
    const ranges = [];
    let idx = lowerText.indexOf(lowerQuery, 0);
    while (idx !== -1 && ranges.length < 500) {
        ranges.push([idx, idx + cleanQuery.length]);
        idx = lowerText.indexOf(lowerQuery, idx + cleanQuery.length);
    }
    return ranges;
}

function buildHighlightedJsonFragment(doc, text, ranges, hljs, markGroupsOut) {
    if (!hljs?.highlight || !text || text.length > MAX_CHUNK_CHARS) return null;
    let html = '';
    try {
        html = hljs.highlight(text, { language: 'json', ignoreIllegals: true })?.value || '';
    } catch {
        return null;
    }
    if (!html) return null;

    const tpl = doc.createElement('template');
    tpl.innerHTML = html;
    if (tpl.content.textContent !== text) return null;

    const rootFrag = doc.createDocumentFragment();
    let offset = 0;

    const walk = (srcNode, destParent) => {
        for (const child of srcNode.childNodes) {
            if (child.nodeType === 3) {
                const segText = child.nodeValue || '';
                const segStart = offset;
                const segEnd = segStart + segText.length;
                offset = segEnd;
                if (!ranges.length) {
                    destParent.appendChild(doc.createTextNode(segText));
                    continue;
                }
                let cursor = segStart;
                for (let rIdx = 0; rIdx < ranges.length; rIdx += 1) {
                    const [rStart, rEnd] = ranges[rIdx];
                    if (rEnd <= cursor) continue;
                    if (rStart >= segEnd) break;
                    if (rStart > cursor) {
                        destParent.appendChild(doc.createTextNode(segText.slice(cursor - segStart, rStart - segStart)));
                    }
                    const hitStart = Math.max(cursor, rStart);
                    const hitEnd = Math.min(segEnd, rEnd);
                    const mark = doc.createElement('mark');
                    mark.className = 'tcr-viewer-mark';
                    mark.textContent = segText.slice(hitStart - segStart, hitEnd - segStart);
                    destParent.appendChild(mark);
                    if (!markGroupsOut[rIdx]) markGroupsOut[rIdx] = [];
                    markGroupsOut[rIdx].push(mark);
                    cursor = hitEnd;
                }
                if (cursor < segEnd) {
                    destParent.appendChild(doc.createTextNode(segText.slice(cursor - segStart)));
                }
            } else if (child.nodeType === 1) {
                if (child.tagName === 'SPAN') {
                    const span = doc.createElement('span');
                    if (child.className) span.className = child.className;
                    walk(child, span);
                    destParent.appendChild(span);
                } else {
                    walk(child, destParent);
                }
            }
        }
    };

    walk(tpl.content, rootFrag);
    return rootFrag;
}

export function renderHighlightedPre(doc, preEl, text, query, markGroupsOut, { hljs = null, isJson = false } = {}) {
    preEl.textContent = '';
    preEl.classList.toggle('hljs', Boolean(isJson && hljs?.highlight));
    if (!text) return;

    const ranges = collectSearchRanges(text, query);
    if (isJson && hljs?.highlight) {
        const jsonFrag = buildHighlightedJsonFragment(doc, text, ranges, hljs, markGroupsOut);
        if (jsonFrag) {
            preEl.appendChild(jsonFrag);
            return;
        }
    }

    if (!ranges.length) {
        preEl.textContent = text;
        return;
    }
    let cursor = 0;
    const frag = doc.createDocumentFragment();
    for (let rIdx = 0; rIdx < ranges.length; rIdx += 1) {
        const [start, end] = ranges[rIdx];
        if (start > cursor) frag.appendChild(doc.createTextNode(text.slice(cursor, start)));
        const mark = doc.createElement('mark');
        mark.className = 'tcr-viewer-mark';
        mark.textContent = text.slice(start, end);
        frag.appendChild(mark);
        markGroupsOut[rIdx] = [mark];
        cursor = end;
    }
    if (cursor < text.length) frag.appendChild(doc.createTextNode(text.slice(cursor)));
    preEl.appendChild(frag);
}

export function openToolRecordViewerModal({
    items = [],
    initialItemKey = null,
    initialRowKey = null,
    sessionKey = '',
    viewMode = 'trajectory',
    fetchRecords = null,
    win = globalThis.window,
    doc = globalThis.document,
    VCPIcons = globalThis.VCPIcons || win?.VCPIcons,
    hljs = globalThis.hljs || win?.hljs,
    onClose = null
} = {}) {
    if (!doc?.body) return null;

    const isMessageMode = viewMode === 'message';
    const index = buildToolViewerIndex(items);
    if (!index.entries.length) return null;

    let activeIdx = index.entries.findIndex(e => e.itemKey === initialItemKey && e.rowKey === initialRowKey);
    if (activeIdx === -1 && initialItemKey) {
        activeIdx = index.entries.findIndex(e => e.itemKey === initialItemKey);
    }
    if (activeIdx === -1) activeIdx = 0;

    let layoutMode = 'split'; // split | input | output
    let rawJsonMode = false;
    let searchQuery = '';
    let activeMarkIdx = -1;
    let closed = false;
    let currentWindowWidth = TCR_DEFAULT_WIDTH;
    const savedRailPref = readStorageJson(win, TCR_RAIL_STORAGE_KEY, null);
    let railPinnedPref = typeof savedRailPref === 'boolean' ? savedRailPref : null;
    const savedRailWidth = readStorageJson(win, TCR_RAIL_WIDTH_STORAGE_KEY, null);
    let railWidth = (typeof savedRailWidth === 'number' && Number.isFinite(savedRailWidth))
        ? Math.min(TCR_RAIL_MAX_WIDTH, Math.max(TCR_RAIL_MIN_WIDTH, Math.round(savedRailWidth)))
        : TCR_RAIL_DEFAULT_WIDTH;

    const loadingTurns = new Set();
    const turnBannerMessages = new Map();
    const copyTimers = new WeakMap();

    const recordMap = new Map();
    const fetchedTurns = new Set();

    const scopeHost = h(doc, 'div', 'vcp-ui-scope tcr-viewer-scope modal modal-floating-nonmodal active');
    scopeHost.setAttribute('data-tcr-floating', 'true');
    const shell = h(doc, 'section', 'tcr-viewer-shell tcr-viewer-window');
    shell.setAttribute('role', 'dialog');
    shell.setAttribute('aria-modal', 'false');
    shell.setAttribute('aria-label', '工具调用详情查看器');
    shell.dataset.layout = layoutMode;
    shell.dataset.viewMode = isMessageMode ? 'message' : 'trajectory';

    // 第一层：macOS 风格毛玻璃拖拽标题栏
    const titleBar = h(doc, 'header', 'tcr-viewer-titlebar');
    const titleLeft = h(doc, 'div', 'tcr-viewer-title-left');
    const statusDot = h(doc, 'span', 'tcr-viewer-status-dot');
    statusDot.setAttribute('aria-hidden', 'true');
    const toolTitle = h(doc, 'span', 'tcr-viewer-tool-title');
    const statusChip = h(doc, 'span', 'tcr-viewer-chip');
    const durationChip = h(doc, 'span', 'tcr-viewer-chip');
    const sourceChip = h(doc, 'span', 'tcr-viewer-chip');
    const tcrIdChip = h(doc, 'span', 'tcr-viewer-chip tcr-viewer-mono');
    const copyIdBtn = h(doc, 'button', 'tcr-viewer-btn');
    copyIdBtn.type = 'button';
    copyIdBtn.dataset.tcrNoDrag = 'true';
    copyIdBtn.append(makeIcon(doc, VCPIcons, 'content_copy'), h(doc, 'span', 'tcr-viewer-btn-label', '复制ID'));
    titleLeft.append(statusDot, toolTitle, statusChip, durationChip, sourceChip, tcrIdChip, copyIdBtn);

    const titleActions = h(doc, 'div', 'tcr-viewer-title-actions');
    const toolNavInline = h(doc, 'div', 'tcr-viewer-step-inline');
    toolNavInline.dataset.tcrNoDrag = 'true';
    const prevToolBtn = h(doc, 'button', 'tcr-viewer-btn tcr-viewer-icon-btn');
    prevToolBtn.type = 'button';
    prevToolBtn.dataset.tcrNav = 'prev-tool';
    prevToolBtn.title = '上一步 (Alt+←)';
    prevToolBtn.setAttribute('aria-label', '上一步');
    prevToolBtn.appendChild(makeIcon(doc, VCPIcons, 'chevron_left'));
    const toolCounter = h(doc, 'span', 'tcr-viewer-chip tcr-viewer-step-counter', '1 / 1');
    const nextToolBtn = h(doc, 'button', 'tcr-viewer-btn tcr-viewer-icon-btn');
    nextToolBtn.type = 'button';
    nextToolBtn.dataset.tcrNav = 'next-tool';
    nextToolBtn.title = '下一步 (Alt+→)';
    nextToolBtn.setAttribute('aria-label', '下一步');
    nextToolBtn.appendChild(makeIcon(doc, VCPIcons, 'chevron_right'));
    toolNavInline.append(prevToolBtn, toolCounter, nextToolBtn);

    const rawToggleBtn = h(doc, 'button', 'tcr-viewer-btn', '原始JSON');
    rawToggleBtn.type = 'button';
    rawToggleBtn.dataset.tcrAction = 'toggle-raw';
    rawToggleBtn.dataset.tcrNoDrag = 'true';

    const refreshBtn = h(doc, 'button', 'tcr-viewer-btn');
    refreshBtn.type = 'button';
    refreshBtn.dataset.tcrAction = 'refresh';
    refreshBtn.dataset.tcrNoDrag = 'true';
    refreshBtn.title = '从服务端重新拉取当前记录';
    refreshBtn.append(makeIcon(doc, VCPIcons, 'refresh'), h(doc, 'span', null, '刷新'));

    const closeBtn = h(doc, 'button', 'tcr-viewer-close-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.tcrAction = 'close';
    closeBtn.dataset.tcrNoDrag = 'true';
    closeBtn.title = '关闭 (Esc)';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';
    titleActions.append(toolNavInline, rawToggleBtn, refreshBtn, closeBtn);
    titleBar.append(titleLeft, titleActions);

    // 第二层：精简控制栏（步骤流开关 + 分段视图 + 查找 + 轮次切换[仅轨迹模式]）
    const toolbar = h(doc, 'div', 'tcr-viewer-toolbar');

    const railToggleBtn = h(doc, 'button', 'tcr-viewer-btn tcr-viewer-rail-toggle');
    railToggleBtn.type = 'button';
    railToggleBtn.dataset.tcrAction = 'toggle-rail';
    railToggleBtn.title = '展开或收起左侧步骤流';
    railToggleBtn.append(makeIcon(doc, VCPIcons, 'view_agenda'), h(doc, 'span', null, '步骤流'));

    const segmented = h(doc, 'div', 'tcr-viewer-segmented');
    segmented.setAttribute('role', 'group');
    segmented.setAttribute('aria-label', '视图布局');
    const layoutBtnSplit = h(doc, 'button', 'tcr-viewer-btn is-active', '双栏');
    layoutBtnSplit.type = 'button';
    layoutBtnSplit.dataset.tcrLayout = 'split';
    const layoutBtnInput = h(doc, 'button', 'tcr-viewer-btn', '仅输入');
    layoutBtnInput.type = 'button';
    layoutBtnInput.dataset.tcrLayout = 'input';
    const layoutBtnOutput = h(doc, 'button', 'tcr-viewer-btn', '仅输出');
    layoutBtnOutput.type = 'button';
    layoutBtnOutput.dataset.tcrLayout = 'output';
    segmented.append(layoutBtnSplit, layoutBtnInput, layoutBtnOutput);

    // 查找条
    const searchWrap = h(doc, 'div', 'tcr-viewer-search-wrap');
    searchWrap.appendChild(makeIcon(doc, VCPIcons, 'search'));
    const searchInput = h(doc, 'input', 'tcr-viewer-search-input');
    searchInput.type = 'search';
    searchInput.placeholder = '查找入参/输出...';
    searchInput.setAttribute('aria-label', '在当前工具输入与输出中查找');
    const searchCount = h(doc, 'span', 'tcr-viewer-chip', '0/0');
    const searchPrevBtn = h(doc, 'button', 'tcr-viewer-btn');
    searchPrevBtn.type = 'button';
    searchPrevBtn.title = '上一个匹配';
    searchPrevBtn.appendChild(makeIcon(doc, VCPIcons, 'chevron_left'));
    const searchNextBtn = h(doc, 'button', 'tcr-viewer-btn');
    searchNextBtn.type = 'button';
    searchNextBtn.title = '下一个匹配';
    searchNextBtn.appendChild(makeIcon(doc, VCPIcons, 'chevron_right'));
    searchWrap.append(searchInput, searchCount, searchPrevBtn, searchNextBtn);

    const spacer = h(doc, 'span', 'tcr-viewer-spacer');

    const turnGroup = h(doc, 'div', 'tcr-viewer-nav-group');
    turnGroup.hidden = isMessageMode;
    const prevTurnBtn = h(doc, 'button', 'tcr-viewer-btn');
    prevTurnBtn.type = 'button';
    prevTurnBtn.dataset.tcrNav = 'prev-turn';
    prevTurnBtn.title = '上一主对话轮次';
    prevTurnBtn.append(makeIcon(doc, VCPIcons, 'chevron_left'), h(doc, 'span', null, '上轮'));

    const turnSelect = h(doc, 'select', 'tcr-viewer-turn-select');
    turnSelect.dataset.tcrNav = 'turn-select';
    turnSelect.setAttribute('aria-label', '选择主对话轮次');
    for (const turn of index.turns) {
        const opt = h(doc, 'option', null, `${turn.turnLabel} (${turn.entryCount}项)`);
        opt.value = String(turn.itemKey);
        turnSelect.appendChild(opt);
    }

    const nextTurnBtn = h(doc, 'button', 'tcr-viewer-btn');
    nextTurnBtn.type = 'button';
    nextTurnBtn.dataset.tcrNav = 'next-turn';
    nextTurnBtn.title = '下一主对话轮次';
    nextTurnBtn.append(h(doc, 'span', null, '下轮'), makeIcon(doc, VCPIcons, 'chevron_right'));
    turnGroup.append(prevTurnBtn, turnSelect, nextTurnBtn);

    toolbar.append(railToggleBtn, segmented, searchWrap, spacer, turnGroup);

    // 状态提示条（降级/凭据/加载说明）
    const statusBanner = h(doc, 'div', 'tcr-viewer-status-banner');
    statusBanner.hidden = true;
    const statusBannerText = h(doc, 'span', null, '');
    const statusRetryBtn = h(doc, 'button', 'tcr-viewer-btn', '重试拉取');
    statusRetryBtn.type = 'button';
    statusBanner.append(statusBannerText, statusRetryBtn);

    // 左右对照主区域
    const savedWrap = readStorageJson(win, TCR_WRAP_STORAGE_KEY, {});
    const wrapState = {
        input: savedWrap?.input !== false,
        output: savedWrap?.output !== false
    };
    const savedFontSize = readStorageJson(win, TCR_FONT_SIZE_STORAGE_KEY, {});
    const fontSizeState = {
        input: clampPaneFontSize(savedFontSize?.input),
        output: clampPaneFontSize(savedFontSize?.output)
    };
    const savedSplit = readStorageJson(win, TCR_SPLIT_STORAGE_KEY, null);
    let splitRatio = (typeof savedSplit === 'number' && Number.isFinite(savedSplit))
        ? Math.min(0.8, Math.max(0.2, savedSplit))
        : 0.5;

    const workspace = h(doc, 'div', 'tcr-viewer-workspace');
    const railEl = h(doc, 'aside', 'tcr-viewer-rail');
    railEl.setAttribute('aria-label', '工具步骤流水线');
    const railHeader = h(doc, 'div', 'tcr-viewer-rail-head');
    const railTitle = h(doc, 'span', 'tcr-viewer-rail-title', '步骤流');
    const railCount = h(doc, 'span', 'tcr-viewer-chip', '0 步');
    railHeader.append(railTitle, railCount);
    const railList = h(doc, 'div', 'tcr-viewer-rail-list');
    railEl.append(railHeader, railList);

    const railResizer = h(doc, 'div', 'tcr-viewer-rail-resizer');
    railResizer.setAttribute('role', 'separator');
    railResizer.setAttribute('aria-orientation', 'vertical');
    railResizer.setAttribute('aria-label', '调整步骤流面板宽度（双击重置）');
    railResizer.title = '拖动调整步骤流宽度，双击复位';

    const panes = h(doc, 'div', 'tcr-viewer-panes');

    const inputPane = h(doc, 'section', 'tcr-viewer-pane');
    inputPane.dataset.pane = 'input';
    inputPane.dataset.wrap = String(wrapState.input);
    const inputHead = h(doc, 'div', 'tcr-viewer-pane-head');
    const inputHeadLeft = h(doc, 'div', 'tcr-viewer-pane-head-left');
    const inputTitle = h(doc, 'span', 'tcr-viewer-pane-title', '输入参数（callContent）');
    const inputHeadMeta = h(doc, 'span', 'tcr-viewer-pane-meta');
    inputHeadLeft.append(inputTitle, inputHeadMeta);
    const inputHeadActions = h(doc, 'div', 'tcr-viewer-pane-actions');
    const copyInputBtn = h(doc, 'button', 'tcr-viewer-btn');
    copyInputBtn.type = 'button';
    copyInputBtn.append(makeIcon(doc, VCPIcons, 'content_copy'), h(doc, 'span', 'tcr-viewer-btn-label', '复制输入'));
    const wrapInputBtn = h(doc, 'button', `tcr-viewer-mini-btn${wrapState.input ? ' is-active' : ''}`, '换行');
    wrapInputBtn.type = 'button';
    wrapInputBtn.dataset.tcrWrap = 'input';
    wrapInputBtn.setAttribute('aria-pressed', String(wrapState.input));
    wrapInputBtn.title = '切换长行自动换行';
    const fontResetInputBtn = h(doc, 'button', 'tcr-viewer-mini-btn tcr-viewer-font-reset');
    fontResetInputBtn.type = 'button';
    fontResetInputBtn.dataset.tcrFontReset = 'input';
    fontResetInputBtn.title = '点击复位默认字号 (Ctrl+0)';
    fontResetInputBtn.hidden = fontSizeState.input === TCR_DEFAULT_FONT_SIZE;
    fontResetInputBtn.textContent = `${fontSizeState.input}px`;
    inputHeadActions.append(copyInputBtn, wrapInputBtn, fontResetInputBtn);
    inputHead.append(inputHeadLeft, inputHeadActions);

    const inputBody = h(doc, 'div', 'tcr-viewer-pane-body');
    const inputChunkBar = h(doc, 'div', 'tcr-viewer-chunk-bar');
    inputChunkBar.hidden = true;
    const inputChunkMeta = h(doc, 'span', 'tcr-viewer-chunk-meta');
    const inputMoreBtn = h(doc, 'button', 'tcr-viewer-btn', '+100 行');
    inputMoreBtn.type = 'button';
    inputMoreBtn.dataset.tcrChunkAction = 'more-input';
    const inputAllBtn = h(doc, 'button', 'tcr-viewer-btn', '显示全部');
    inputAllBtn.type = 'button';
    inputAllBtn.dataset.tcrChunkAction = 'all-input';
    inputChunkBar.append(inputChunkMeta, inputMoreBtn, inputAllBtn);
    inputPane.append(inputHead, inputBody, inputChunkBar);

    const splitDivider = h(doc, 'div', 'tcr-viewer-split-resizer');
    splitDivider.setAttribute('role', 'separator');
    splitDivider.setAttribute('aria-orientation', 'vertical');
    splitDivider.setAttribute('aria-label', '调整输入输出分栏比例（双击重置）');
    splitDivider.title = '拖动调整左右比例，双击复位';

    const outputPane = h(doc, 'section', 'tcr-viewer-pane');
    outputPane.dataset.pane = 'output';
    outputPane.dataset.wrap = String(wrapState.output);
    const outputHead = h(doc, 'div', 'tcr-viewer-pane-head');
    const outputHeadLeft = h(doc, 'div', 'tcr-viewer-pane-head-left');
    const outputTitle = h(doc, 'span', 'tcr-viewer-pane-title', '完整输出（returnContent）');
    const outputHeadMeta = h(doc, 'span', 'tcr-viewer-pane-meta');
    outputHeadLeft.append(outputTitle, outputHeadMeta);
    const outputHeadActions = h(doc, 'div', 'tcr-viewer-pane-actions');
    const copyOutputBtn = h(doc, 'button', 'tcr-viewer-btn');
    copyOutputBtn.type = 'button';
    copyOutputBtn.append(makeIcon(doc, VCPIcons, 'content_copy'), h(doc, 'span', 'tcr-viewer-btn-label', '复制输出'));
    const wrapOutputBtn = h(doc, 'button', `tcr-viewer-mini-btn${wrapState.output ? ' is-active' : ''}`, '换行');
    wrapOutputBtn.type = 'button';
    wrapOutputBtn.dataset.tcrWrap = 'output';
    wrapOutputBtn.setAttribute('aria-pressed', String(wrapState.output));
    wrapOutputBtn.title = '切换长行自动换行';
    const fontResetOutputBtn = h(doc, 'button', 'tcr-viewer-mini-btn tcr-viewer-font-reset');
    fontResetOutputBtn.type = 'button';
    fontResetOutputBtn.dataset.tcrFontReset = 'output';
    fontResetOutputBtn.title = '点击复位默认字号 (Ctrl+0)';
    fontResetOutputBtn.hidden = fontSizeState.output === TCR_DEFAULT_FONT_SIZE;
    fontResetOutputBtn.textContent = `${fontSizeState.output}px`;
    outputHeadActions.append(copyOutputBtn, wrapOutputBtn, fontResetOutputBtn);
    outputHead.append(outputHeadLeft, outputHeadActions);
    const outputBody = h(doc, 'div', 'tcr-viewer-pane-body');
    const outputChunkBar = h(doc, 'div', 'tcr-viewer-chunk-bar');
    outputChunkBar.hidden = true;
    const outputChunkMeta = h(doc, 'span', 'tcr-viewer-chunk-meta');
    const outputMoreBtn = h(doc, 'button', 'tcr-viewer-btn', '+100 行');
    outputMoreBtn.type = 'button';
    outputMoreBtn.dataset.tcrChunkAction = 'more-output';
    const outputAllBtn = h(doc, 'button', 'tcr-viewer-btn', '显示全部');
    outputAllBtn.type = 'button';
    outputAllBtn.dataset.tcrChunkAction = 'all-output';
    outputChunkBar.append(outputChunkMeta, outputMoreBtn, outputAllBtn);
    outputPane.append(outputHead, outputBody, outputChunkBar);

    const resizeHandle = h(doc, 'div', 'floating-resize-handle tcr-viewer-resize-handle');
    resizeHandle.setAttribute('role', 'presentation');
    resizeHandle.title = '拖动调整窗口大小';

    panes.append(inputPane, splitDivider, outputPane);
    workspace.append(railEl, railResizer, panes);
    shell.append(titleBar, toolbar, statusBanner, workspace, resizeHandle);

    let currentInputText = '';
    let currentOutputText = '';
    let globalMatches = [];

    const createPaneState = (bodyEl, headMetaEl, chunkBarEl, chunkMetaEl, moreBtnEl, allBtnEl, emptyText, allowTruncatedJson = false) => ({
        bodyEl,
        headMetaEl,
        chunkBarEl,
        chunkMetaEl,
        moreBtnEl,
        allBtnEl,
        emptyText,
        allowTruncatedJson,
        lastText: null,
        lastQuery: null,
        isJson: false,
        split: splitTextIntoChunks(''),
        visibleChunks: 1,
        chunkMatches: [] // Array<Array<Array<markEl>>>
    });

    const inputPaneState = createPaneState(inputBody, inputHeadMeta, inputChunkBar, inputChunkMeta, inputMoreBtn, inputAllBtn, '（本次调用未记录本地入参）', true);
    const outputPaneState = createPaneState(outputBody, outputHeadMeta, outputChunkBar, outputChunkMeta, outputMoreBtn, outputAllBtn, '（暂无输出内容）', false);

    function collectChunkMatches(text, query) {
        const cleanQuery = typeof query === 'string' ? query.trim() : '';
        if (!cleanQuery || !text) return 0;
        const lowerText = text.toLowerCase();
        const lowerQuery = cleanQuery.toLowerCase();
        let count = 0;
        let idx = lowerText.indexOf(lowerQuery, 0);
        while (idx !== -1 && count < 500) {
            count += 1;
            idx = lowerText.indexOf(lowerQuery, idx + cleanQuery.length);
        }
        return count;
    }

    function updatePaneChunkBar(pane) {
        const { chunks, totalLines, totalChars } = pane.split;
        if (pane.visibleChunks >= chunks.length) {
            pane.chunkBarEl.hidden = true;
            return;
        }
        const shownEndLine = chunks[pane.visibleChunks - 1]?.endLine || 0;
        let shownChars = 0;
        for (let i = 0; i < pane.visibleChunks; i += 1) shownChars += chunks[i].charCount;
        const nextChunk = chunks[pane.visibleChunks];
        pane.chunkMetaEl.textContent = `已显示 ${shownEndLine} / ${totalLines} 行（${formatByteEstimate(shownChars)} / ${formatByteEstimate(totalChars)}）`;
        pane.moreBtnEl.textContent = nextChunk?.partialLongLine
            ? `+${formatByteEstimate(nextChunk.charCount)}`
            : `+${nextChunk?.lineCount || STEP_CHUNK_LINES} 行`;
        pane.chunkBarEl.hidden = false;
    }

    function appendChunkDom(pane, chunkIdx, query) {
        const chunk = pane.split.chunks[chunkIdx];
        const pre = h(doc, 'pre', 'tcr-viewer-pre');
        const markGroups = [];
        const isPlaceholder = chunkIdx === 0 && pane.split.totalChars === 0;
        renderHighlightedPre(
            doc,
            pre,
            isPlaceholder ? pane.emptyText : chunk.text,
            isPlaceholder ? '' : query,
            markGroups,
            { hljs, isJson: !isPlaceholder && pane.isJson }
        );
        pane.bodyEl.appendChild(pre);
        pane.chunkMatches[chunkIdx] = markGroups;
        let globalIdx = 0;
        for (const m of globalMatches) {
            if (m.pane === pane && m.chunkIdx === chunkIdx) {
                m.markEls = markGroups[globalIdx] || [];
                globalIdx += 1;
            }
        }
    }

    function syncPaneSourceText(pane, text) {
        if (pane.lastText === text) return;
        pane.lastText = text;
        pane.isJson = isLikelyJsonText(text, { allowTruncated: pane.allowTruncatedJson || rawJsonMode });
        pane.split = splitTextIntoChunks(text);
        pane.visibleChunks = 1;
    }

    function resetAndRenderPane(pane, text, query) {
        syncPaneSourceText(pane, text);
        pane.lastQuery = query;
        if (pane.headMetaEl) {
            pane.headMetaEl.textContent = pane.split.totalChars > 0
                ? `${pane.split.totalLines} 行 · ${formatByteEstimate(pane.split.totalChars)}`
                : '空';
        }
        pane.bodyEl.textContent = '';
        pane.chunkMatches = [];
        const limit = Math.min(pane.visibleChunks, pane.split.chunks.length);
        for (let i = 0; i < limit; i += 1) {
            appendChunkDom(pane, i, query);
        }
        updatePaneChunkBar(pane);
    }

    function expandPaneChunks(pane, targetCount) {
        const nextCount = Math.min(targetCount, pane.split.chunks.length);
        if (nextCount <= pane.visibleChunks) return;
        for (let i = pane.visibleChunks; i < nextCount; i += 1) {
            appendChunkDom(pane, i, searchQuery);
        }
        pane.visibleChunks = nextCount;
        updatePaneChunkBar(pane);
    }

    function updateMarkFocus() {
        for (let i = 0; i < globalMatches.length; i += 1) {
            const m = globalMatches[i];
            const current = i === activeMarkIdx;
            if (Array.isArray(m.markEls)) {
                for (const el of m.markEls) el.classList.toggle('is-current', current);
            }
        }
        searchCount.textContent = globalMatches.length
            ? `${activeMarkIdx + 1}/${globalMatches.length}`
            : '0/0';
        const active = activeMarkIdx >= 0 ? globalMatches[activeMarkIdx] : null;
        if (!active) return;
        if (active.chunkIdx >= active.pane.visibleChunks) {
            expandPaneChunks(active.pane, active.chunkIdx + 1);
            for (let i = 0; i < globalMatches.length; i += 1) {
                const current = i === activeMarkIdx;
                if (Array.isArray(globalMatches[i].markEls)) {
                    for (const el of globalMatches[i].markEls) el.classList.toggle('is-current', current);
                }
            }
        }
        const firstMark = Array.isArray(active.markEls) ? active.markEls[0] : null;
        if (firstMark?.scrollIntoView) {
            firstMark.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
    }

    let lastRailTurnKey = null;

    function getCurrentTurnStepIndices(itemKey) {
        const list = [];
        for (let i = 0; i < index.entries.length; i += 1) {
            if (index.entries[i].itemKey === itemKey) list.push(i);
        }
        return list;
    }

    function resolveRailVisible(stepCount, windowWidth) {
        if (railPinnedPref !== null) return railPinnedPref;
        return stepCount > 1 && windowWidth >= TCR_AUTO_RAIL_MIN_WIDTH;
    }

    function syncRailLayoutState(windowWidth, { scrollActiveIntoView = false } = {}) {
        const activeEntry = index.entries[activeIdx];
        const turnSteps = getCurrentTurnStepIndices(activeEntry.itemKey);
        const visible = resolveRailVisible(turnSteps.length, windowWidth);
        const effectiveRailWidth = Math.min(railWidth, Math.max(TCR_RAIL_MIN_WIDTH, windowWidth - 260));
        railEl.hidden = !visible;
        railResizer.hidden = !visible;
        if (visible) {
            railEl.style.width = `${effectiveRailWidth}px`;
            railEl.style.flexBasis = `${effectiveRailWidth}px`;
        }
        shell.dataset.rail = visible ? 'open' : 'closed';
        railToggleBtn.classList.toggle('is-active', visible);
        railToggleBtn.setAttribute('aria-pressed', String(visible));
        const effectiveWidth = Math.max(240, windowWidth - (visible ? effectiveRailWidth : 0));
        shell.dataset.compact = effectiveWidth <= TCR_COMPACT_BREAKPOINT ? 'true' : 'false';
        if (visible && scrollActiveIntoView) {
            const activeItem = railList.querySelector('.tcr-viewer-rail-item.is-active');
            activeItem?.scrollIntoView?.({ block: 'nearest' });
        }
        return { visible, effectiveWidth };
    }

    function renderRail({ scrollActiveIntoView = false } = {}) {
        const activeEntry = index.entries[activeIdx];
        const turnSteps = getCurrentTurnStepIndices(activeEntry.itemKey);
        const prevScroll = lastRailTurnKey === activeEntry.itemKey ? railList.scrollTop : 0;
        lastRailTurnKey = activeEntry.itemKey;

        railCount.textContent = `${turnSteps.length} 步`;
        railList.textContent = '';

        let lastRoundIdx = null;
        turnSteps.forEach((entryIdx, stepOrder) => {
            const step = index.entries[entryIdx];
            if (!isMessageMode && step.roundIndex !== lastRoundIdx) {
                lastRoundIdx = step.roundIndex;
                const divider = h(doc, 'div', 'tcr-viewer-rail-divider', `R${step.roundIndex}`);
                railList.appendChild(divider);
            }
            const remote = step.tcrId ? recordMap.get(step.tcrId) : null;
            const callPayload = remote?.callContent ?? step.localInputText;
            const displayToolName = remote?.toolName || step.toolName;
            const { headline } = extractToolCallHighlights(callPayload, displayToolName, { maxHeadlineLen: 34 });
            const isErr = remote ? remote.success === false : step.isError;

            const btn = h(doc, 'button', `tcr-viewer-rail-item${entryIdx === activeIdx ? ' is-active' : ''}`);
            btn.type = 'button';
            btn.dataset.tcrStepIndex = String(entryIdx);
            btn.title = headline && headline !== displayToolName ? `${displayToolName} · ${headline}` : displayToolName;

            const num = h(doc, 'span', 'tcr-viewer-rail-num', String(stepOrder + 1).padStart(2, '0'));
            const dot = h(doc, 'span', `tcr-viewer-rail-dot${isErr ? ' is-error' : (step.pendingCallOnly ? ' is-pending' : ' is-success')}`);
            dot.setAttribute('aria-hidden', 'true');
            const textCol = h(doc, 'span', 'tcr-viewer-rail-text');
            const nameEl = h(doc, 'span', 'tcr-viewer-rail-name', displayToolName);
            textCol.appendChild(nameEl);
            if (headline && headline !== displayToolName) {
                textCol.appendChild(h(doc, 'span', 'tcr-viewer-rail-sub', headline));
            }
            btn.append(num, dot, textCol);
            railList.appendChild(btn);
        });

        railList.scrollTop = prevScroll;
        if (scrollActiveIntoView) {
            const activeItem = railList.querySelector('.tcr-viewer-rail-item.is-active');
            activeItem?.scrollIntoView?.({ block: 'nearest' });
        }
    }

    function renderActive({ scrollRailIntoView = false } = {}) {
        const entry = index.entries[activeIdx];
        const remote = entry.tcrId ? recordMap.get(entry.tcrId) : null;
        const currentTurnPos = index.turns.findIndex(t => t.itemKey === entry.itemKey);

        turnSelect.value = String(entry.itemKey);
        prevTurnBtn.disabled = currentTurnPos <= 0;
        nextTurnBtn.disabled = currentTurnPos === -1 || currentTurnPos >= index.turns.length - 1;

        toolCounter.textContent = `${activeIdx + 1} / ${index.entries.length}`;
        prevToolBtn.disabled = activeIdx <= 0;
        nextToolBtn.disabled = activeIdx >= index.entries.length - 1;

        const displayToolName = remote?.toolName || entry.toolName;
        toolTitle.textContent = displayToolName;
        const isErr = remote ? remote.success === false : entry.isError;
        statusDot.classList.toggle('is-error', Boolean(isErr));
        statusDot.classList.toggle('is-success', !isErr && !entry.pendingCallOnly);
        statusDot.classList.toggle('is-pending', !isErr && Boolean(entry.pendingCallOnly));
        statusChip.textContent = remote?.status || entry.statusText || (isErr ? '失败' : '成功');
        statusChip.classList.toggle('is-error', Boolean(isErr));
        statusChip.classList.toggle('is-success', !isErr && !entry.pendingCallOnly);

        durationChip.hidden = !Number.isFinite(remote?.durationMs);
        if (Number.isFinite(remote?.durationMs)) durationChip.textContent = `${remote.durationMs}ms`;

        const isTurnLoading = loadingTurns.has(entry.itemKey);
        const activeTurn = currentTurnPos >= 0 ? index.turns[currentTurnPos] : null;
        refreshBtn.disabled = isTurnLoading || !activeTurn?.tcrIds?.length;

        if (remote) {
            sourceChip.textContent = remote.sanitized ? '来源: 详情缓存（多媒体已脱敏）' : '来源: 完整记录';
        } else if (!entry.tcrId) {
            sourceChip.textContent = '来源: 本地轨迹摘要（无 tcrId）';
        } else {
            sourceChip.textContent = isTurnLoading ? '来源: 拉取详情中...' : '来源: 本地降级预览';
        }

        tcrIdChip.hidden = !entry.tcrId;
        tcrIdChip.textContent = entry.tcrId || '';
        copyIdBtn.hidden = !entry.tcrId;

        const turnBannerMsg = turnBannerMessages.get(entry.itemKey) || '';
        if (turnBannerMsg && !remote && entry.tcrId) {
            statusBanner.hidden = false;
            statusBannerText.textContent = turnBannerMsg;
        } else {
            statusBanner.hidden = true;
        }

        const hasRemote = Boolean(remote);
        currentInputText = hasRemote
            ? (formatToolPayloadText(remote.callContent, { rawJson: rawJsonMode }) || entry.localInputText)
            : entry.localInputText;
        currentOutputText = hasRemote
            ? (formatToolPayloadText(remote.returnContent, { rawJson: rawJsonMode })
                || formatToolPayloadText(remote.errorText, { rawJson: rawJsonMode })
                || entry.localOutputText)
            : entry.localOutputText;

        renderRail({ scrollActiveIntoView: scrollRailIntoView });
        syncRailLayoutState(currentWindowWidth, { scrollActiveIntoView: scrollRailIntoView });
        applySplitGrid();

        syncPaneSourceText(inputPaneState, currentInputText || '');
        syncPaneSourceText(outputPaneState, currentOutputText || '');

        globalMatches = [];
        for (const pane of [inputPaneState, outputPaneState]) {
            pane.split.chunks.forEach((chunk, chunkIdx) => {
                const hitCount = collectChunkMatches(chunk.text, searchQuery);
                for (let k = 0; k < hitCount && globalMatches.length < 500; k += 1) {
                    globalMatches.push({ pane, chunkIdx, markEls: [] });
                }
            });
        }

        resetAndRenderPane(inputPaneState, currentInputText, searchQuery);
        resetAndRenderPane(outputPaneState, currentOutputText, searchQuery);
        activeMarkIdx = globalMatches.length > 0 ? 0 : -1;
        updateMarkFocus();
    }

    async function ensureTurnRecords(itemKey, { forceRefresh = false } = {}) {
        if (typeof fetchRecords !== 'function') return;
        const turn = index.turns.find(t => t.itemKey === itemKey);
        if (!turn || !turn.tcrIds.length) return;
        if (!forceRefresh && fetchedTurns.has(itemKey) && turn.tcrIds.every(id => recordMap.has(id))) return;

        loadingTurns.add(itemKey);
        renderActive();
        try {
            const res = await fetchRecords({ sessionKey, ids: turn.tcrIds, forceRefresh });
            if (closed) return;
            const recObj = res?.records && typeof res.records === 'object' ? res.records : {};
            for (const [id, rec] of Object.entries(recObj)) {
                recordMap.set(id, rec);
            }
            fetchedTurns.add(itemKey);
            if (res?.authStatus && res.authStatus !== 'ok') {
                turnBannerMessages.set(itemKey, res.errorMessage || '未能从服务端拉取完整记录，当前展示本地轨迹摘要。');
            } else if (Array.isArray(res?.missingIds) && res.missingIds.length > 0 && turn.tcrIds.some(id => !recordMap.has(id))) {
                turnBannerMessages.set(itemKey, '部分记录未在服务端找到或已被清理，当前已自动降级为本地摘要。');
            } else {
                turnBannerMessages.delete(itemKey);
            }
        } catch (err) {
            if (!closed) {
                turnBannerMessages.set(itemKey, err?.message || '拉取详情失败，已降级显示本地轨迹摘要。');
            }
        } finally {
            loadingTurns.delete(itemKey);
            if (!closed) renderActive();
        }
    }

    function goToIndex(nextIdx) {
        if (nextIdx < 0 || nextIdx >= index.entries.length) return;
        activeIdx = nextIdx;
        inputPaneState.visibleChunks = 1;
        outputPaneState.visibleChunks = 1;
        inputBody.scrollTop = 0;
        outputBody.scrollTop = 0;
        const entry = index.entries[activeIdx];
        renderActive({ scrollRailIntoView: true });
        void ensureTurnRecords(entry.itemKey);
    }

    const listeners = [];
    const listen = (target, eventName, handler, options) => {
        target.addEventListener(eventName, handler, options);
        listeners.push(() => target.removeEventListener(eventName, handler, options));
    };

    listen(prevTurnBtn, 'click', () => {
        const entry = index.entries[activeIdx];
        const currentTurnPos = index.turns.findIndex(t => t.itemKey === entry.itemKey);
        if (currentTurnPos > 0) goToIndex(index.turns[currentTurnPos - 1].firstEntryIndex);
    });
    listen(nextTurnBtn, 'click', () => {
        const entry = index.entries[activeIdx];
        const currentTurnPos = index.turns.findIndex(t => t.itemKey === entry.itemKey);
        if (currentTurnPos >= 0 && currentTurnPos < index.turns.length - 1) {
            goToIndex(index.turns[currentTurnPos + 1].firstEntryIndex);
        }
    });
    listen(turnSelect, 'change', () => {
        const turn = index.turns.find(t => String(t.itemKey) === turnSelect.value);
        if (turn) goToIndex(turn.firstEntryIndex);
    });
    listen(prevToolBtn, 'click', () => goToIndex(activeIdx - 1));
    listen(nextToolBtn, 'click', () => goToIndex(activeIdx + 1));

    listen(railList, 'click', (e) => {
        const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
        const btn = targetEl?.closest?.('[data-tcr-step-index]');
        if (!btn) return;
        const nextIdx = Number(btn.dataset.tcrStepIndex);
        if (Number.isInteger(nextIdx)) goToIndex(nextIdx);
    });

    listen(railToggleBtn, 'click', () => {
        const turnSteps = getCurrentTurnStepIndices(index.entries[activeIdx].itemKey);
        const currentlyVisible = resolveRailVisible(turnSteps.length, currentWindowWidth);
        const nextVisible = !currentlyVisible;
        railPinnedPref = nextVisible;
        writeStorageJson(win, TCR_RAIL_STORAGE_KEY, railPinnedPref);
        syncRailLayoutState(currentWindowWidth, { scrollActiveIntoView: nextVisible });
        applySplitGrid();
    });

    const applySplitGrid = () => {
        const isCompact = shell.dataset.compact === 'true';
        const showSplit = layoutMode === 'split' && !isCompact;
        splitDivider.hidden = !showSplit;
        if (showSplit) {
            const leftFr = (splitRatio * 100).toFixed(2);
            const rightFr = ((1 - splitRatio) * 100).toFixed(2);
            panes.style.gridTemplateColumns = `minmax(180px, ${leftFr}fr) 1px minmax(180px, ${rightFr}fr)`;
        } else {
            panes.style.gridTemplateColumns = '';
        }
    };

    let activePointerCleanup = null;

    // 左侧步骤流竖线拖动调节面板宽度（双击复位默认 224px）
    listen(railResizer, 'pointerdown', (e) => {
        if (e.button !== 0 || railEl.hidden) return;
        e.preventDefault();
        activePointerCleanup?.();

        const startX = e.clientX;
        const maxAllowedOnStart = Math.min(TCR_RAIL_MAX_WIDTH, Math.max(TCR_RAIL_MIN_WIDTH, currentWindowWidth - 260));
        const originWidth = Math.min(railWidth, maxAllowedOnStart);
        let moved = false;
        railResizer.classList.add('is-dragging');
        try { railResizer.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

        const onMove = (moveEvent) => {
            const deltaX = moveEvent.clientX - startX;
            if (!moved && Math.abs(deltaX) >= 2) moved = true;
            const maxAllowed = Math.min(TCR_RAIL_MAX_WIDTH, Math.max(TCR_RAIL_MIN_WIDTH, currentWindowWidth - 260));
            railWidth = Math.min(maxAllowed, Math.max(TCR_RAIL_MIN_WIDTH, Math.round(originWidth + deltaX)));
            syncRailLayoutState(currentWindowWidth);
            applySplitGrid();
        };
        const finishRailResize = () => {
            railResizer.classList.remove('is-dragging');
            activePointerCleanup = null;
            doc.removeEventListener('pointermove', onMove);
            doc.removeEventListener('pointerup', finishRailResize);
            doc.removeEventListener('pointercancel', finishRailResize);
            win?.removeEventListener?.('blur', finishRailResize);
            try { railResizer.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
            if (moved || railWidth !== originWidth) writeStorageJson(win, TCR_RAIL_WIDTH_STORAGE_KEY, railWidth);
        };
        activePointerCleanup = finishRailResize;
        doc.addEventListener('pointermove', onMove);
        doc.addEventListener('pointerup', finishRailResize);
        doc.addEventListener('pointercancel', finishRailResize);
        win?.addEventListener?.('blur', finishRailResize);
    });
    listen(railResizer, 'dblclick', () => {
        railWidth = TCR_RAIL_DEFAULT_WIDTH;
        syncRailLayoutState(currentWindowWidth);
        applySplitGrid();
        writeStorageJson(win, TCR_RAIL_WIDTH_STORAGE_KEY, railWidth);
    });

    const setLayout = (mode) => {
        layoutMode = mode;
        shell.dataset.layout = mode;
        layoutBtnSplit.classList.toggle('is-active', mode === 'split');
        layoutBtnInput.classList.toggle('is-active', mode === 'input');
        layoutBtnOutput.classList.toggle('is-active', mode === 'output');
        applySplitGrid();
    };
    listen(layoutBtnSplit, 'click', () => setLayout('split'));
    listen(layoutBtnInput, 'click', () => setLayout('input'));
    listen(layoutBtnOutput, 'click', () => setLayout('output'));

    const togglePaneWrap = (paneKey) => {
        wrapState[paneKey] = !wrapState[paneKey];
        const next = wrapState[paneKey];
        const targetPane = paneKey === 'input' ? inputPane : outputPane;
        const targetBtn = paneKey === 'input' ? wrapInputBtn : wrapOutputBtn;
        targetPane.dataset.wrap = String(next);
        targetBtn.classList.toggle('is-active', next);
        targetBtn.setAttribute('aria-pressed', String(next));
        writeStorageJson(win, TCR_WRAP_STORAGE_KEY, wrapState);
    };
    listen(wrapInputBtn, 'click', () => togglePaneWrap('input'));
    listen(wrapOutputBtn, 'click', () => togglePaneWrap('output'));

    listen(rawToggleBtn, 'click', () => {
        rawJsonMode = !rawJsonMode;
        rawToggleBtn.classList.toggle('is-active', rawJsonMode);
        renderActive();
    });

    listen(inputMoreBtn, 'click', () => expandPaneChunks(inputPaneState, inputPaneState.visibleChunks + 1));
    listen(inputAllBtn, 'click', () => expandPaneChunks(inputPaneState, inputPaneState.split.chunks.length));
    listen(outputMoreBtn, 'click', () => expandPaneChunks(outputPaneState, outputPaneState.visibleChunks + 1));
    listen(outputAllBtn, 'click', () => expandPaneChunks(outputPaneState, outputPaneState.split.chunks.length));

    const doRefresh = () => {
        const entry = index.entries[activeIdx];
        void ensureTurnRecords(entry.itemKey, { forceRefresh: true });
    };
    listen(refreshBtn, 'click', doRefresh);
    listen(statusRetryBtn, 'click', doRefresh);

    listen(searchInput, 'input', () => {
        searchQuery = searchInput.value;
        renderActive();
    });
    listen(searchInput, 'keydown', (e) => {
        if (e.key !== 'Enter' || !globalMatches.length) return;
        e.preventDefault();
        const step = e.shiftKey ? -1 : 1;
        activeMarkIdx = (activeMarkIdx + step + globalMatches.length) % globalMatches.length;
        updateMarkFocus();
    });
    listen(searchPrevBtn, 'click', () => {
        if (!globalMatches.length) return;
        activeMarkIdx = (activeMarkIdx - 1 + globalMatches.length) % globalMatches.length;
        updateMarkFocus();
    });
    listen(searchNextBtn, 'click', () => {
        if (!globalMatches.length) return;
        activeMarkIdx = (activeMarkIdx + 1) % globalMatches.length;
        updateMarkFocus();
    });

    const copyWithFeedback = async (btn, text) => {
        const label = btn.querySelector('.tcr-viewer-btn-label');
        if (label && !btn.dataset.defaultLabel) {
            btn.dataset.defaultLabel = label.textContent || '';
        }
        try {
            await win?.navigator?.clipboard?.writeText?.(text || '');
            if (label) {
                const prevTimer = copyTimers.get(btn);
                if (prevTimer) clearTimeout(prevTimer);
                label.textContent = '已复制';
                const t = setTimeout(() => {
                    copyTimers.delete(btn);
                    if (!closed && label) label.textContent = btn.dataset.defaultLabel || '';
                }, 1200);
                t.unref?.();
                copyTimers.set(btn, t);
            }
        } catch {
            // 剪贴板不可用时静默忽略
        }
    };
    listen(copyInputBtn, 'click', () => void copyWithFeedback(copyInputBtn, currentInputText));
    listen(copyOutputBtn, 'click', () => void copyWithFeedback(copyOutputBtn, currentOutputText));
    listen(copyIdBtn, 'click', () => void copyWithFeedback(copyIdBtn, index.entries[activeIdx]?.tcrId || ''));

    // 浮窗几何状态（初始化居中 / 记忆位置尺寸 / 视口自适应）
    const { vw: initVw, vh: initVh } = getViewportSize(win);
    const savedGeom = readStorageJson(win, TCR_GEOMETRY_STORAGE_KEY, null);
    const geom = clampViewerSize(
        win,
        savedGeom?.width ?? Math.min(TCR_DEFAULT_WIDTH, initVw - 48),
        savedGeom?.height ?? Math.min(TCR_DEFAULT_HEIGHT, initVh - 64)
    );
    const initialPos = clampViewerPosition(
        win,
        Number.isFinite(savedGeom?.left) ? savedGeom.left : (initVw - geom.width) / 2,
        Number.isFinite(savedGeom?.top) ? savedGeom.top : Math.max(24, (initVh - geom.height) / 2),
        geom.width,
        geom.height
    );
    geom.left = initialPos.left;
    geom.top = initialPos.top;

    const applyViewerGeometry = () => {
        currentWindowWidth = geom.width;
        shell.style.width = `${geom.width}px`;
        shell.style.height = `${geom.height}px`;
        shell.style.left = `${geom.left}px`;
        shell.style.top = `${geom.top}px`;
        syncRailLayoutState(geom.width);
        applySplitGrid();
    };
    applyViewerGeometry();

    // 顶部标题栏拖拽移动
    listen(titleBar, 'pointerdown', (e) => {
        if (e.button !== 0) return;
        const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
        if (targetEl?.closest?.('button, input, select, a, [data-tcr-no-drag]')) return;
        e.preventDefault();
        activePointerCleanup?.();

        const startX = e.clientX;
        const startY = e.clientY;
        const originLeft = geom.left;
        const originTop = geom.top;
        let moved = false;
        shell.classList.add('is-floating-dragging');
        try { titleBar.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

        const onMove = (moveEvent) => {
            const nextLeft = originLeft + (moveEvent.clientX - startX);
            const nextTop = originTop + (moveEvent.clientY - startY);
            if (!moved && (Math.abs(moveEvent.clientX - startX) >= 2 || Math.abs(moveEvent.clientY - startY) >= 2)) {
                moved = true;
            }
            const clamped = clampViewerPosition(win, nextLeft, nextTop, geom.width, geom.height);
            geom.left = clamped.left;
            geom.top = clamped.top;
            shell.style.left = `${geom.left}px`;
            shell.style.top = `${geom.top}px`;
        };
        const finishDrag = () => {
            shell.classList.remove('is-floating-dragging');
            activePointerCleanup = null;
            doc.removeEventListener('pointermove', onMove);
            doc.removeEventListener('pointerup', finishDrag);
            doc.removeEventListener('pointercancel', finishDrag);
            win?.removeEventListener?.('blur', finishDrag);
            try { titleBar.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
            if (moved) writeStorageJson(win, TCR_GEOMETRY_STORAGE_KEY, geom);
        };
        activePointerCleanup = finishDrag;
        doc.addEventListener('pointermove', onMove);
        doc.addEventListener('pointerup', finishDrag);
        doc.addEventListener('pointercancel', finishDrag);
        win?.addEventListener?.('blur', finishDrag);
    });

    // 右下角自由缩放
    listen(resizeHandle, 'pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        activePointerCleanup?.();

        const rect = shell.getBoundingClientRect?.();
        const originWidth = rect?.width > 0 ? rect.width : geom.width;
        const originHeight = rect?.height > 0 ? rect.height : geom.height;
        const startX = e.clientX;
        const startY = e.clientY;
        let resized = false;
        shell.classList.add('is-floating-resizing');
        try { resizeHandle.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

        const onMove = (moveEvent) => {
            const nextW = originWidth + (moveEvent.clientX - startX);
            const nextH = originHeight + (moveEvent.clientY - startY);
            if (!resized && (Math.abs(moveEvent.clientX - startX) >= 2 || Math.abs(moveEvent.clientY - startY) >= 2)) {
                resized = true;
            }
            const clampedSize = clampViewerSize(win, nextW, nextH);
            geom.width = clampedSize.width;
            geom.height = clampedSize.height;
            const clampedPos = clampViewerPosition(win, geom.left, geom.top, geom.width, geom.height);
            geom.left = clampedPos.left;
            geom.top = clampedPos.top;
            applyViewerGeometry();
        };
        const finishResize = () => {
            shell.classList.remove('is-floating-resizing');
            activePointerCleanup = null;
            doc.removeEventListener('pointermove', onMove);
            doc.removeEventListener('pointerup', finishResize);
            doc.removeEventListener('pointercancel', finishResize);
            win?.removeEventListener?.('blur', finishResize);
            try { resizeHandle.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
            if (resized) writeStorageJson(win, TCR_GEOMETRY_STORAGE_KEY, geom);
        };
        activePointerCleanup = finishResize;
        doc.addEventListener('pointermove', onMove);
        doc.addEventListener('pointerup', finishResize);
        doc.addEventListener('pointercancel', finishResize);
        win?.addEventListener?.('blur', finishResize);
    });

    // 双栏中间分隔线拖动调节左右比例（双击复位 50/50）
    listen(splitDivider, 'pointerdown', (e) => {
        if (e.button !== 0) return;
        const panesRect = panes.getBoundingClientRect?.();
        const { effectiveWidth } = syncRailLayoutState(geom.width);
        const totalWidth = panesRect?.width > 0 ? panesRect.width : effectiveWidth;
        if (totalWidth <= 0) return;
        e.preventDefault();
        activePointerCleanup?.();

        const startX = e.clientX;
        const originRatio = splitRatio;
        let moved = false;
        splitDivider.classList.add('is-dragging');
        try { splitDivider.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

        const onMove = (moveEvent) => {
            const deltaRatio = (moveEvent.clientX - startX) / totalWidth;
            if (!moved && Math.abs(moveEvent.clientX - startX) >= 2) moved = true;
            splitRatio = Math.min(0.8, Math.max(0.2, originRatio + deltaRatio));
            applySplitGrid();
        };
        const finishSplit = () => {
            splitDivider.classList.remove('is-dragging');
            activePointerCleanup = null;
            doc.removeEventListener('pointermove', onMove);
            doc.removeEventListener('pointerup', finishSplit);
            doc.removeEventListener('pointercancel', finishSplit);
            win?.removeEventListener?.('blur', finishSplit);
            try { splitDivider.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
            if (moved) writeStorageJson(win, TCR_SPLIT_STORAGE_KEY, Number(splitRatio.toFixed(4)));
        };
        activePointerCleanup = finishSplit;
        doc.addEventListener('pointermove', onMove);
        doc.addEventListener('pointerup', finishSplit);
        doc.addEventListener('pointercancel', finishSplit);
        win?.addEventListener?.('blur', finishSplit);
    });
    listen(splitDivider, 'dblclick', () => {
        splitRatio = 0.5;
        applySplitGrid();
        writeStorageJson(win, TCR_SPLIT_STORAGE_KEY, splitRatio);
    });

    // 主窗口大小变化时钳制浮窗保持在视野内
    if (typeof win?.addEventListener === 'function') {
        const onWindowResize = () => {
            const clampedSize = clampViewerSize(win, geom.width, geom.height);
            geom.width = clampedSize.width;
            geom.height = clampedSize.height;
            const clampedPos = clampViewerPosition(win, geom.left, geom.top, geom.width, geom.height);
            geom.left = clampedPos.left;
            geom.top = clampedPos.top;
            applyViewerGeometry();
        };
        win.addEventListener('resize', onWindowResize);
        listeners.push(() => win.removeEventListener('resize', onWindowResize));
    }

    const cleanup = () => {
        if (closed) return;
        closed = true;
        activePointerCleanup?.();
        while (listeners.length) {
            try { listeners.pop()(); } catch { /* ignore */ }
        }
        scopeHost.remove();
        onClose?.();
    };

    const applyPaneFontSize = (paneKey, nextSize, { persist = false } = {}) => {
        const clamped = clampPaneFontSize(nextSize);
        fontSizeState[paneKey] = clamped;
        const bodyEl = paneKey === 'input' ? inputBody : outputBody;
        const resetBtn = paneKey === 'input' ? fontResetInputBtn : fontResetOutputBtn;
        bodyEl.style.fontSize = `${clamped}px`;
        resetBtn.textContent = `${clamped}px`;
        resetBtn.hidden = clamped === TCR_DEFAULT_FONT_SIZE;
        resetBtn.setAttribute('aria-label', `${paneKey === 'input' ? '输入' : '输出'}区字号 ${clamped}px，点击复位默认`);
        if (persist) writeStorageJson(win, TCR_FONT_SIZE_STORAGE_KEY, fontSizeState);
    };
    applyPaneFontSize('input', fontSizeState.input);
    applyPaneFontSize('output', fontSizeState.output);

    listen(fontResetInputBtn, 'click', () => applyPaneFontSize('input', TCR_DEFAULT_FONT_SIZE, { persist: true }));
    listen(fontResetOutputBtn, 'click', () => applyPaneFontSize('output', TCR_DEFAULT_FONT_SIZE, { persist: true }));

    let hoveredPaneKey = null;
    listen(inputPane, 'pointerenter', () => { hoveredPaneKey = 'input'; });
    listen(outputPane, 'pointerenter', () => { hoveredPaneKey = 'output'; });
    listen(shell, 'pointerleave', () => { hoveredPaneKey = null; });

    const bindPaneWheelZoom = (paneKey, bodyEl) => {
        let wheelAccum = 0;
        listen(bodyEl, 'wheel', (e) => {
            if (!(e.ctrlKey || e.metaKey)) return;
            e.preventDefault();
            e.stopPropagation();
            hoveredPaneKey = paneKey;
            let dy = Number(e.deltaY) || 0;
            if (dy === 0) return;
            if (e.deltaMode === 1) dy *= 16;
            else if (e.deltaMode === 2) dy *= 120;
            if ((wheelAccum > 0 && dy < 0) || (wheelAccum < 0 && dy > 0)) wheelAccum = 0;
            wheelAccum += dy;
            if (Math.abs(wheelAccum) < TCR_WHEEL_STEP_THRESHOLD) return;
            const deltaFont = wheelAccum > 0 ? -1 : 1;
            wheelAccum = 0;
            applyPaneFontSize(paneKey, fontSizeState[paneKey] + deltaFont, { persist: true });
        }, { passive: false });
    };
    bindPaneWheelZoom('input', inputBody);
    bindPaneWheelZoom('output', outputBody);

    listen(closeBtn, 'click', cleanup);

    listen(doc, 'keydown', (e) => {
        if (closed || e.defaultPrevented) return;
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === '0' || e.code === 'Digit0')) {
            const activeEl = doc.activeElement;
            const insideShell = Boolean(activeEl && shell.contains?.(activeEl));
            if (!insideShell && !hoveredPaneKey) return;
            e.preventDefault();
            e.stopPropagation();
            if (activeEl && inputPane.contains?.(activeEl)) {
                applyPaneFontSize('input', TCR_DEFAULT_FONT_SIZE, { persist: true });
            } else if (activeEl && outputPane.contains?.(activeEl)) {
                applyPaneFontSize('output', TCR_DEFAULT_FONT_SIZE, { persist: true });
            } else if (hoveredPaneKey) {
                applyPaneFontSize(hoveredPaneKey, TCR_DEFAULT_FONT_SIZE, { persist: true });
            } else {
                applyPaneFontSize('input', TCR_DEFAULT_FONT_SIZE, { persist: true });
                applyPaneFontSize('output', TCR_DEFAULT_FONT_SIZE, { persist: true });
            }
            return;
        }
        if (e.key === 'Escape') {
            const hasBlockingOverlay = Boolean(doc.querySelector?.(
                '.vcp-ui-modal-overlay, wa-dialog[open], .confirm-dialog-overlay.visible, #filterRuleEditorModal.active, #toolAutoApprovalRuleEditorModal.active'
            ));
            if (hasBlockingOverlay) return;
            e.preventDefault();
            e.stopPropagation();
            cleanup();
            return;
        }
        if (e.altKey && e.key === 'ArrowLeft') {
            e.preventDefault();
            goToIndex(activeIdx - 1);
        } else if (e.altKey && e.key === 'ArrowRight') {
            e.preventDefault();
            goToIndex(activeIdx + 1);
        }
    });

    const bringViewerToFront = () => {
        let maxActiveZ = 1414;
        const nodes = doc.querySelectorAll?.('.modal-floating-nonmodal.active');
        if (nodes) {
            for (const el of nodes) {
                if (el === scopeHost) continue;
                const inlineZ = Number.parseInt(el.style?.zIndex || '', 10);
                let computedZ = 0;
                if (!Number.isFinite(inlineZ) && typeof win?.getComputedStyle === 'function') {
                    computedZ = Number.parseInt(win.getComputedStyle(el).zIndex || '', 10) || 0;
                }
                const z = Number.isFinite(inlineZ) ? inlineZ : computedZ;
                if (z > maxActiveZ && z < 1490) maxActiveZ = z;
            }
        }
        scopeHost.style.zIndex = String(Math.min(1489, maxActiveZ + 1));
    };

    listen(shell, 'pointerdown', bringViewerToFront);

    scopeHost.appendChild(shell);
    doc.body.appendChild(scopeHost);
    bringViewerToFront();

    renderActive();
    void ensureTurnRecords(index.entries[activeIdx].itemKey);

    return {
        element: scopeHost,
        close: cleanup,
        getActiveEntry: () => index.entries[activeIdx],
        index
    };
}
