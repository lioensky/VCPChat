const MAX_SCROLL_STATES = 1000;
const DEFAULT_SYNC_DELAY_MS = 250;
const DEFAULT_SCROLL_DEBOUNCE_MS = 250;
const BOTTOM_THRESHOLD_PX = 2;

function scopeKeyFor(scope) {
    if (!scope || typeof scope !== 'object') return null;
    const itemId = typeof scope.itemId === 'string' && scope.itemId.trim() ? scope.itemId.trim() : null;
    const topicId = typeof scope.topicId === 'string' && scope.topicId.trim() ? scope.topicId.trim() : null;
    const itemType = scope.itemType === 'group' ? 'group' : 'agent';
    if (!itemId || !topicId) return null;
    return `${itemType}:${itemId}:${topicId}`;
}

function normalizeAnchorRecord(record) {
    if (!record || typeof record !== 'object' || record.mode === 'bottom') return null;
    const messageId = typeof record.messageId === 'string' && record.messageId.trim()
        ? record.messageId.trim()
        : null;
    const rawIndex = Number(record.messageIndex);
    const messageIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const rawOffset = Number(record.offset);
    const offset = Number.isFinite(rawOffset) ? Math.round(rawOffset * 100) / 100 : 0;
    const rawDist = Number(record.distanceFromBottom);
    const distanceFromBottom = Number.isFinite(rawDist) && rawDist >= 0
        ? Math.round(rawDist * 100) / 100
        : 0;
    if (!messageId && messageIndex === 0 && offset === 0 && distanceFromBottom === 0) {
        return null;
    }
    const rawUpdatedAt = Number(record.updatedAt);
    return {
        mode: 'anchor',
        messageId,
        messageIndex,
        offset,
        distanceFromBottom,
        updatedAt: Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now(),
    };
}

export function captureViewportScrollTarget(scrollContainer, messagesRoot, uiHelper = null) {
    if (!scrollContainer || !messagesRoot) return null;
    if (scrollContainer.clientHeight <= 0 || scrollContainer.scrollHeight <= 0) {
        return null;
    }

    const meta = uiHelper?.getChatScrollSnapshotMeta?.(scrollContainer);
    if (meta) {
        if (meta.followBottom === true || meta.distanceFromBottom <= BOTTOM_THRESHOLD_PX) {
            return { mode: 'bottom' };
        }
    } else {
        const dist = scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
        if (!Number.isFinite(dist) || dist <= BOTTOM_THRESHOLD_PX) {
            return { mode: 'bottom' };
        }
    }

    if (scrollContainer.scrollHeight <= scrollContainer.clientHeight + BOTTOM_THRESHOLD_PX) {
        return { mode: 'bottom' };
    }

    const containerRect = scrollContainer.getBoundingClientRect();
    let items;
    try {
        items = messagesRoot.querySelectorAll(':scope > .message-item');
    } catch (selectorError) {
        void selectorError;
        items = messagesRoot.querySelectorAll('.message-item');
    }
    if (!items || items.length === 0) {
        return { mode: 'bottom' };
    }

    let firstVisibleEl = null;
    let firstVisibleIndex = 0;
    for (let i = 0; i < items.length; i += 1) {
        const el = items[i];
        const rect = el.getBoundingClientRect();
        if (rect.bottom > containerRect.top + 2) {
            firstVisibleEl = el;
            firstVisibleIndex = i;
            break;
        }
    }

    if (!firstVisibleEl) {
        return { mode: 'bottom' };
    }

    const elRect = firstVisibleEl.getBoundingClientRect();
    const messageId = typeof firstVisibleEl.dataset?.messageId === 'string' && firstVisibleEl.dataset.messageId.trim()
        ? firstVisibleEl.dataset.messageId.trim()
        : null;
    const distanceFromBottom = Math.max(
        0,
        Math.round((scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight) * 100) / 100
    );

    return {
        mode: 'anchor',
        messageId,
        messageIndex: firstVisibleIndex,
        offset: Math.round((elRect.top - containerRect.top) * 100) / 100,
        distanceFromBottom,
        updatedAt: Date.now(),
    };
}

