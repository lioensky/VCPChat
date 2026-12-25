/** Owns the main window's pending attachment state and preview projection. */
import { reconcileAttachmentsOrder } from './attachmentSortable.js';

let composerAttachmentUidSeq = 0;
const itemUidMap = new WeakMap();

export function getOrAssignAttachmentEditUid(item) {
    if (!item || typeof item !== 'object') return null;
    const existing = item._clientEditUid || item._fileManagerData?._clientEditUid || itemUidMap.get(item);
    const uid = existing || `att_uid_${Date.now().toString(36)}_${++composerAttachmentUidSeq}`;
    itemUidMap.set(item, uid);
    if (!item._clientEditUid && !Object.isFrozen(item)) {
        item._clientEditUid = uid;
    }
    if (item._fileManagerData && typeof item._fileManagerData === 'object'
        && !item._fileManagerData._clientEditUid && !Object.isFrozen(item._fileManagerData)) {
        item._fileManagerData._clientEditUid = uid;
    }
    return uid;
}

function toUpdatedComposerEntry(prevItem, updatedFileData) {
    const fm = updatedFileData && typeof updatedFileData === 'object' ? updatedFileData : {};
    const uid = getOrAssignAttachmentEditUid(prevItem) || fm._clientEditUid || `att_uid_${Date.now().toString(36)}_${++composerAttachmentUidSeq}`;
    const isLive = fm.isLiveReference === true;
    const nextName = fm.name || prevItem?.originalName || prevItem?.file?.name || '未命名文件';
    const nextType = fm.type || prevItem?.file?.type || 'application/octet-stream';
    const nextSize = typeof fm.size === 'number' ? fm.size : (prevItem?.file?.size || 0);
    const entry = {
        ...prevItem,
        file: { name: nextName, type: nextType, size: nextSize },
        localPath: fm.internalPath || prevItem?.localPath,
        originalName: nextName,
        hash: isLive ? null : (fm.hash ?? prevItem?.hash ?? null),
        isLiveReference: isLive,
        _clientEditUid: uid,
        _fileManagerData: {
            ...fm,
            _clientEditUid: uid,
        },
    };
    itemUidMap.set(entry, uid);
    return entry;
}

