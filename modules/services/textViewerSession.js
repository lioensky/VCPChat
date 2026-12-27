'use strict';

const fs = require('fs-extra');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { validateSegment, SIDE_CHAT_CHILD_ID } = require('./historyMutationQueue');
const { resolveSpeakerIdentity } = require('../utils/speakerIdentity');

const MAX_FALLBACK_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SPEAKER_NAME_LENGTH = 120;
const SIDE_CHAT_NOTICE = '侧聊分支 · 仅只读显示';
const SIDE_CHAT_BRANCH_NOTICE = '侧聊分支';
const FLOOR_SHIFT_NOTICE = '原楼层已变动，已停靠邻近楼层';
const SAFE_DATA_IMAGE_MIME_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|tiff?|avif|x-icon|vnd\.microsoft\.icon)$/i;

const floorIndexCache = new WeakMap();
let esmDepsPromise = null;

async function loadEsmDeps() {
    if (!esmDepsPromise) {
        const floorProjectionUrl = pathToFileURL(path.resolve(__dirname, '../renderer/floorProjection.js')).href;
        const compactionUrl = pathToFileURL(path.resolve(__dirname, '../chat/contextCompactionState.js')).href;
        esmDepsPromise = Promise.all([
            import(floorProjectionUrl),
            import(compactionUrl),
        ]).then(([floorProjection, compaction]) => ({
            extractRawEntryContent: floorProjection.extractRawEntryContent,
            isFloorCountableEntry: floorProjection.isFloorCountableEntry,
            isContextCheckpoint: compaction.isContextCheckpoint,
        })).catch(err => {
            esmDepsPromise = null;
            throw err;
        });
    }
    return esmDepsPromise;
}

// Require at least 2 scheme characters so Windows drive prefixes (e.g. "C:\..." or "C:evil.py") are never misclassified as URI schemes
const EXPLICIT_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]+:/i;

function hasNullByte(value) {
    return typeof value === 'string' && value.includes('\0');
}