export function createMainChatScrollOwner({
    electronAPI = null,
    getScrollContainer = () => null,
    getMessagesRoot = () => null,
    uiHelper = null,
    maxEntries = MAX_SCROLL_STATES,
    syncDelayMs = DEFAULT_SYNC_DELAY_MS,
    scrollDebounceMs = DEFAULT_SCROLL_DEBOUNCE_MS,
    exposeWindowFlushHook = true,
} = {}) {
    const states = new Map();
    let activeRenderedScopeKey = null;
    let firstRevealSettled = false;
    let syncTimer = null;
    let scrollDebounceTimer = null;
    let disposed = false;
    let hydrated = false;

    function pruneIfNeeded() {
        if (states.size <= maxEntries) return;
        const sorted = Array.from(states.entries())
            .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
        states.clear();
        for (let i = 0; i < Math.min(maxEntries, sorted.length); i += 1) {
            states.set(sorted[i][0], sorted[i][1]);
        }
    }

    function exportSnapshot() {
        const snapshot = {};
        for (const [key, entry] of states.entries()) {
            const clean = normalizeAnchorRecord(entry);
            if (clean) {
                snapshot[key] = clean;
            }
        }
        return snapshot;
    }

    function syncNow() {
        if (disposed || !hydrated || typeof electronAPI?.syncTopicScrollStates !== 'function') return;
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        try {
            electronAPI.syncTopicScrollStates(exportSnapshot());
        } catch (error) {
            console.warn('[MainChatScrollOwner] Failed to sync scroll states:', error?.message || error);
        }
    }

    function scheduleSync() {
        if (disposed || !hydrated || typeof electronAPI?.syncTopicScrollStates !== 'function') return;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            syncNow();
        }, syncDelayMs);
    }

    function saveActiveViewportNow() {
        if (disposed || !activeRenderedScopeKey || !firstRevealSettled) return false;
        const scrollContainer = getScrollContainer?.();
        const messagesRoot = getMessagesRoot?.();
        const captured = captureViewportScrollTarget(scrollContainer, messagesRoot, uiHelper);
        if (!captured) return false;

        if (captured.mode === 'bottom') {
            if (states.delete(activeRenderedScopeKey)) {
                scheduleSync();
            }
            return true;
        }

        const clean = normalizeAnchorRecord(captured);
        if (!clean) {
            if (states.delete(activeRenderedScopeKey)) {
                scheduleSync();
            }
            return true;
        }

        states.set(activeRenderedScopeKey, clean);
        pruneIfNeeded();
        scheduleSync();
        return true;
    }

    function setRenderedScope(scope, { settled = false } = {}) {
        const key = scopeKeyFor(scope);
        activeRenderedScopeKey = key;
        firstRevealSettled = Boolean(key && settled);
    }

    function markFirstRevealSettled(scope) {
        const key = scopeKeyFor(scope);
        if (!key) return;
        if (activeRenderedScopeKey === null) {
            activeRenderedScopeKey = key;
        }
        if (activeRenderedScopeKey === key) {
            firstRevealSettled = true;
        }
    }

    function clearRenderedScope() {
        if (scrollDebounceTimer) {
            clearTimeout(scrollDebounceTimer);
            scrollDebounceTimer = null;
        }
        activeRenderedScopeKey = null;
        firstRevealSettled = false;
    }

    function onViewportScroll() {
        if (disposed || !activeRenderedScopeKey || !firstRevealSettled) return;
        const scrollContainer = getScrollContainer?.();
        const meta = uiHelper?.getChatScrollSnapshotMeta?.(scrollContainer);
        if (meta?.programmatic) return;

        if (scrollDebounceTimer) clearTimeout(scrollDebounceTimer);
        scrollDebounceTimer = setTimeout(() => {
            scrollDebounceTimer = null;
            saveActiveViewportNow();
        }, scrollDebounceMs);
    }

    function getTargetForScope(scope) {
        const key = scopeKeyFor(scope);
        if (!key) return null;
        const found = states.get(key);
        return found ? { ...found } : null;
    }

    function deleteScope(scope) {
        const key = typeof scope === 'string' ? scope : scopeKeyFor(scope);
        if (!key) return false;
        const changed = states.delete(key);
        if (activeRenderedScopeKey === key) {
            firstRevealSettled = false;
        }
        if (changed) scheduleSync();
        return changed;
    }

    function deleteTopics(deletion) {
        if (!deletion || typeof deletion !== 'object') return false;
        const itemId = typeof deletion.itemId === 'string' ? deletion.itemId.trim() : '';
        const itemType = deletion.itemType === 'group' ? 'group' : 'agent';
        const topicIds = Array.isArray(deletion.topicIds) ? deletion.topicIds : [];
        if (!itemId || topicIds.length === 0) return false;

        let changed = false;
        for (const topicId of topicIds) {
            const key = `${itemType}:${itemId}:${topicId}`;
            if (states.delete(key)) {
                changed = true;
            }
            if (activeRenderedScopeKey === key) {
                clearRenderedScope();
            }
        }
        if (changed) scheduleSync();
        return changed;
    }

    function deleteItem(item) {
        if (!item || typeof item !== 'object') return false;
        const rawId = typeof item.itemId === 'string'
            ? item.itemId
            : (typeof item.id === 'string' ? item.id : '');
        const itemId = rawId.trim();
        const rawType = item.itemType || item.type;
        const itemType = rawType === 'group' ? 'group' : 'agent';
        if (!itemId) return false;

        const prefix = `${itemType}:${itemId}:`;
        let changed = false;
        for (const key of Array.from(states.keys())) {
            if (key.startsWith(prefix)) {
                states.delete(key);
                changed = true;
            }
        }
        if (activeRenderedScopeKey && activeRenderedScopeKey.startsWith(prefix)) {
            clearRenderedScope();
        }
        if (changed) scheduleSync();
        return changed;
    }

    async function hydrate() {
        if (hydrated || disposed) return exportSnapshot();
        hydrated = true;
        if (typeof electronAPI?.takeTopicScrollStates !== 'function') {
            return exportSnapshot();
        }
        try {
            const result = await electronAPI.takeTopicScrollStates();
            const persisted = result?.states;
            if (persisted && typeof persisted === 'object') {
                for (const [key, entry] of Object.entries(persisted)) {
                    if (states.has(key)) continue;
                    const clean = normalizeAnchorRecord(entry);
                    if (clean) {
                        states.set(key, clean);
                    }
                }
                pruneIfNeeded();
            }
            syncNow();
        } catch (error) {
            console.warn('[MainChatScrollOwner] Failed to hydrate persisted scroll states:', error?.message || error);
        }
        return exportSnapshot();
    }

    function flushSnapshot() {
        if (disposed || !hydrated) return null;
        if (scrollDebounceTimer) {
            clearTimeout(scrollDebounceTimer);
            scrollDebounceTimer = null;
        }
        saveActiveViewportNow();
        const snapshot = exportSnapshot();
        if (typeof electronAPI?.syncTopicScrollStates === 'function') {
            if (syncTimer) {
                clearTimeout(syncTimer);
                syncTimer = null;
            }
            try {
                electronAPI.syncTopicScrollStates(snapshot);
            } catch (error) {
                console.warn('[MainChatScrollOwner] Failed to flush scroll states:', error?.message || error);
            }
        }
        return snapshot;
    }

    function dispose() {
        if (disposed) return;
        flushSnapshot();
        disposed = true;
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        if (scrollDebounceTimer) {
            clearTimeout(scrollDebounceTimer);
            scrollDebounceTimer = null;
        }
        if (exposeWindowFlushHook && typeof window !== 'undefined' && window.__vcpFlushTopicScrollStates === flushSnapshot) {
            delete window.__vcpFlushTopicScrollStates;
        }
    }

    if (exposeWindowFlushHook && typeof window !== 'undefined') {
        window.__vcpFlushTopicScrollStates = flushSnapshot;
    }

    return {
        scopeKeyFor,
        setRenderedScope,
        markFirstRevealSettled,
        clearRenderedScope,
        saveActiveViewportNow,
        onViewportScroll,
        getTargetForScope,
        deleteScope,
        deleteTopics,
        deleteItem,
        hydrate,
        exportSnapshot,
        flushSnapshot,
        dispose,
        getActiveRenderedScopeKey: () => activeRenderedScopeKey,
        isFirstRevealSettled: () => firstRevealSettled,
        isHydrated: () => hydrated,
    };
}