export function createMainChatAttachmentOwner({
    renderPreview = null,
    getScope = () => null,        // 当前话题 { itemId, itemType, topicId }
    addToInactiveDraft = null,    // (scope, attachments) => 是否已放进不在前台的话题草稿
} = {}) {
    let files = Object.freeze([]);
    const processing = new Set(); // 正在存盘或解析的附件，每次拖入、粘贴一项
    let disposed = false;

    const assertActive = () => {
        if (disposed) throw new Error('MainChatAttachmentOwner is disposed.');
    };
    const isShownIn = (batch, scope = getScope()) => batch.scope?.itemId === scope?.itemId
        && batch.scope?.itemType === scope?.itemType && batch.scope?.topicId === scope?.topicId;

    /**
     * 附件开始处理时先显示占位块，返回的函数在处理完时调用：占位换成真正的附件。
     * 期间切走话题的，附件放回发起时那个话题的草稿。
     */
    function begin(pendingFiles) {
        assertActive();
        const batch = { scope: getScope(), files: [...pendingFiles].map(file => ({ name: file?.name || '附件', type: file?.type || '' })) };
        batch.done = new Promise(resolve => { batch.resolve = resolve; });
        processing.add(batch);
        syncPreview();
        return (attachments = [], { failed = false } = {}) => {
            if (!processing.delete(batch)) return;
            if (!disposed) {
                const parked = !isShownIn(batch) && addToInactiveDraft?.(batch.scope, attachments);
                if (!parked) attachments.forEach(ref.append);
                syncPreview();
            }
            batch.resolve(!failed);
        };
    }

    const ref = Object.freeze({
        begin,
        // 该话题里还在处理的附件；每项完成时给出是否成功
        processingIn: scope => [...processing].filter(batch => isShownIn(batch, scope)).map(batch => batch.done),
        get: () => files,
        set(value) {
            assertActive();
            const list = Array.isArray(value) ? [...value] : [];
            list.forEach(item => getOrAssignAttachmentEditUid(item));
            files = Object.freeze(list);
            return files;
        },
        append(value) {
            assertActive();
            getOrAssignAttachmentEditUid(value);
            files = Object.freeze([...files, value]);
            return files;
        },
    });

    const syncPreview = (previewOptions = null) => {
        if (disposed) return false;
        const pending = [...processing].filter(batch => isShownIn(batch)).flatMap(batch => batch.files);
        renderPreview?.(files, removeAt, previewOptions, pending);
        return true;
    };

    function reorder(fromIndex, toIndex, { orderedUids = null, skipDomRebuild = false } = {}) {
        assertActive();
        if (files.length < 2) return false;
        const next = reconcileAttachmentsOrder(files, orderedUids, { fromIndex, toIndex });
        const changed = next.length === files.length && next.some((item, idx) => item !== files[idx]);
        if (!changed) return false;
        files = Object.freeze(next);
        syncPreview(skipDomRebuild ? { skipDomRebuild: true } : null);
        return true;
    }

    function removeAt(index) {
        assertActive();
        if (!Number.isInteger(index) || index < 0 || index >= files.length) return false;
        files = Object.freeze(files.filter((_, fileIndex) => fileIndex !== index));
        syncPreview();
        return true;
    }

    function removeByUidOrIndex(index = -1, clientEditUid = null) {
        assertActive();
        let targetIdx = -1;
        if (clientEditUid) {
            targetIdx = files.findIndex(item => getOrAssignAttachmentEditUid(item) === clientEditUid);
        }
        if (targetIdx < 0 && Number.isInteger(index) && index >= 0 && index < files.length) {
            targetIdx = index;
        }
        if (targetIdx < 0) return false;
        return removeAt(targetIdx);
    }

    function insertAt(index, incoming) {
        assertActive();
        const items = (Array.isArray(incoming) ? incoming : [incoming]).filter(item => item && typeof item === 'object');
        if (items.length === 0) return false;
        items.forEach(item => getOrAssignAttachmentEditUid(item));
        const clamped = Number.isInteger(index)
            ? Math.max(0, Math.min(files.length, index))
            : files.length;
        const next = [...files];
        next.splice(clamped, 0, ...items);
        files = Object.freeze(next);
        syncPreview();
        return true;
    }

    function getAt(index = -1, clientEditUid = null) {
        if (disposed) return null;
        if (clientEditUid) {
            const matched = files.find(item => getOrAssignAttachmentEditUid(item) === clientEditUid);
            if (matched) return matched;
        }
        return (Number.isInteger(index) && index >= 0 && index < files.length) ? files[index] : null;
    }

    function replaceAt(index, updatedFileData) {
        assertActive();
        if (!Number.isInteger(index) || index < 0 || index >= files.length || !updatedFileData) return false;
        const next = files.map((item, idx) => (idx === index ? toUpdatedComposerEntry(item, updatedFileData) : item));
        files = Object.freeze(next);
        syncPreview();
        return true;
    }

    function replaceByTarget({ clientEditUid = null, attachmentIndex = -1, src = '' } = {}, updatedFileData) {
        if (disposed || !updatedFileData) return false;
        let idx = -1;
        if (clientEditUid) {
            idx = files.findIndex(item => getOrAssignAttachmentEditUid(item) === clientEditUid);
        }
        if (idx < 0 && src) {
            idx = files.findIndex(item => item?.localPath === src || item?._fileManagerData?.internalPath === src);
        }
        if (idx < 0 && Number.isInteger(attachmentIndex) && attachmentIndex >= 0 && attachmentIndex < files.length) {
            idx = attachmentIndex;
        }
        if (idx < 0) return false;
        return replaceAt(idx, updatedFileData);
    }

    function replaceByHash(oldHash, updatedFileData) {
        if (disposed || !oldHash || !updatedFileData) return 0;
        const normalizedOldHash = String(oldHash).toLowerCase();
        let count = 0;
        const next = files.map(item => {
            const isLive = item?.isLiveReference === true || item?._fileManagerData?.isLiveReference === true;
            if (isLive) return item;
            const itemHash = String(item?.hash || item?._fileManagerData?.hash || '').toLowerCase();
            if (itemHash !== normalizedOldHash) return item;
            count += 1;
            return toUpdatedComposerEntry(item, updatedFileData);
        });
        if (count > 0) {
            files = Object.freeze(next);
            syncPreview();
        }
        return count;
    }

    return Object.freeze({
        ref,
        get: ref.get,
        getEditUid: getOrAssignAttachmentEditUid,
        clear() {
            assertActive();
            files = Object.freeze([]);
            return files;
        },
        removeAt,
        removeByUidOrIndex,
        insertAt,
        getAt,
        reorder,
        replaceAt,
        replaceByTarget,
        replaceByHash,
        syncPreview,
        dispose() {
            if (disposed) return;
            disposed = true;
            files = Object.freeze([]);
        },
    });
}
