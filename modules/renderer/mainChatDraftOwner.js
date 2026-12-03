function cloneJsonValue(value) {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        const result = [];
        for (const item of value) {
            const cloned = cloneJsonValue(item);
            if (cloned !== undefined) result.push(cloned);
        }
        return result;
    }
    if (typeof value === 'object') {
        const result = {};
        for (const [key, nested] of Object.entries(value)) {
            if (typeof nested === 'function' || typeof nested === 'symbol' || nested === undefined) continue;
            const cloned = cloneJsonValue(nested);
            if (cloned !== undefined) result[key] = cloned;
        }
        return result;
    }
    return undefined;
}

function serializeAttachment(af) {
    if (!af || typeof af !== 'object') return null;
    const fileMeta = af.file && typeof af.file === 'object' ? af.file : {};
    const fmData = af._fileManagerData && typeof af._fileManagerData === 'object'
        ? (cloneJsonValue(af._fileManagerData) || {})
        : {};
    const localPath = String(af.localPath || fmData.internalPath || '').trim();
    if (!localPath) return null;
    const originalName = String(af.originalName || fileMeta.name || fmData.originalName || 'attachment');
    const serialized = {
        originalName,
        localPath,
        file: {
            name: String(fileMeta.name || originalName),
            type: String(fileMeta.type || fmData.fileType || 'application/octet-stream'),
            size: Number.isFinite(Number(fileMeta.size ?? fmData.size)) ? Number(fileMeta.size ?? fmData.size) : 0,
        },
        _fileManagerData: fmData,
    };
    if (af.isLiveReference === true || fmData.isLiveReference === true) {
        serialized.isLiveReference = true;
    }
    if (af.pdfMeta && typeof af.pdfMeta === 'object') {
        serialized.pdfMeta = cloneJsonValue(af.pdfMeta);
    }
    if (Array.isArray(af.imageFrames)) {
        serialized.imageFrames = cloneJsonValue(af.imageFrames);
    }
    return serialized;
}

export function toDraftScopeKey(item, topicId) {
    if (!item || (item.type !== 'agent' && item.type !== 'group')) return null;
    const itemId = typeof item.id === 'string' ? item.id.trim() : '';
    const topic = typeof topicId === 'string' ? topicId.trim() : '';
    if (!itemId || !topic) return null;
    return `${item.type}:${itemId}:${topic}`;
}

/**
 * Owns per-topic composer drafts (text + attachments) purely in memory while running,
 * and exchanges lightweight RAM snapshots with main process for exit-time persistence.
 */
