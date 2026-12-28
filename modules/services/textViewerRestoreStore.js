'use strict';

const fs = require('fs');
const path = require('path');
const { validateSegment } = require('./historyMutationQueue');
const { restoreBounds } = require('../musicWindowBounds');

const SCHEMA_VERSION = 1;
const DEFAULT_FILE_NAME = 'text-viewer-restore-session.json';
const MAX_RESTORE_WINDOWS = 12;
const MAX_SCROLL_Y = 1_000_000;
const CASCADE_OFFSET_PX = 28;
const DEFAULT_VIEWER_WIDTH = 800;
const DEFAULT_VIEWER_HEIGHT = 700;
const MIN_VIEWER_WIDTH = 500;
const MIN_VIEWER_HEIGHT = 400;

function removeFileIfExistsSync(targetPath) {
    try {
        if (fs.existsSync(targetPath)) {
            fs.unlinkSync(targetPath);
        }
    } catch (error) {
        console.warn(`[TextViewerRestoreStore] Failed to remove ${targetPath}:`, error.message);
    }
}

function sanitizeScrollY(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return 0;
    }
    return Math.min(MAX_SCROLL_Y, Math.round(value));
}

function isValidRect(rect) {
    return Boolean(
        rect &&
        typeof rect === 'object' &&
        !Array.isArray(rect) &&
        typeof rect.x === 'number' && Number.isFinite(rect.x) &&
        typeof rect.y === 'number' && Number.isFinite(rect.y) &&
        typeof rect.width === 'number' && Number.isFinite(rect.width) && rect.width > 0 &&
        typeof rect.height === 'number' && Number.isFinite(rect.height) && rect.height > 0
    );
}

function sanitizeBounds(rawBounds) {
    if (!isValidRect(rawBounds)) {
        return null;
    }
    return {
        x: Math.round(rawBounds.x),
        y: Math.round(rawBounds.y),
        width: Math.round(rawBounds.width),
        height: Math.round(rawBounds.height),
        maximized: rawBounds.maximized === true,
    };
}

function sanitizeScope(rawScope) {
    if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
        return null;
    }
    if (rawScope.itemType !== 'agent' && rawScope.itemType !== 'group') {
        return null;
    }
    try {
        const itemId = validateSegment(rawScope.itemId);
        const topicId = validateSegment(rawScope.topicId);
        return {
            itemType: rawScope.itemType,
            itemId,
            topicId,
        };
    } catch {
        return null;
    }
}

function sanitizeRestoreEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const scope = sanitizeScope(raw.scope);
    if (!scope) {
        return null;
    }
    const anchorMessageId = (
        raw.anchorMessageId !== null &&
        raw.anchorMessageId !== undefined &&
        String(raw.anchorMessageId) !== ''
    ) ? String(raw.anchorMessageId) : null;
    const cursorIndex = (Number.isInteger(raw.cursorIndex) && raw.cursorIndex >= 0)
        ? raw.cursorIndex
        : 0;
    const scrollY = sanitizeScrollY(raw.scrollY);
    const bounds = sanitizeBounds(raw.bounds);

    return {
        scope,
        anchorMessageId,
        cursorIndex,
        scrollY,
        ...(bounds ? { bounds } : {}),
    };
}

function sanitizeRestoreEntries(rawList, { maxWindows = MAX_RESTORE_WINDOWS } = {}) {
    if (!Array.isArray(rawList)) {
        return [];
    }
    const limit = Number.isInteger(maxWindows) && maxWindows > 0 ? maxWindows : MAX_RESTORE_WINDOWS;
    const out = [];
    for (const raw of rawList) {
        if (out.length >= limit) break;
        const clean = sanitizeRestoreEntry(raw);
        if (clean) out.push(clean);
    }
    return out;
}

function parseRestorePayload(parsed, options = {}) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return [];
    }
    if (parsed.version !== SCHEMA_VERSION || !Array.isArray(parsed.windows)) {
        return [];
    }
    return sanitizeRestoreEntries(parsed.windows, options);
}

function resolveRestoredWindowBounds(savedBounds, workAreas, {
    primaryWorkArea = null,
    minWidth = MIN_VIEWER_WIDTH,
    minHeight = MIN_VIEWER_HEIGHT,
    defaultWidth = DEFAULT_VIEWER_WIDTH,
    defaultHeight = DEFAULT_VIEWER_HEIGHT,
    fallbackIndex = 0,
    cascadeStep = CASCADE_OFFSET_PX,
} = {}) {
    const cleanSaved = sanitizeBounds(savedBounds);
    const validAreas = Array.isArray(workAreas) ? workAreas.filter(isValidRect) : [];

    if (cleanSaved && validAreas.length > 0) {
        const matched = restoreBounds(cleanSaved, validAreas, { minWidth, minHeight });
        if (matched) {
            return {
                x: matched.x,
                y: matched.y,
                width: matched.width,
                height: matched.height,
                maximized: matched.maximized === true,
                usedFallback: false,
            };
        }
    }

    const maximized = cleanSaved ? cleanSaved.maximized === true : Boolean(savedBounds?.maximized === true);
    const primary = isValidRect(primaryWorkArea) ? primaryWorkArea : (validAreas[0] || null);
    const rawW = cleanSaved ? cleanSaved.width : defaultWidth;
    const rawH = cleanSaved ? cleanSaved.height : defaultHeight;

    if (!primary) {
        return {
            width: Math.max(minWidth, Math.round(rawW)),
            height: Math.max(minHeight, Math.round(rawH)),
            maximized,
            usedFallback: true,
        };
    }

    const width = Math.max(Math.min(rawW, primary.width), Math.min(minWidth, primary.width));
    const height = Math.max(Math.min(rawH, primary.height), Math.min(minHeight, primary.height));
    const availX = Math.max(0, Math.round(primary.width - width));
    const availY = Math.max(0, Math.round(primary.height - height));
    const step = Number.isFinite(cascadeStep) && cascadeStep > 0 ? Math.round(cascadeStep) : CASCADE_OFFSET_PX;
    const idx = Number.isInteger(fallbackIndex) && fallbackIndex >= 0 ? fallbackIndex : 0;

    const originX = Math.min(48, Math.floor(availX / 4));
    const originY = Math.min(48, Math.floor(availY / 4));
    const offsetX = availX > 0 ? ((originX + idx * step) % (availX + 1)) : 0;
    const offsetY = availY > 0 ? ((originY + idx * step) % (availY + 1)) : 0;

    return {
        x: Math.round(primary.x + offsetX),
        y: Math.round(primary.y + offsetY),
        width: Math.round(width),
        height: Math.round(height),
        maximized,
        usedFallback: true,
    };
}

