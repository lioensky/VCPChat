const fs = require('fs');
const path = require('path');

const SCROLL_STATE_FILENAME = 'topic-scroll-states.json';
const SCROLL_STATE_VERSION = 1;
const MAX_SCROLL_STATE_ENTRIES = 1000;
const VALID_KEY_PATTERN = /^(agent|group):([^:\s][^:]*):(.+)$/;

function isValidScrollStateKey(key) {
    return typeof key === 'string' && VALID_KEY_PATTERN.test(key);
}

function normalizeScrollStateEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.mode === 'bottom') return null;

    const messageId = typeof entry.messageId === 'string' && entry.messageId.trim()
        ? entry.messageId.trim()
        : null;
    const rawIndex = Number(entry.messageIndex);
    const messageIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const rawOffset = Number(entry.offset);
    const offset = Number.isFinite(rawOffset) ? Math.round(rawOffset * 100) / 100 : 0;
    const rawDist = Number(entry.distanceFromBottom);
    const distanceFromBottom = Number.isFinite(rawDist) && rawDist >= 0
        ? Math.round(rawDist * 100) / 100
        : 0;

    // 至少要有有效消息标识、非零索引或非零距底偏移之一
    if (!messageId && messageIndex === 0 && offset === 0 && distanceFromBottom === 0) {
        return null;
    }

    const rawUpdatedAt = Number(entry.updatedAt);
    const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now();

    return {
        mode: 'anchor',
        messageId,
        messageIndex,
        offset,
        distanceFromBottom,
        updatedAt,
    };
}

function normalizeScrollStatesSnapshot(raw) {
    const normalized = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return normalized;

    const entries = [];
    for (const [key, entry] of Object.entries(raw)) {
        if (!isValidScrollStateKey(key)) continue;
        const clean = normalizeScrollStateEntry(entry);
        if (!clean) continue;
        entries.push([key, clean]);
    }

    if (entries.length > MAX_SCROLL_STATE_ENTRIES) {
        entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
        entries.length = MAX_SCROLL_STATE_ENTRIES;
    }

    for (const [key, clean] of entries) {
        normalized[key] = clean;
    }
    return normalized;
}

function createTopicScrollStateStore({ appDataRoot } = {}) {
    if (!appDataRoot) {
        throw new Error('appDataRoot is required for createTopicScrollStateStore');
    }

    const filePath = path.join(appDataRoot, SCROLL_STATE_FILENAME);
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    let inMemoryStates = {};
    let hasTakenPersisted = false;
    let hasReceivedSnapshot = false;

    function deletePersistedFileSync() {
        try {
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (error) {
            console.warn('[TopicScrollStateStore] Failed to remove old scroll state file:', error.message);
        }
    }

    function readPersistedFileSync() {
        try {
            if (!fs.existsSync(filePath)) return {};
            const rawText = fs.readFileSync(filePath, 'utf8');
            if (!rawText || !rawText.trim()) return {};
            const parsed = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object') return {};
            const statesSource = parsed.version === SCROLL_STATE_VERSION && parsed.states
                ? parsed.states
                : parsed;
            return normalizeScrollStatesSnapshot(statesSource);
        } catch (error) {
            console.warn('[TopicScrollStateStore] Failed to read persisted scroll states:', error.message);
            return {};
        }
    }

    function takePersisted() {
        if (!hasTakenPersisted) {
            const persisted = readPersistedFileSync();
            inMemoryStates = { ...persisted, ...inMemoryStates };
            hasTakenPersisted = true;
            deletePersistedFileSync();
        }
        return {
            success: true,
            states: { ...inMemoryStates },
        };
    }

    function setSnapshot(snapshot) {
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
            hasReceivedSnapshot = true;
        }
        inMemoryStates = normalizeScrollStatesSnapshot(snapshot);
    }

    function getSnapshot() {
        return { ...inMemoryStates };
    }

    function persistOnExitSync() {
        const clean = normalizeScrollStatesSnapshot(inMemoryStates);
        inMemoryStates = clean;
        if (Object.keys(clean).length === 0) {
            if (!hasTakenPersisted && !hasReceivedSnapshot) {
                return { success: true, count: 0, written: false, preservedExisting: true };
            }
            deletePersistedFileSync();
            return { success: true, count: 0, written: false };
        }
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const payload = JSON.stringify({
                version: SCROLL_STATE_VERSION,
                savedAt: Date.now(),
                states: clean,
            });
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, filePath);
            return { success: true, count: Object.keys(clean).length, written: true };
        } catch (error) {
            console.warn('[TopicScrollStateStore] Failed to persist scroll states on exit:', error.message);
            try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch (cleanupError) {
                void cleanupError;
            }
            return { success: false, error: error.message };
        }
    }

    return {
        takePersisted,
        setSnapshot,
        getSnapshot,
        persistOnExitSync,
        getStorePath: () => filePath,
        maxEntries: MAX_SCROLL_STATE_ENTRIES,
    };
}

module.exports = {
    createTopicScrollStateStore,
    isValidScrollStateKey,
    normalizeScrollStateEntry,
    normalizeScrollStatesSnapshot,
    MAX_SCROLL_STATE_ENTRIES,
    SCROLL_STATE_FILENAME,
};
