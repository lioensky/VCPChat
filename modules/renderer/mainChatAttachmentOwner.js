/** Owns the main window's pending attachment state and preview projection. */
let composerAttachmentUidSeq = 0;
const itemUidMap = new WeakMap();

export function getOrAssignAttachmentEditUid(item) {
    if (!item || typeof item !== 'object') return null;
    if (item._clientEditUid) return item._clientEditUid;
    if (item._fileManagerData?._clientEditUid) return item._fileManagerData._clientEditUid;
    let uid = itemUidMap.get(item);
    if (!uid) {
        uid = `att_uid_${Date.now().toString(36)}_${++composerAttachmentUidSeq}`;
        itemUidMap.set(item, uid);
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

export function createMainChatAttachmentOwner({ renderPreview = null } = {}) {
    let files = Object.freeze([]);
    let disposed = false;

    const assertActive = () => {
        if (disposed) throw new Error('MainChatAttachmentOwner is disposed.');
    };
    const ref = Object.freeze({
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

    const syncPreview = () => {
        if (disposed) return false;
        renderPreview?.(files, removeAt);
        return true;
    };

    function removeAt(index) {
        assertActive();
        if (!Number.isInteger(index) || index < 0 || index >= files.length) return false;
        files = Object.freeze(files.filter((_, fileIndex) => fileIndex !== index));
        syncPreview();
        return true;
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
