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
 * and sends changed fields to the main-process mirror for exit-time persistence.
 */
export function createMainChatDraftOwner({
    inputElement,
    attachmentOwner,
    selectedItemRef,
    topicIdRef,
    getDefaultEmptyText = null,
    autoResize = null,
    notifySendStateChanged = null,
    syncInputOptimization = null,
    chatAPI = null,
    syncDebounceMs = 150,
    // 用户把某个话题的草稿清空了（发出后清空也算）：告知 { itemType, itemId, topicId }
    onDraftCleared = null,
    windowRef = typeof window !== 'undefined' ? window : null,
} = {}) {
    const drafts = new Map();
    const pending = new Map();
    const deletedItemPrefixes = new Set();
    let attachmentSource;
    let readyToSync = typeof chatAPI?.takeComposerDrafts !== 'function';
    let activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
    let syncTimer = null;
    let disposed = false;
    let hydrated = false;
    let projecting = false;
    let markReady;
    const ready = new Promise(resolve => { markReady = resolve; });
    if (readyToSync) markReady();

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

    const syncChanges = () => {
        if (syncTimer !== null) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        if (!readyToSync || !pending.size || typeof chatAPI?.patchComposerDrafts !== 'function') return;
        try {
            chatAPI.patchComposerDrafts(Object.fromEntries(pending));
            pending.clear();
        } catch (error) {
            console.warn('[MainChatDraftOwner] Failed to sync draft changes:', error);
        }
    };

    const scheduleSyncToMain = () => {
        if (disposed || !readyToSync || !pending.size || typeof chatAPI?.patchComposerDrafts !== 'function') return;
        if (syncTimer !== null) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            if (!disposed) syncChanges();
        }, syncDebounceMs);
    };

    const deleteDraft = key => {
        if (!drafts.delete(key)) return false;
        pending.set(key, null);
        return true;
    };

    const captureKey = key => {
        if (!key || !inputElement) return;
        const previous = drafts.get(key);
        const text = typeof inputElement.value === 'string' ? inputElement.value : '';
        const source = attachmentOwner?.get?.();
        // The attachment owner replaces its frozen array on add/remove/edit.
        let attachments = previous?.attachments ?? [];
        if (source !== attachmentSource) {
            const next = (source || []).map(serializeAttachment).filter(Boolean);
            if (next.length || attachments.length) attachments = next;
            attachmentSource = source;
        }
        const resolveDefaultEmptyText = () => {
            const raw = typeof getDefaultEmptyText === 'function' ? getDefaultEmptyText() : '';
            return typeof raw === 'string' ? raw : '';
        };
        const defaultEmptyText = resolveDefaultEmptyText();
        const isDefaultPlaceholderOnly = Boolean(defaultEmptyText && text.trim() === defaultEmptyText.trim());
        if ((!text.trim() || isDefaultPlaceholderOnly) && attachments.length === 0) {
            if (deleteDraft(key) && typeof onDraftCleared === 'function') {
                // 键是 类型:对象:话题；类型与话题标识里没有冒号
                const [itemType, topicId] = [key.slice(0, key.indexOf(':')), key.slice(key.lastIndexOf(':') + 1)];
                try { onDraftCleared({ itemType, itemId: key.slice(itemType.length + 1, key.lastIndexOf(':')), topicId }); }
                catch (error) { console.warn('[MainChatDraftOwner] draft-cleared listener failed:', error); }
            }
            return;
        }
        const textChanged = previous?.text !== text;
        const attachmentsChanged = previous ? previous.attachments !== attachments : attachments.length > 0;
        if (!textChanged && !attachmentsChanged) return;
        const queued = pending.get(key);
        const patch = { ...queued };
        if (textChanged) patch.text = text;
        // Recreating a deleted draft before the flush must not inherit old attachments.
        if (attachmentsChanged || queued === null) patch.attachments = attachments;
        drafts.set(key, { text, attachments });
        pending.set(key, patch);
    };

    const projectEntryToDom = (entry) => {
        projecting = true;
        try {
            const fallbackText = typeof getDefaultEmptyText === 'function'
                ? (getDefaultEmptyText() || '')
                : '';
            const nextText = typeof entry?.text === 'string'
                ? entry.text
                : (typeof fallbackText === 'string' ? fallbackText : '');
            const nextAttachments = Array.isArray(entry?.attachments)
                ? entry.attachments.map(serializeAttachment).filter(Boolean)
                : [];
            if (inputElement && inputElement.value !== nextText) {
                inputElement.value = nextText;
            }
            if (attachmentOwner) {
                attachmentOwner.ref.set(nextAttachments);
                attachmentSource = attachmentOwner.get();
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
        syncChanges();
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
        syncChanges();
    };

    // 改写不在前台的话题草稿（发送失败时放回原话题）；该话题正显示在输入框时返回 false，由调用方改输入框。
    const updateInactiveDraft = ({ itemType, itemId, topicId } = {}, update) => {
        const key = toDraftScopeKey({ id: itemId, type: itemType }, topicId);
        if (disposed || !key || key === activeKey) return false;
        const previous = drafts.get(key);
        const next = update({ text: previous?.text || '', attachments: previous?.attachments || [] });
        const entry = { text: next.text, attachments: next.attachments.map(serializeAttachment).filter(Boolean) };
        drafts.set(key, entry);
        pending.set(key, entry);
        syncChanges();
        return true;
    };

    const deleteTopics = ({ itemId, itemType, topicIds = [] } = {}) => {
        if (disposed || !itemId || !itemType || !Array.isArray(topicIds) || topicIds.length === 0) {
            return false;
        }
        let changed = false;
        for (const topicId of topicIds) {
            const key = toDraftScopeKey({ id: itemId, type: itemType }, topicId);
            if (!key) continue;
            if (deleteDraft(key)) changed = true;
            else if (!readyToSync) pending.set(key, null);
            if (activeKey === key) {
                activeKey = null;
                projectEntryToDom(null);
                changed = true;
            }
        }
        if (changed) syncChanges();
        return changed;
    };

    const deleteItem = ({ itemId, itemType } = {}) => {
        if (disposed || !itemId || !itemType) return false;
        const prefix = `${itemType}:${itemId}:`;
        if (!readyToSync) deletedItemPrefixes.add(prefix);
        let changed = false;
        for (const key of [...drafts.keys()]) {
            if (key.startsWith(prefix)) {
                changed = deleteDraft(key) || changed;
            }
        }
        if (activeKey && activeKey.startsWith(prefix)) {
            activeKey = null;
            projectEntryToDom(null);
            changed = true;
        }
        if (changed) syncChanges();
        return changed;
    };

    const flushChanges = () => {
        if (disposed) return;
        if (!activeKey) {
            activeKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
        }
        if (activeKey) captureKey(activeKey);
        syncChanges();
    };

    // 把还没送出的改动交给主进程并等它写到磁盘：聊天核心退回的提问放回输入框后，要等这一步才签收。
    // 写入失败时抛出，改动留着下次再送。
    const saveChanges = async () => {
        if (disposed) return;
        flushChanges();
        if (typeof chatAPI?.saveComposerDrafts !== 'function') return;
        await ready; // 启动时取回旧草稿之前不送改动
        if (disposed) return;
        if (syncTimer !== null) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        const batch = [...pending.keys()];
        const patch = Object.fromEntries(pending);
        pending.clear();
        try {
            // 没有新改动也要问一次：先前只送到内存的那些同样要落盘。
            const result = await chatAPI.saveComposerDrafts(patch);
            if (!result?.success) throw new Error(result?.error || '草稿写入失败');
        } catch (error) {
            for (const key of batch) if (!pending.has(key)) pending.set(key, drafts.get(key) || null);
            throw error;
        }
    };

    const flushSnapshot = () => {
        if (disposed) return {};
        flushChanges();
        return serializeDrafts();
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
                if (pending.has(key)) {
                    // A local pre-hydration edit replaces the restored draft,
                    // including an explicit empty attachment list.
                    const local = drafts.get(key);
                    if (local) pending.set(key, local);
                    continue;
                }
                if ([...deletedItemPrefixes].some(prefix => key.startsWith(prefix))) {
                    pending.set(key, null);
                    continue;
                }
                const text = typeof entry?.text === 'string' ? entry.text : '';
                const attachments = Array.isArray(entry?.attachments)
                    ? entry.attachments.map(serializeAttachment).filter(Boolean)
                    : [];
                if (!text.trim() && attachments.length === 0) continue;
                drafts.set(key, { text, attachments });
            }
            const currentKey = toDraftScopeKey(selectedItemRef?.get?.(), topicIdRef?.get?.());
            if (currentKey && drafts.has(currentKey)) {
                const fallbackText = typeof getDefaultEmptyText === 'function'
                    ? (getDefaultEmptyText() || '')
                    : '';
                const domTrimmed = (inputElement?.value || '').trim();
                const domEmpty = (!domTrimmed || (typeof fallbackText === 'string' && fallbackText && domTrimmed === fallbackText.trim()))
                    && (attachmentOwner?.get?.() || []).length === 0;
                if (domEmpty) {
                    activeKey = currentKey;
                    projectEntryToDom(drafts.get(currentKey));
                }
            }
            return persisted;
        } catch (error) {
            console.warn('[MainChatDraftOwner] Failed to hydrate persisted drafts:', error);
            return {};
        } finally {
            readyToSync = true;
            markReady();
            deletedItemPrefixes.clear();
            if (!disposed) syncChanges();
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
        updateInactiveDraft,
        deleteTopics,
        deleteItem,
        flushChanges,
        saveChanges,
        flushSnapshot,
        getDraft: (item, topicId) => {
            const key = toDraftScopeKey(item, topicId);
            return key ? drafts.get(key) || null : null;
        },
        getActiveKey: () => activeKey,
        size: () => drafts.size,
        dispose() {
            if (disposed) return;
            flushChanges();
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
