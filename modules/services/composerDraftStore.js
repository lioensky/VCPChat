'use strict';

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const VALID_KEY_PATTERN = /^(agent|group):([^:\s][^:]*):(.+)$/;

function cloneJsonSafe(value) {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        const next = [];
        for (const item of value) {
            const cloned = cloneJsonSafe(item);
            if (cloned !== undefined) next.push(cloned);
        }
        return next;
    }
    if (typeof value === 'object') {
        const next = {};
        for (const [k, v] of Object.entries(value)) {
            if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) continue;
            const cloned = cloneJsonSafe(v);
            if (cloned !== undefined) next[k] = cloned;
        }
        return next;
    }
    return undefined;
}

function resolveLocalFilePath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const trimmed = rawPath.trim();
    if (/^file:\/\//i.test(trimmed)) {
        try {
            return fileURLToPath(trimmed);
        } catch {
            return null;
        }
    }
    if (/^[a-z]+:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
        return null;
    }
    return trimmed;
}

function isAttachmentAvailable(attachment) {
    const candidates = [
        attachment?._fileManagerData?.filePath,
        attachment?._fileManagerData?.internalPath,
        attachment?.localPath,
    ];
    let checkedLocalPath = false;
    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        const resolved = resolveLocalFilePath(candidate);
        if (!resolved) continue;
        checkedLocalPath = true;
        try {
            if (fs.existsSync(resolved)) return true;
        } catch {
            // Try remaining path candidates.
        }
    }
    if (checkedLocalPath) return false;
    return typeof attachment?.localPath === 'string' && attachment.localPath.trim().length > 0;
}

function sanitizeAttachment(raw, { validateFiles = false } = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const fileMeta = raw.file && typeof raw.file === 'object' ? raw.file : {};
    const fmData = raw._fileManagerData && typeof raw._fileManagerData === 'object'
        ? cloneJsonSafe(raw._fileManagerData) || {}
        : {};
    const originalName = String(raw.originalName || fileMeta.name || fmData.originalName || '').trim();
    const localPath = String(raw.localPath || fmData.internalPath || '').trim();
    if (!localPath) return null;

    const entry = {
        originalName: originalName || path.basename(localPath) || 'attachment',
        localPath,
        file: {
            name: String(fileMeta.name || originalName || path.basename(localPath) || 'attachment'),
            type: String(fileMeta.type || fmData.fileType || 'application/octet-stream'),
            size: Number.isFinite(Number(fileMeta.size ?? fmData.size)) ? Number(fileMeta.size ?? fmData.size) : 0,
        },
        _fileManagerData: fmData,
    };
    if (raw.isLiveReference === true || fmData.isLiveReference === true) {
        entry.isLiveReference = true;
    }
    if (raw.pdfMeta && typeof raw.pdfMeta === 'object') {
        entry.pdfMeta = cloneJsonSafe(raw.pdfMeta);
    }
    if (Array.isArray(raw.imageFrames)) {
        entry.imageFrames = cloneJsonSafe(raw.imageFrames);
    }
    if (validateFiles && !isAttachmentAvailable(entry)) {
        return null;
    }
    return entry;
}

function sanitizeDraftMap(rawDrafts, { validateFiles = false } = {}) {
    if (!rawDrafts || typeof rawDrafts !== 'object' || Array.isArray(rawDrafts)) {
        return {};
    }
    const clean = {};
    for (const [key, value] of Object.entries(rawDrafts)) {
        if (typeof key !== 'string' || !VALID_KEY_PATTERN.test(key)) continue;
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const text = typeof value.text === 'string' ? value.text : '';
        const rawAttachments = Array.isArray(value.attachments) ? value.attachments : [];
        const attachments = rawAttachments
            .map(item => sanitizeAttachment(item, { validateFiles }))
            .filter(Boolean);
        if (!text.trim() && attachments.length === 0) continue;
        clean[key] = { text, attachments };
    }
    return clean;
}

function removeFileIfExistsSync(targetPath) {
    try {
        if (fs.existsSync(targetPath)) {
            fs.unlinkSync(targetPath);
        }
    } catch (error) {
        console.warn(`[ComposerDraftStore] Failed to remove ${targetPath}:`, error.message);
    }
}