function createTextViewerRestoreStore({
    appDataRoot,
    fileName = DEFAULT_FILE_NAME,
    maxWindows = MAX_RESTORE_WINDOWS,
} = {}) {
    if (!appDataRoot) {
        throw new Error('createTextViewerRestoreStore requires appDataRoot');
    }
    const resolvedRoot = path.resolve(appDataRoot);
    const filePath = path.join(resolvedRoot, fileName);
    const tmpPath = `${filePath}.tmp`;
    const limit = Number.isInteger(maxWindows) && maxWindows > 0 ? maxWindows : MAX_RESTORE_WINDOWS;

    let hasHydrated = false;
    let touched = false;
    let pendingRestoreEntries = [];

    function markTouched() {
        touched = true;
    }

    function consumePersisted() {
        if (hasHydrated) {
            return {
                alreadyConsumed: true,
                entries: pendingRestoreEntries.slice(),
            };
        }
        hasHydrated = true;
        let restored = [];
        if (fs.existsSync(filePath)) {
            try {
                const rawText = fs.readFileSync(filePath, 'utf8');
                const parsed = JSON.parse(rawText);
                restored = parseRestorePayload(parsed, { maxWindows: limit });
            } catch (error) {
                console.warn('[TextViewerRestoreStore] Failed to parse persisted restore session, ignoring:', error.message);
                restored = [];
            } finally {
                removeFileIfExistsSync(filePath);
                removeFileIfExistsSync(tmpPath);
            }
        } else {
            removeFileIfExistsSync(tmpPath);
        }
        pendingRestoreEntries = restored.slice();
        return {
            alreadyConsumed: false,
            entries: pendingRestoreEntries.slice(),
        };
    }

    function completePendingEntry(entry) {
        const index = pendingRestoreEntries.indexOf(entry);
        if (index < 0) return false;
        pendingRestoreEntries.splice(index, 1);
        return true;
    }

    function getPendingEntries() {
        return pendingRestoreEntries.slice();
    }

    function getState() {
        return {
            hasHydrated,
            touched,
            pendingCount: pendingRestoreEntries.length,
            filePath,
        };
    }

    function persistOnExitSync(liveEntries = []) {
        if (!hasHydrated && !touched) {
            return { wrote: false, count: 0, skipped: true, filePath };
        }
        const combined = [
            ...(Array.isArray(liveEntries) ? liveEntries : []),
            ...pendingRestoreEntries,
        ];
        const clean = sanitizeRestoreEntries(combined, { maxWindows: limit });
        if (clean.length === 0) {
            removeFileIfExistsSync(filePath);
            removeFileIfExistsSync(tmpPath);
            return { wrote: false, count: 0, skipped: false, filePath };
        }
        try {
            fs.mkdirSync(resolvedRoot, { recursive: true });
            const payload = JSON.stringify({
                version: SCHEMA_VERSION,
                savedAt: Date.now(),
                windows: clean,
            }, null, 2);
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, filePath);
            return { wrote: true, count: clean.length, skipped: false, filePath };
        } catch (error) {
            removeFileIfExistsSync(tmpPath);
            console.warn('[TextViewerRestoreStore] Failed to persist restore session on exit:', error.message);
            return { wrote: false, count: clean.length, skipped: false, error: error.message, filePath };
        }
    }

    return {
        filePath,
        tmpPath,
        markTouched,
        consumePersisted,
        completePendingEntry,
        getPendingEntries,
        getState,
        persistOnExitSync,
    };
}

module.exports = {
    SCHEMA_VERSION,
    DEFAULT_FILE_NAME,
    MAX_RESTORE_WINDOWS,
    MAX_SCROLL_Y,
    CASCADE_OFFSET_PX,
    DEFAULT_VIEWER_WIDTH,
    DEFAULT_VIEWER_HEIGHT,
    MIN_VIEWER_WIDTH,
    MIN_VIEWER_HEIGHT,
    sanitizeScrollY,
    sanitizeBounds,
    sanitizeScope,
    sanitizeRestoreEntry,
    sanitizeRestoreEntries,
    parseRestorePayload,
    resolveRestoredWindowBounds,
    createTextViewerRestoreStore,
};