export function createMainChatDraftOwner({
    inputElement,
    attachmentOwner,
    selectedItemRef,
    topicIdRef,
    autoResize = null,
    notifySendStateChanged = null,
    syncInputOptimization = null,
    chatAPI = null,
    syncDebounceMs = 150,
    windowRef = typeof window !== 'undefined' ? window : null,
} = {}) {
    const drafts = new Map();
    let activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
    let syncTimer = null;
    let disposed = false;
    let hydrated = false;
    let projecting = false;

    const serializeDrafts = () => {
        const payload = {};
        for (const [key, entry] of drafts.entries()) {
            const text = typeof entry?.text === 'string' ? entry.text : '';
            const attachments = Array.isArray(entry?.attachments)
                ? entry.attachments.map(serializeAttachment).filter(Boolean)
                : [];
            if (!text.trim() && attachments.length === 0) continue;
            payload[key] = { text, attachments };
        }
        return payload;
    };

    const sendSnapshotToMain = () => {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        const snapshot = serializeDrafts();
        try {
            chatAPI?.syncComposerDrafts?.(snapshot);
        } catch (error) {
            console.warn('[MainChatDraftOwner] Failed to sync draft snapshot:', error);
        }
        return snapshot;
    };

    const scheduleSyncToMain = () => {
        if (disposed || typeof chatAPI?.syncComposerDrafts !== 'function') return;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            if (!disposed) sendSnapshotToMain();
        }, syncDebounceMs);
    };

    const captureKey = (key) => {
        if (!key || !inputElement) return;
        const text = typeof inputElement.value === 'string' ? inputElement.value : '';
        const attachments = (attachmentOwner?.get?.() || [])
            .map(serializeAttachment)
            .filter(Boolean);
        if (!text.trim() && attachments.length === 0) {
            drafts.delete(key);
            return;
        }
        drafts.set(key, { text, attachments });
    };

    const projectEntryToDom = (entry) => {
        projecting = true;
        try {
            const nextText = typeof entry?.text === 'string' ? entry.text : '';
            const nextAttachments = Array.isArray(entry?.attachments)
                ? entry.attachments.map(serializeAttachment).filter(Boolean)
                : [];
            if (inputElement && inputElement.value !== nextText) {
                inputElement.value = nextText;
            }
            if (attachmentOwner) {
                attachmentOwner.ref.set(nextAttachments);
                attachmentOwner.syncPreview();
            }
            autoResize?.();
            syncInputOptimization?.();
            notifySendStateChanged?.();
        } finally {
            projecting = false;
        }
    };

    const syncScope = (nextScope = null) => {
        if (disposed) return false;
        const item = nextScope && 'item' in nextScope ? nextScope.item : selectedItemRef?.get?.();
        const topicId = nextScope && 'topicId' in nextScope ? nextScope.topicId : topicIdRef?.get?.();
        const nextKey = toDraftScopeKey(item, topicId);
        if (nextKey === activeKey) return false;

        if (activeKey) {
            captureKey(activeKey);
        }
        activeKey = nextKey;
        projectEntryToDom(nextKey ? drafts.get(nextKey) : null);
        sendSnapshotToMain();
        return true;
    };

    const onInput = () => {
        if (disposed || projecting) return;
        if (!activeKey) {
            activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
        }
        if (!activeKey) return;
        captureKey(activeKey);
        scheduleSyncToMain();
    };

    const onAttachmentsChanged = () => {
        if (disposed || projecting) return;
        if (!activeKey) {
            activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
        }
        if (!activeKey) return;
        captureKey(activeKey);
        sendSnapshotToMain();
    };

    const deleteTopics = ({ itemId, itemType, topicIds = [] } = {}) => {
        if (disposed || !itemId || !itemType || !Array.isArray(topicIds) || topicIds.length === 0) {
            return false;
        }
        let changed = false;
        for (const topicId of topicIds) {
            const key = toDraftScopeKey({ id: itemId, type: itemType }, topicId);
            if (!key) continue;
            if (drafts.delete(key)) changed = true;
            if (activeKey === key) {
                activeKey = null;
                projectEntryToDom(null);
                changed = true;
            }
        }
        if (changed) sendSnapshotToMain();
        return changed;
    };

    const deleteItem = ({ itemId, itemType } = {}) => {
        if (disposed || !itemId || !itemType) return false;
        const prefix = `${itemType}:${itemId}:`;
        let changed = false;
        for (const key of [...drafts.keys()]) {
            if (key.startsWith(prefix)) {
                drafts.delete(key);
                changed = true;
            }
        }
        if (activeKey && activeKey.startsWith(prefix)) {
            activeKey = null;
            projectEntryToDom(null);
            changed = true;
        }
        if (changed) sendSnapshotToMain();
        return changed;
    };

    const flushSnapshot = () => {
        if (disposed) return {};
        if (!activeKey) {
            activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
        }
        if (activeKey) captureKey(activeKey);
        return sendSnapshotToMain();
    };

    const hydrate = async () => {
        if (disposed || hydrated || typeof chatAPI?.takeComposerDrafts !== 'function') {
            hydrated = true;
            return {};
        }
        hydrated = true;
        try {
            const response = await chatAPI.takeComposerDrafts();
            if (disposed) return {};
            const persisted = response?.drafts && typeof response.drafts === 'object' ? response.drafts : {};
            for (const [key, entry] of Object.entries(persisted)) {
                if (drafts.has(key)) continue;
                const text = typeof entry?.text === 'string' ? entry.text : '';
                const attachments = Array.isArray(entry?.attachments)
                    ? entry.attachments.map(serializeAttachment).filter(Boolean)
                    : [];
                if (!text.trim() && attachments.length === 0) continue;
                drafts.set(key, { text, attachments });
            }
            const currentKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
            if (currentKey && drafts.has(currentKey)) {
                const domEmpty = !(inputElement?.value || '').trim()
                    && (attachmentOwner?.get?.() || []).length === 0;
                if (domEmpty) {
                    activeKey = currentKey;
                    projectEntryToDom(drafts.get(currentKey));
                }
            }
            return sendSnapshotToMain();
        } catch (error) {
            console.warn('[MainChatDraftOwner] Failed to hydrate persisted drafts:', error);
            return {};
        }
    };

    if (windowRef) {
        windowRef.__vcpFlushComposerDrafts = () => flushSnapshot();
    }

    return Object.freeze({
        hydrate,
        syncScope,
        onInput,
        onAttachmentsChanged,
        deleteTopics,
        deleteItem,
        flushSnapshot,
        getDraft: (item, topicId) => {
            const key = toDraftScopeKey(item, topicId);
            return key ? drafts.get(key) || null : null;
        },
        getActiveKey: () => activeKey,
        size: () => drafts.size,
        dispose() {
            if (disposed) return;
            flushSnapshot();
            disposed = true;
            if (syncTimer) {
                clearTimeout(syncTimer);
                syncTimer = null;
            }
            if (windowRef && windowRef.__vcpFlushComposerDrafts) {
                delete windowRef.__vcpFlushComposerDrafts;
            }
        },
    });
}