function tryDecodeURIComponentOnce(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function endsWithPy(value) {
    return /\.py$/i.test(String(value || '').replace(/[\s\\/]+$/, ''));
}

function isPythonAttachmentRef(att) {
    if (typeof att === 'string') return isPythonAttachmentRef({ src: att });
    if (!att || typeof att !== 'object') return false;

    for (const rawName of [att.name, att.fileName]) {
        if (typeof rawName === 'string' && rawName.trim()) {
            if (hasNullByte(rawName) || endsWithPy(rawName)) return true;
        }
    }

    for (const raw of [att.src, att.url, att.path]) {
        if (typeof raw !== 'string') continue;
        const candidate = raw.trim();
        if (!candidate) continue;
        if (hasNullByte(candidate)) return true;
        if (/^file:/i.test(candidate)) {
            try {
                const localPath = fileURLToPath(candidate);
                if (hasNullByte(localPath) || endsWithPy(localPath)) return true;
            } catch {
                return true;
            }
            continue;
        }
        let target = candidate.split(/[?#]/)[0];
        if (EXPLICIT_URI_SCHEME_RE.test(candidate)) {
            try {
                target = new URL(candidate).pathname;
            } catch {
                // keep stripped candidate
            }
        }
        const decoded = tryDecodeURIComponentOnce(target);
        if (hasNullByte(decoded) || endsWithPy(decoded)) return true;
    }
    return false;
}

function isSafeAttachmentSrc(rawSrc) {
    if (typeof rawSrc !== 'string') return null;
    const trimmed = rawSrc.trim();
    if (!trimmed || hasNullByte(trimmed)) return null;

    if (/^data:/i.test(trimmed)) {
        const mimeHeader = trimmed.split(/[,;]/, 1)[0].toLowerCase();
        return SAFE_DATA_IMAGE_MIME_RE.test(mimeHeader) ? trimmed : null;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }

    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') return trimmed;
    if (protocol === 'file:') {
        try {
            return hasNullByte(fileURLToPath(trimmed)) ? null : trimmed;
        } catch {
            return null;
        }
    }
    return null;
}

function normalizeAttachment(att) {
    if (!att || typeof att !== 'object') return null;
    let rawSrc = '';
    if (typeof att.src === 'string' && att.src.trim()) {
        rawSrc = att.src;
    } else if (typeof att.url === 'string' && att.url.trim()) {
        rawSrc = att.url;
    } else if (typeof att.path === 'string' && att.path.trim()) {
        const trimmedPath = att.path.trim();
        if (EXPLICIT_URI_SCHEME_RE.test(trimmedPath)) {
            rawSrc = trimmedPath;
        } else if (path.isAbsolute(trimmedPath)) {
            // Only convert absolute local paths; never resolve relative paths against process.cwd()
            rawSrc = pathToFileURL(trimmedPath).href;
        }
    }
    const src = isSafeAttachmentSrc(rawSrc);
    if (!src) return null;
    const name = typeof att.name === 'string' && att.name.trim()
        ? att.name.trim()
        : (typeof att.fileName === 'string' && att.fileName.trim() ? att.fileName.trim() : '附件');
    const type = String(att?.type || '').toLowerCase();
    const isPython = isPythonAttachmentRef({ name, fileName: att.fileName, src, path: att.path, url: att.url });
    const normalized = { name, type, src, isPython };
    if (Number.isFinite(att.size) && att.size >= 0) {
        normalized.size = att.size;
    }
    return normalized;
}

function normalizeAttachments(attachments) {
    if (!Array.isArray(attachments)) return [];
    const out = [];
    for (const att of attachments) {
        const normalized = normalizeAttachment(att);
        if (normalized) out.push(normalized);
    }
    return out;
}

function validateFallbackPayload(fallback) {
    if (!fallback || typeof fallback !== 'object') {
        return { ok: false, code: 'INVALID_FALLBACK', error: '无效的 fallback 数据' };
    }
    if (typeof fallback.text !== 'string') {
        return { ok: false, code: 'INVALID_FALLBACK', error: 'fallback.text 必须是字符串' };
    }
    if (Buffer.byteLength(fallback.text, 'utf8') > MAX_FALLBACK_TEXT_BYTES) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'fallback 正文超过 2MB 上限' };
    }
    const role = fallback.role;
    if (!['user', 'assistant', 'system'].includes(role)) {
        return { ok: false, code: 'INVALID_FALLBACK', error: 'fallback.role 非法' };
    }
    const value = {
        text: fallback.text,
        role,
        attachments: normalizeAttachments(fallback.attachments),
    };
    if (role === 'assistant' && Array.isArray(fallback.assistantSegments)) {
        value.assistantSegments = fallback.assistantSegments;
    }
    if (typeof fallback.speakerName === 'string' && fallback.speakerName.trim()) {
        value.speakerName = fallback.speakerName.trim().slice(0, MAX_SPEAKER_NAME_LENGTH);
    }
    return { ok: true, value };
}

function buildCheckpointMeta(entry) {
    const meta = entry?.contextCompaction;
    if (!meta || typeof meta !== 'object') return undefined;

    const fidelity = meta.fidelity && typeof meta.fidelity === 'object' ? meta.fidelity : null;
    const fidelityTotal = Number.isFinite(fidelity?.total) ? fidelity.total : 0;
    const fidelityPreserved = Number.isFinite(fidelity?.preserved) ? fidelity.preserved : 0;
    const fidelityBadge = fidelity && fidelityTotal > 0
        ? ` · 标识符 ${fidelityPreserved}/${fidelityTotal}${fidelityTotal > fidelityPreserved ? ' ⚠' : ''}`
        : '';

    const continuity = meta.continuity && typeof meta.continuity === 'object' ? meta.continuity : null;
    const anchors = continuity?.anchors && typeof continuity.anchors === 'object' ? continuity.anchors : null;
    const anchorTotal = Number.isFinite(anchors?.total) ? anchors.total : 0;
    const anchorPreserved = Number.isFinite(anchors?.preserved) ? anchors.preserved : 0;
    const continuityWindows = Number.isFinite(continuity?.windows) ? continuity.windows : 0;
    const continuityBadge = continuity?.applicable && continuityWindows > 0
        ? ` · 未决 ${anchorPreserved}/${anchorTotal}${continuity.openIssuesDropped || anchorPreserved < anchorTotal ? ' ⚠' : ''}`
        : '';

    const sourceCount = Number.isFinite(meta.sourceCount) ? meta.sourceCount : 0;
    const diaryCount = Array.isArray(meta.diaries) ? meta.diaries.length : 0;
    const summary = `上下文智能压缩 · ${sourceCount} 条历史 · ${diaryCount} 篇日记${fidelityBadge}${continuityBadge}`;

    const auditLines = [];
    if (fidelity && fidelityTotal > 0 && fidelityTotal > fidelityPreserved) {
        const missing = fidelity.missing && typeof fidelity.missing === 'object' ? fidelity.missing : {};
        const samples = [
            ...(Array.isArray(missing.path) ? missing.path : []),
            ...(Array.isArray(missing.hash) ? missing.hash : []),
            ...(Array.isArray(missing.url) ? missing.url : []),
        ];
        auditLines.push(`标识符缺失 ${fidelityTotal - fidelityPreserved}/${fidelityTotal}：${samples.slice(0, 8).join('、')}${samples.length > 8 ? ' …' : ''}`);
    }
    if (continuity?.applicable && continuityWindows > 0) {
        if (continuity.openIssuesDropped) {
            auditLines.push(`旧快照有 ${continuityWindows} 个未决窗口，新快照未再出现未决标记（可能已解决或被丢弃）`);
        }
        if (anchorTotal > anchorPreserved) {
            const missingAnchors = Array.isArray(anchors?.missing) ? anchors.missing : [];
            auditLines.push(`未决项标识符未承接：${missingAnchors.slice(0, 8).join('、')}`);
        }
    }

    return {
        summary,
        sourceCount,
        diaryCount,
        auditLines,
    };
}

function isPathInsideBase(realBase, realTarget) {
    const relative = path.relative(realBase, realTarget);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function assertRegularPathInside(targetPath, realBase, expectedKind, { allowMissing = false, missingError = '路径不存在' } = {}) {
    let stat;
    try {
        stat = await fs.lstat(targetPath);
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            return allowMissing ? { ok: true, missing: true } : { ok: false, code: 'TOPIC_MISSING', error: missingError };
        }
        return { ok: false, code: err?.code || 'HISTORY_READ_ERROR', error: err?.message || String(err) };
    }
    const kindOk = expectedKind === 'dir' ? stat.isDirectory() : stat.isFile();
    if (stat.isSymbolicLink() || !kindOk) {
        return { ok: false, code: 'FORBIDDEN', error: expectedKind === 'dir' ? '拒绝访问符号链接或非目录路径' : '拒绝访问符号链接或非普通历史文件' };
    }
    try {
        const realTarget = await fs.realpath(targetPath);
        if (!isPathInsideBase(realBase, realTarget)) {
            return { ok: false, code: 'FORBIDDEN', error: expectedKind === 'dir' ? '话题路径超出允许目录' : '历史文件路径超出允许目录' };
        }
    } catch (err) {
        return { ok: false, code: err?.code || 'HISTORY_READ_ERROR', error: err?.message || String(err) };
    }
    return { ok: true, missing: false };
}

async function validateScopePaths(scope, userDataDir) {
    let safeItemId;
    let safeTopicId;
    try {
        safeItemId = validateSegment(scope?.itemId);
        safeTopicId = validateSegment(scope?.topicId);
    } catch {
        return { ok: false, code: 'INVALID_PATH', error: '非法的话题路径标识' };
    }
    if (!['agent', 'group'].includes(scope?.itemType)) {
        return { ok: false, code: 'INVALID_PATH', error: '非法的会话类型' };
    }
    if (!userDataDir) {
        return { ok: false, code: 'INVALID_PATH', error: 'USER_DATA_DIR 未配置' };
    }

    const itemDir = path.join(userDataDir, safeItemId);
    const topicsDir = path.join(itemDir, 'topics');
    const topicDir = path.join(topicsDir, safeTopicId);
    const historyPath = path.join(topicDir, 'history.json');

    let realBase;
    try {
        realBase = await fs.realpath(userDataDir);
    } catch {
        return { ok: false, code: 'TOPIC_MISSING', error: '用户数据目录不存在' };
    }

    for (const dir of [itemDir, topicsDir, topicDir]) {
        const check = await assertRegularPathInside(dir, realBase, 'dir', { missingError: '话题目录不存在' });
        if (!check.ok) return check;
    }

    // Also guard history.json itself against symlinks before reading
    const histCheck = await assertRegularPathInside(historyPath, realBase, 'file', { allowMissing: true });
    if (!histCheck.ok) return histCheck;

    return { ok: true, itemDir, topicsDir, topicDir, historyPath, realBase };
}

function classifyHistoryReadError(error) {
    if (error instanceof SyntaxError || /历史记录不是数组/.test(String(error?.message || ''))) {
        return { ok: false, code: 'HISTORY_CORRUPT', error: '话题历史文件已损坏，无法读取' };
    }
    return {
        ok: false,
        code: error?.code || 'HISTORY_READ_ERROR',
        error: error?.message || String(error),
    };
}

async function readHistorySafely({ queue, scope, userDataDir }) {
    if (!queue || queue.disposed) {
        return { ok: false, code: 'QUEUE_UNAVAILABLE', error: '历史读取队列不可用' };
    }

    const pathCheck = await validateScopePaths(scope, userDataDir);
    if (!pathCheck.ok) return pathCheck;

    let history;
    try {
        // Hot path: read shared cached array without mutating it
        history = await queue.readCached(scope, { clone: false });
    } catch (error) {
        return classifyHistoryReadError(error);
    }

    if (!Array.isArray(history)) {
        return { ok: false, code: 'HISTORY_CORRUPT', error: '历史记录不是数组' };
    }

    if (history.length === 0 && !(await fs.pathExists(pathCheck.historyPath))) {
        return { ok: false, code: 'TOPIC_MISSING', error: '话题历史文件不存在' };
    }

    return { ok: true, history, historyPath: pathCheck.historyPath };
}

async function getFloorIndex(history) {
    if (!Array.isArray(history) || history.length === 0) {
        return { items: [], byMessageId: new Map(), byFloorNumber: new Map() };
    }
    const cached = floorIndexCache.get(history);
    if (cached) return cached;

    const { isFloorCountableEntry, isContextCheckpoint } = await loadEsmDeps();
    const items = [];
    const byMessageId = new Map();
    const byFloorNumber = new Map();
    let seq = 0;

    for (let i = 0; i < history.length; i++) {
        const entry = history[i];
        if (!entry || typeof entry !== 'object') continue;
        if (entry.isThinking === true || entry.isPendingStream === true) continue;
        const countable = isFloorCountableEntry(entry);
        if (countable) seq += 1;
        const hasSegments = entry.role === 'assistant' && Array.isArray(entry.assistantSegments) && entry.assistantSegments.length > 0;
        const readable = countable || isContextCheckpoint(entry) || hasSegments;
        if (!readable) continue;

        const messageId = (entry.id !== undefined && entry.id !== null && String(entry.id) !== '')
            ? String(entry.id)
            : null;
        // Align with floorProjection: id-less entries and non-countable entries (toolOnly/segments) omit #seq;
        // tracking seq per countable entry also prevents duplicate-id entries from borrowing the first entry's #seq.
        const floorNumber = (countable && messageId !== null) ? seq : null;
        const cursorIndex = items.length;
        items.push({
            arrayIndex: i,
            cursorIndex,
            messageId,
            floorNumber,
        });
        if (messageId !== null && !byMessageId.has(messageId)) {
            byMessageId.set(messageId, cursorIndex);
        }
        if (floorNumber !== null && !byFloorNumber.has(floorNumber)) {
            byFloorNumber.set(floorNumber, cursorIndex);
        }
    }

    const index = { items, byMessageId, byFloorNumber };
    floorIndexCache.set(history, index);
    return index;
}

function buildWindowTitle(speakerName, floorNumber) {
    const safeName = (typeof speakerName === 'string' && speakerName.trim()) ? speakerName.trim() : '';
    if (!safeName) {
        return Number.isInteger(floorNumber) && floorNumber > 0
            ? `阅读: #${floorNumber}`
            : '阅读模式';
    }
    return Number.isInteger(floorNumber) && floorNumber > 0
        ? `阅读: ${safeName} · #${floorNumber}`
        : `阅读: ${safeName}`;
}

async function buildFloorDTO({ entry, item, total, scope, theme, notice, deps }) {
    const { extractRawEntryContent, isContextCheckpoint } = await loadEsmDeps();
    const isCheckpoint = isContextCheckpoint(entry);
    const role = ['user', 'assistant', 'system'].includes(entry?.role) ? entry.role : 'assistant';
    const text = extractRawEntryContent(entry);
    const speaker = await resolveSpeakerIdentity(entry, scope, deps);
    const attachments = normalizeAttachments(entry?.attachments);
    const isSideChat = Boolean(scope?.isSideChat);
    const canNavigate = total > 1;
    const sideChatNotice = isSideChat ? (canNavigate ? SIDE_CHAT_BRANCH_NOTICE : SIDE_CHAT_NOTICE) : undefined;
    const effectiveNotice = notice || sideChatNotice;
    const cursorIndex = item.cursorIndex;
    const floorNumber = item.floorNumber;
    const normalizedTheme = theme === 'light' ? 'light' : 'dark';

    const dto = {
        mode: 'chat',
        role,
        isCheckpoint,
        text,
        attachments,
        speaker,
        navigation: {
            canNavigate,
            hasPrev: cursorIndex > 0,
            hasNext: cursorIndex < total - 1,
            floorNumber,
            position: cursorIndex + 1,
            total,
            isSideChat,
            ...(effectiveNotice ? { notice: effectiveNotice } : {}),
            messageId: item.messageId,
        },
        windowTitle: buildWindowTitle(speaker.name, floorNumber),
        theme: normalizedTheme,
    };

    if (role === 'assistant' && Array.isArray(entry?.assistantSegments)) {
        dto.assistantSegments = entry.assistantSegments;
    }
    if (isCheckpoint) {
        const checkpointMeta = buildCheckpointMeta(entry);
        if (checkpointMeta) dto.checkpointMeta = checkpointMeta;
    }
    return dto;
}

async function buildFallbackFloorDTO({ fallback, scope, theme, messageId, deps }) {
    const isSideChat = Boolean(scope?.isSideChat || (typeof scope?.topicId === 'string' && SIDE_CHAT_CHILD_ID.test(scope.topicId)));
    const pseudoEntry = {
        role: fallback.role,
        content: fallback.text,
        ...(fallback.speakerName ? { name: fallback.speakerName } : {}),
    };
    const speaker = await resolveSpeakerIdentity(pseudoEntry, scope, deps);
    if (fallback.speakerName && (!speaker.name || speaker.name === '助手' || speaker.name === '用户')) {
        speaker.name = fallback.speakerName;
    }
    const normalizedTheme = theme === 'light' ? 'light' : 'dark';

    const dto = {
        mode: 'chat',
        role: fallback.role,
        isCheckpoint: false,
        text: fallback.text,
        attachments: fallback.attachments,
        speaker,
        navigation: {
            canNavigate: false,
            hasPrev: false,
            hasNext: false,
            floorNumber: null,
            position: 1,
            total: 1,
            isSideChat,
            ...(isSideChat ? { notice: SIDE_CHAT_NOTICE } : {}),
            messageId: messageId ? String(messageId) : null,
        },
        windowTitle: buildWindowTitle(speaker.name, null),
        theme: normalizedTheme,
    };
    if (fallback.role === 'assistant' && Array.isArray(fallback.assistantSegments)) {
        dto.assistantSegments = fallback.assistantSegments;
    }
    return dto;
}

function createReaderScope({ itemId, itemType, topicId }) {
    const safeItemId = validateSegment(itemId);
    const safeTopicId = validateSegment(topicId);
    if (!['agent', 'group'].includes(itemType)) {
        throw new TypeError('Invalid itemType');
    }
    return {
        itemId: safeItemId,
        itemType,
        topicId: safeTopicId,
        isSideChat: SIDE_CHAT_CHILD_ID.test(safeTopicId),
    };
}

function resolveNavigationAnchor(index, session) {
    const items = index?.items || [];
    const rawCursor = Number.isInteger(session?.cursorIndex) ? session.cursorIndex : 0;
    const clampedCursor = Math.max(0, Math.min(items.length - 1, rawCursor));
    const hasAnchorId = session?.anchorMessageId !== null && session?.anchorMessageId !== undefined && session?.anchorMessageId !== '';

    if (!hasAnchorId) {
        // Floor without messageId: step by cursorIndex without spurious FLOOR_SHIFT_NOTICE
        return { baseIndex: clampedCursor, notice: undefined };
    }

    // Prefer current cursorIndex when its messageId still matches (prevents duplicate-id backjump)
    const currentItem = items[rawCursor];
    if (currentItem && currentItem.messageId === session.anchorMessageId) {
        return { baseIndex: rawCursor, notice: undefined };
    }

    if (index.byMessageId.has(session.anchorMessageId)) {
        return { baseIndex: index.byMessageId.get(session.anchorMessageId), notice: undefined };
    }

    return { baseIndex: clampedCursor, notice: FLOOR_SHIFT_NOTICE };
}

module.exports = {
    MAX_FALLBACK_TEXT_BYTES,
    SIDE_CHAT_NOTICE,
    SIDE_CHAT_BRANCH_NOTICE,
    FLOOR_SHIFT_NOTICE,
    isPythonAttachmentRef,
    isSafeAttachmentSrc,
    normalizeAttachment,
    normalizeAttachments,
    validateFallbackPayload,
    buildCheckpointMeta,
    validateScopePaths,
    readHistorySafely,
    getFloorIndex,
    resolveNavigationAnchor,
    buildFloorDTO,
    buildFallbackFloorDTO,
    createReaderScope,
    loadEsmDeps,
};
