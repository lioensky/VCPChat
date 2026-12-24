// modules/renderer/toolPayloadViewerCore.js
// 气泡微卡与大屏查看器共用的工具负载格式化、分块切片、JSON/查找高亮渲染、复制反馈与缓存拉取内核

export const DEFAULT_INITIAL_CHUNK_LINES = 150;
export const DEFAULT_STEP_CHUNK_LINES = 100;
export const DEFAULT_MAX_CHUNK_CHARS = 24_576;

export function formatDurationLabel(durationMs) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '';
    if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
    return `${(durationMs / 1000).toFixed(2)}s`;
}

export function formatByteLabel(charCount) {
    const approxBytes = Number(charCount) || 0;
    if (approxBytes < 1024) return `${approxBytes} B`;
    if (approxBytes < 1024 * 1024) return `${(approxBytes / 1024).toFixed(1)} KB`;
    return `${(approxBytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatJsonInputText(raw) {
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

function adjustSliceEndForSurrogate(text, start, proposedEnd) {
    if (proposedEnd <= start || proposedEnd >= text.length) return proposedEnd;
    const prevCode = text.charCodeAt(proposedEnd - 1);
    // 避免把 UTF-16 代理对（Emoji / 四字节汉字）从中间劈开成孤立乱码
    if (prevCode >= 0xD800 && prevCode <= 0xDBFF && proposedEnd - 1 > start) {
        return proposedEnd - 1;
    }
    return proposedEnd;
}

export function splitTextIntoChunks(
    text,
    {
        initialMaxLines = DEFAULT_INITIAL_CHUNK_LINES,
        stepMaxLines = DEFAULT_STEP_CHUNK_LINES,
        maxChunkChars = DEFAULT_MAX_CHUNK_CHARS
    } = {}
) {
    const raw = typeof text === 'string' ? text : '';
    const normalized = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    if (!normalized) {
        return {
            totalLines: 0,
            totalChars: raw.length,
            chunks: [{
                text: raw,
                startLine: 1,
                endLine: 0,
                lineCount: 0,
                charCount: raw.length,
                endChar: raw.length,
                partialLongLine: false,
                continuesPreviousLine: false
            }]
        };
    }

    const lines = normalized.split('\n');
    const chunks = [];
    let idx = 0;
    let totalShownChars = 0;

    while (idx < lines.length) {
        const isFirst = chunks.length === 0;
        const maxLines = isFirst ? initialMaxLines : stepMaxLines;
        const firstLine = lines[idx];

        if (firstLine.length > maxChunkChars) {
            for (let pos = 0; pos < firstLine.length; ) {
                const nextPos = adjustSliceEndForSurrogate(firstLine, pos, Math.min(firstLine.length, pos + maxChunkChars));
                const slice = firstLine.slice(pos, nextPos);
                totalShownChars += slice.length;
                chunks.push({
                    text: slice,
                    startLine: idx + 1,
                    endLine: idx + 1,
                    lineCount: 1,
                    charCount: slice.length,
                    endChar: totalShownChars,
                    partialLongLine: true,
                    continuesPreviousLine: pos > 0
                });
                pos = nextPos;
            }
            idx += 1;
            continue;
        }

        const startIdx = idx;
        let charSum = 0;
        const picked = [];
        let longLineRemainder = null;
        while (idx < lines.length && picked.length < maxLines) {
            const line = lines[idx];
            const sepLen = picked.length > 0 ? 1 : 0;
            const addLen = line.length + sepLen;
            if (picked.length > 0 && charSum + addLen > maxChunkChars) {
                const remainingBudget = maxChunkChars - charSum - sepLen;
                // 当当前块尚未装满一半且下一行单行就吃掉超过半箱预算时，把该长行前缀拼入当前块，
                // 彻底避免前导短行留下几十字节的残废头块（含刚好卡在阈值下方的贴边长行）
                if (
                    remainingBudget >= 256
                    && charSum < maxChunkChars * 0.5
                    && line.length > maxChunkChars * 0.5
                ) {
                    const cut = adjustSliceEndForSurrogate(line, 0, Math.min(line.length, remainingBudget));
                    const headSlice = line.slice(0, cut);
                    picked.push(headSlice);
                    charSum += headSlice.length + sepLen;
                    longLineRemainder = {
                        lineNumber: idx + 1,
                        text: line.slice(cut)
                    };
                    idx += 1;
                }
                break;
            }
            picked.push(line);
            charSum += addLen;
            idx += 1;
        }

        const chunkText = picked.join('\n');
        totalShownChars += chunkText.length;
        chunks.push({
            text: chunkText,
            startLine: startIdx + 1,
            endLine: idx,
            lineCount: picked.length,
            charCount: chunkText.length,
            endChar: totalShownChars,
            partialLongLine: Boolean(longLineRemainder),
            continuesPreviousLine: false
        });

        if (longLineRemainder) {
            const { lineNumber, text: rem } = longLineRemainder;
            for (let pos = 0; pos < rem.length; ) {
                const nextPos = adjustSliceEndForSurrogate(rem, pos, Math.min(rem.length, pos + maxChunkChars));
                const slice = rem.slice(pos, nextPos);
                totalShownChars += slice.length;
                chunks.push({
                    text: slice,
                    startLine: lineNumber,
                    endLine: lineNumber,
                    lineCount: 1,
                    charCount: slice.length,
                    endChar: totalShownChars,
                    partialLongLine: true,
                    continuesPreviousLine: true
                });
                pos = nextPos;
            }
        }
    }

    return { totalLines: lines.length, totalChars: raw.length, chunks };
}

export function formatHostHeader(result, index) {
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
                } else if (block && typeof block === 'object' && block.type === 'image_url') {
                    const imgUrl = typeof block.image_url === 'string'
                        ? block.image_url
                        : (typeof block.image_url?.url === 'string' ? block.image_url.url : '');
                    const dataMatch = imgUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i);
                    if (dataMatch) {
                        const mime = dataMatch[1].toLowerCase();
                        const b64Payload = dataMatch[2].trim();
                        const approxBytes = Math.floor((b64Payload.length * 3) / 4);
                        parts.push(`[多模态图片: ${mime}, 约 ${formatByteLabel(approxBytes)} — 切换 Raw JSON 可查看完整编码]`);
                    } else if (imgUrl) {
                        parts.push(`[多模态图片: ${imgUrl}]`);
                    } else {
                        parts.push(JSON.stringify(block, null, 2));
                    }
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

export function collectSearchRanges(text, query, maxMatches = 500) {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery || !text) return [];
    const lowerText = text.toLowerCase();
    const lowerQuery = cleanQuery.toLowerCase();
    const ranges = [];
    let idx = lowerText.indexOf(lowerQuery, 0);
    while (idx !== -1 && ranges.length < maxMatches) {
        ranges.push([idx, idx + cleanQuery.length]);
        idx = lowerText.indexOf(lowerQuery, idx + cleanQuery.length);
    }
    return ranges;
}

function buildHighlightedJsonFragment(doc, text, ranges, hljs, markGroupsOut, markClassName) {
    if (!hljs?.highlight || !text || text.length > DEFAULT_MAX_CHUNK_CHARS) return null;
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
                    mark.className = markClassName;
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

export function renderHighlightedPre(
    doc,
    preEl,
    text,
    query,
    markGroupsOut,
    { hljs = null, isJson = false, markClassName = 'tcr-viewer-mark' } = {}
) {
    preEl.textContent = '';
    preEl.classList.remove('hljs');
    if (!text) return;

    const ranges = collectSearchRanges(text, query);
    if (isJson && hljs?.highlight) {
        const jsonFrag = buildHighlightedJsonFragment(doc, text, ranges, hljs, markGroupsOut, markClassName);
        if (jsonFrag) {
            preEl.classList.add('hljs');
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
        mark.className = markClassName;
        mark.textContent = text.slice(start, end);
        frag.appendChild(mark);
        markGroupsOut[rIdx] = [mark];
        cursor = end;
    }
    if (cursor < text.length) frag.appendChild(doc.createTextNode(text.slice(cursor)));
    preEl.appendChild(frag);
}

export function createCopyButtonFeedbackManager({ labelSelector, copiedClass = 'is-copied', durationMs = 1200 } = {}) {
    const timers = new WeakMap();

    const reset = (btn) => {
        if (!btn) return;
        const prevTimer = timers.get(btn);
        if (prevTimer) {
            clearTimeout(prevTimer);
            timers.delete(btn);
        }
        btn.classList.remove(copiedClass);
        const label = labelSelector ? btn.querySelector(labelSelector) : null;
        if (label && btn.dataset.defaultLabel) {
            label.textContent = btn.dataset.defaultLabel;
        }
    };

    const trigger = async (btn, text, { getWin, isDisposed } = {}) => {
        if (!btn) return false;
        const label = labelSelector ? btn.querySelector(labelSelector) : null;
        if (label && !btn.dataset.defaultLabel) {
            btn.dataset.defaultLabel = label.textContent || '';
        }
        const win = typeof getWin === 'function' ? getWin() : globalThis.window;
        let copied = false;
        try {
            await win.navigator.clipboard.writeText(text || '');
            copied = true;
        } catch (error) {
            console.error('[ToolPayloadViewer] Copy failed:', error);
        }
        if (label && !(typeof isDisposed === 'function' && isDisposed())) {
            const prevTimer = timers.get(btn);
            if (prevTimer) clearTimeout(prevTimer);
            label.textContent = copied ? '已复制' : '复制失败';
            btn.classList.toggle(copiedClass, copied);
            const timer = setTimeout(() => {
                timers.delete(btn);
                if (typeof isDisposed === 'function' && isDisposed()) return;
                btn.classList.remove(copiedClass);
                label.textContent = btn.dataset.defaultLabel || '';
            }, durationMs);
            timer.unref?.();
            timers.set(btn, timer);
        }
        return copied;
    };

    return { reset, trigger };
}

export function createToolRecordFetcher({ getApi, maxRecords = 500 } = {}) {
    const recordCache = new Map();

    const remember = (tcrId, value) => {
        if (!tcrId) return;
        if (recordCache.has(tcrId)) recordCache.delete(tcrId);
        recordCache.set(tcrId, value);
        while (recordCache.size > maxRecords) {
            const oldestKey = recordCache.keys().next().value;
            recordCache.delete(oldestKey);
        }
    };

    const fetchWithCache = async (sessionKey, ids, { forceRefresh = false } = {}) => {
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

        const api = typeof getApi === 'function' ? getApi() : null;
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
                remember(id, remoteMap[id]);
                resultRecords[id] = remoteMap[id];
            } else if (respMissing.includes(id) && authStatus === 'ok') {
                remember(id, null);
            }
        }
        return {
            ok: authStatus === 'ok',
            authStatus,
            records: resultRecords,
            missingIds: respMissing,
            errorMessage: data.errorMessage || ''
        };
    };

    return {
        cache: recordCache,
        has: (tcrId) => recordCache.has(tcrId),
        get: (tcrId) => recordCache.get(tcrId),
        delete: (tcrId) => recordCache.delete(tcrId),
        clear: () => recordCache.clear(),
        fetchWithCache
    };
}