function createComposerDraftStore({ appDataRoot, fileName = 'composer-drafts.json' } = {}) {
    if (!appDataRoot) {
        throw new Error('createComposerDraftStore requires appDataRoot');
    }
    const resolvedRoot = path.resolve(appDataRoot);
    const filePath = path.join(resolvedRoot, fileName);
    const tmpPath = `${filePath}.tmp`;
    let inMemoryDrafts = {};
    let hasHydratedOrSynced = false;

    function setSnapshot(rawDrafts) {
        hasHydratedOrSynced = true;
        inMemoryDrafts = sanitizeDraftMap(rawDrafts, { validateFiles: false });
        return Object.keys(inMemoryDrafts).length;
    }

    function applyPatch(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
        hasHydratedOrSynced = true;
        for (const [key, change] of Object.entries(patch)) {
            if (!VALID_KEY_PATTERN.test(key)) continue;
            if (change === null) {
                delete inMemoryDrafts[key];
                continue;
            }
            if (!change || typeof change !== 'object' || Array.isArray(change)) continue;
            const previous = inMemoryDrafts[key];
            const text = typeof change.text === 'string' ? change.text : previous?.text ?? '';
            const attachments = Array.isArray(change.attachments)
                ? change.attachments.map(item => sanitizeAttachment(item)).filter(Boolean)
                : previous?.attachments ?? [];
            if (!text.trim() && attachments.length === 0) delete inMemoryDrafts[key];
            else inMemoryDrafts[key] = { text, attachments };
        }
    }
    function getSnapshot() {
        return cloneJsonSafe(inMemoryDrafts) || {};
    }

    function takePersisted() {
        hasHydratedOrSynced = true;
        let restored = {};
        if (fs.existsSync(filePath)) {
            try {
                const rawText = fs.readFileSync(filePath, 'utf8');
                const parsed = JSON.parse(rawText);
                const payload = parsed && typeof parsed === 'object' && parsed.drafts && typeof parsed.drafts === 'object'
                    ? parsed.drafts
                    : parsed;
                restored = sanitizeDraftMap(payload, { validateFiles: true });
            } catch (error) {
                console.warn('[ComposerDraftStore] Failed to parse persisted drafts, ignoring:', error.message);
                restored = {};
            } finally {
                removeFileIfExistsSync(filePath);
                removeFileIfExistsSync(tmpPath);
            }
            inMemoryDrafts = { ...restored };
        } else {
            removeFileIfExistsSync(tmpPath);
            restored = sanitizeDraftMap(inMemoryDrafts, { validateFiles: true });
            inMemoryDrafts = { ...restored };
        }
        return {
            success: true,
            drafts: cloneJsonSafe(restored) || {},
        };
    }

    function persistOnExitSync() {
        if (!hasHydratedOrSynced) {
            return { wrote: false, count: 0, skipped: true, filePath };
        }
        const clean = sanitizeDraftMap(inMemoryDrafts, { validateFiles: false });
        const keys = Object.keys(clean);
        if (keys.length === 0) {
            removeFileIfExistsSync(filePath);
            removeFileIfExistsSync(tmpPath);
            return { wrote: false, count: 0, filePath };
        }
        try {
            fs.mkdirSync(resolvedRoot, { recursive: true });
            const payload = JSON.stringify({
                version: 1,
                savedAt: Date.now(),
                drafts: clean,
            }, null, 2);
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, filePath);
            return { wrote: true, count: keys.length, filePath };
        } catch (error) {
            removeFileIfExistsSync(tmpPath);
            console.warn('[ComposerDraftStore] Failed to persist drafts on exit:', error.message);
            return { wrote: false, count: keys.length, error: error.message, filePath };
        }
    }

    return {
        filePath,
        setSnapshot,
        applyPatch,
        getSnapshot,
        takePersisted,
        persistOnExitSync,
    };
}

module.exports = {
    createComposerDraftStore,
    sanitizeDraftMap,
    sanitizeAttachment,
};
