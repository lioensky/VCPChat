/**
 * modules/renderer/attachmentModelAdapter.js
 * Canonical bidirectional attachment descriptor adapter & identity keeper.
 *
 * Bridges the two in-memory attachment shapes across Main Chat, Group Chat,
 * and Workspace Side-Chat without touching disk bytes:
 *   1. Composer Entry shape (`mainChatAttachmentOwner`, `side-chat/attachments`, `mainChatDraftOwner`)
 *   2. Persisted Message Attachment shape (`message.attachments` in `history.json`)
 *
 * Preserves both CAS content-addressed snapshots (`hash`, `internalPath`, `extractedText`,
 * `imageFrames`, `pdfMeta`) and all 3 Live-Reference origins (`workspace`, `note`, `external`)
 * including `workspaceRef`, `binarySkipped`, and `oversizePathOnly`.
 */

import {
    getAttachmentIdentityKey,
    ensureAttachmentClientEditUid,
} from './attachmentSortable.js';

let adapterUidCounter = 0;

export function mintFreshAttachmentUid(prefix = 'att_uid') {
    return `${prefix}_${Date.now().toString(36)}_${++adapterUidCounter}_${Math.random().toString(36).slice(2, 6)}`;
}

function cleanObjectClone(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj)) return obj.map(item => cleanObjectClone(item));
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && typeof v !== 'function' && typeof v !== 'symbol') {
            out[k] = (v && typeof v === 'object') ? cleanObjectClone(v) : v;
        }
    }
    return out;
}

/**
 * Extracts normalized live-reference identity & visual badge metadata from any
 * attachment shape (raw FileManager output, Composer Entry, or Message Attachment).
 */
export function resolveLiveReferenceMeta(att) {
    if (!att || typeof att !== 'object') {
        return {
            isLiveReference: false,
            liveSource: null,
            sourcePath: '',
            workspaceRef: null,
            binarySkipped: false,
            oversizePathOnly: false,
            isPathOnly: false,
            badgeKind: null,
            badgeTitle: '',
        };
    }
    const fm = (att._fileManagerData && typeof att._fileManagerData === 'object')
        ? att._fileManagerData
        : {};
    const isLive = att.isLiveReference === true || fm.isLiveReference === true;
    if (!isLive) {
        return {
            isLiveReference: false,
            liveSource: null,
            sourcePath: '',
            workspaceRef: null,
            binarySkipped: false,
            oversizePathOnly: false,
            isPathOnly: false,
            badgeKind: null,
            badgeTitle: '',
        };
    }

    const rawWsRef = att.workspaceRef || fm.workspaceRef || null;
    const workspaceRef = (rawWsRef && typeof rawWsRef === 'object')
        ? {
            workspaceId: rawWsRef.workspaceId || null,
            alias: rawWsRef.alias || null,
            relPath: rawWsRef.relPath || null,
        }
        : null;

    const rawLiveSource = att.liveSource || fm.liveSource || '';
    const liveSource = (rawLiveSource === 'workspace' || workspaceRef)
        ? 'workspace'
        : (rawLiveSource === 'external' ? 'external' : 'note');

    const sourcePath = String(att.sourcePath || fm.sourcePath || '').trim();
    const binarySkipped = att.binarySkipped === true || fm.binarySkipped === true;
    const oversizePathOnly = att.oversizePathOnly === true || fm.oversizePathOnly === true;
    const isPathOnly = binarySkipped || oversizePathOnly;

    let badgeTitle = '';
    if (liveSource === 'workspace') {
        const loc = workspaceRef?.alias && workspaceRef?.relPath
            ? ` (${workspaceRef.alias}: ${workspaceRef.relPath})`
            : (sourcePath ? ` (${sourcePath})` : '');
        badgeTitle = isPathOnly
            ? `工作区源文件仅路径引用${loc}`
            : `工作区实时引用${loc} · 发送时自动读取最新磁盘内容`;
    } else if (liveSource === 'external') {
        const loc = sourcePath ? ` (${sourcePath})` : '';
        badgeTitle = isPathOnly
            ? `外部源文件仅路径引用${loc}`
            : `外部源文件实时引用${loc} · 发送时自动读取最新磁盘内容`;
    } else {
        const loc = sourcePath ? ` (${sourcePath})` : '';
        badgeTitle = `笔记区实时文件${loc} · 发送时自动读取最新笔记内容`;
    }

    return {
        isLiveReference: true,
        liveSource,
        sourcePath,
        workspaceRef,
        binarySkipped,
        oversizePathOnly,
        isPathOnly,
        badgeKind: liveSource, // 'workspace' | 'note' | 'external'
        badgeTitle,
    };
}

/**
 * Normalizes any attachment source (raw FileManager object, Composer Entry, or
 * existing Message Attachment) into an authoritative `message.attachments` item.
 */
export function toMessageAttachment(input, {
    preserveUid = true,
    preserveHidden = false,
    forceNewUid = false,
    existingAttachment = null,
    uidPrefix = 'att_uid',
} = {}) {
    if (!input || typeof input !== 'object') return null;
    const prev = (existingAttachment && typeof existingAttachment === 'object') ? existingAttachment : {};
    const fmRaw = (input._fileManagerData && typeof input._fileManagerData === 'object')
        ? input._fileManagerData
        : input;
    const fileMeta = (input.file && typeof input.file === 'object') ? input.file : {};
    const liveMeta = resolveLiveReferenceMeta(input);

    let uid = null;
    if (forceNewUid) {
        uid = mintFreshAttachmentUid(uidPrefix);
    } else if (preserveUid) {
        uid = getAttachmentIdentityKey(prev)
            || getAttachmentIdentityKey(input)
            || ensureAttachmentClientEditUid(input, uidPrefix);
    } else {
        uid = mintFreshAttachmentUid(uidPrefix);
    }

    const name = String(
        input.originalName
        || input.name
        || fileMeta.name
        || fmRaw.name
        || fmRaw.originalName
        || prev.name
        || '未命名文件'
    );
    const type = String(
        fmRaw.type
        || input.type
        || fileMeta.type
        || prev.type
        || 'application/octet-stream'
    );
    const rawSize = typeof fmRaw.size === 'number'
        ? fmRaw.size
        : (typeof input.size === 'number'
            ? input.size
            : (typeof fileMeta.size === 'number' ? fileMeta.size : prev.size));
    const size = Number.isFinite(Number(rawSize)) ? Number(rawSize) : 0;

    const internalPath = String(
        fmRaw.internalPath
        || input.internalPath
        || input.localPath
        || input.src
        || prev.internalPath
        || prev.src
        || ''
    );
    const src = String(input.src || input.localPath || internalPath || prev.src || '');
    const id = fmRaw.id || input.id || prev.id || undefined;
    const internalFileName = fmRaw.internalFileName || input.internalFileName || prev.internalFileName || undefined;
    const hash = liveMeta.isLiveReference
        ? null
        : (fmRaw.hash ?? input.hash ?? prev.hash ?? null);

    const extractedText = fmRaw.extractedText !== undefined
        ? fmRaw.extractedText
        : (input.extractedText !== undefined ? input.extractedText : (prev.extractedText ?? null));
    const rawFrames = fmRaw.imageFrames !== undefined
        ? fmRaw.imageFrames
        : (input.imageFrames !== undefined ? input.imageFrames : (prev.imageFrames ?? null));
    const imageFrames = Array.isArray(rawFrames) ? [...rawFrames] : null;
    const rawPdfMeta = fmRaw.pdfMeta !== undefined
        ? fmRaw.pdfMeta
        : (input.pdfMeta !== undefined ? input.pdfMeta : (prev.pdfMeta ?? null));
    const pdfMeta = (rawPdfMeta && typeof rawPdfMeta === 'object') ? cleanObjectClone(rawPdfMeta) : null;

    const hiddenInContext = preserveHidden
        && (input.hiddenInContext === true || prev.hiddenInContext === true);

    const normalizedFm = {
        ...(cleanObjectClone(fmRaw) || {}),
        ...(id ? { id } : {}),
        name,
        type,
        size,
        ...(internalFileName ? { internalFileName } : {}),
        internalPath: internalPath || src,
        hash,
        isLiveReference: liveMeta.isLiveReference,
        extractedText,
        imageFrames,
        pdfMeta,
        ...(uid ? { _clientEditUid: uid } : {}),
    };

    if (liveMeta.isLiveReference) {
        normalizedFm.liveSource = liveMeta.liveSource;
        if (liveMeta.sourcePath) normalizedFm.sourcePath = liveMeta.sourcePath;
        if (liveMeta.workspaceRef) normalizedFm.workspaceRef = cleanObjectClone(liveMeta.workspaceRef);
        else delete normalizedFm.workspaceRef;
        if (liveMeta.binarySkipped) normalizedFm.binarySkipped = true;
        else delete normalizedFm.binarySkipped;
        if (liveMeta.oversizePathOnly) normalizedFm.oversizePathOnly = true;
        else delete normalizedFm.oversizePathOnly;
    } else {
        delete normalizedFm.liveSource;
        delete normalizedFm.sourcePath;
        delete normalizedFm.workspaceRef;
        delete normalizedFm.binarySkipped;
        delete normalizedFm.oversizePathOnly;
    }
    delete normalizedFm.hiddenInContext;
    delete normalizedFm.file;
    delete normalizedFm.localPath;

    const messageAtt = {
        ...(id ? { id } : {}),
        name,
        type,
        size,
        src,
        internalPath: internalPath || src,
        ...(internalFileName ? { internalFileName } : {}),
        hash,
        isLiveReference: liveMeta.isLiveReference,
        ...(liveMeta.isLiveReference ? {
            liveSource: liveMeta.liveSource,
            ...(liveMeta.sourcePath ? { sourcePath: liveMeta.sourcePath } : {}),
            ...(liveMeta.workspaceRef ? { workspaceRef: cleanObjectClone(liveMeta.workspaceRef) } : {}),
            ...(liveMeta.binarySkipped ? { binarySkipped: true } : {}),
            ...(liveMeta.oversizePathOnly ? { oversizePathOnly: true } : {}),
        } : {}),
        extractedText,
        imageFrames,
        pdfMeta,
        ...(hiddenInContext ? { hiddenInContext: true } : {}),
        ...(uid ? { _clientEditUid: uid } : {}),
        _fileManagerData: normalizedFm,
    };

    return messageAtt;
}

/**
 * Normalizes any attachment source (Message Attachment, raw FileManager object,
 * or Composer Entry) into a Composer Entry for `mainChatAttachmentOwner` / `side-chat/attachments`.
 * Always strips `hiddenInContext` because staged attachments in the composer are active by default.
 */
export function toComposerAttachment(input, {
    preserveUid = true,
    forceNewUid = false,
    existingEntry = null,
    uidPrefix = 'att_uid',
} = {}) {
    const asMsg = toMessageAttachment(input, {
        preserveUid,
        preserveHidden: false,
        forceNewUid,
        existingAttachment: existingEntry,
        uidPrefix,
    });
    if (!asMsg) return null;

    const uid = asMsg._clientEditUid || mintFreshAttachmentUid(uidPrefix);
    const entry = {
        file: {
            name: asMsg.name,
            type: asMsg.type,
            size: asMsg.size,
        },
        localPath: asMsg.internalPath || asMsg.src,
        originalName: asMsg.name,
        isLiveReference: asMsg.isLiveReference === true,
        ...(asMsg.hash ? { hash: asMsg.hash } : {}),
        ...(asMsg.pdfMeta ? { pdfMeta: cleanObjectClone(asMsg.pdfMeta) } : {}),
        ...(asMsg.imageFrames ? { imageFrames: [...asMsg.imageFrames] } : {}),
        ...(asMsg.isLiveReference ? {
            liveSource: asMsg.liveSource,
            ...(asMsg.sourcePath ? { sourcePath: asMsg.sourcePath } : {}),
            ...(asMsg.workspaceRef ? { workspaceRef: cleanObjectClone(asMsg.workspaceRef) } : {}),
            ...(asMsg.binarySkipped ? { binarySkipped: true } : {}),
            ...(asMsg.oversizePathOnly ? { oversizePathOnly: true } : {}),
        } : {}),
        _clientEditUid: uid,
        _fileManagerData: {
            ...asMsg._fileManagerData,
            _clientEditUid: uid,
        },
    };
    return entry;
}

/**
 * Clones an attachment descriptor for Ctrl/Alt Copy-Drag with a guaranteed fresh
 * `_clientEditUid`, while sharing the immutable CAS hash or Live-Reference path.
 */
export function cloneAttachmentForCopy(input, {
    targetShape = 'message',
    preserveHidden = false,
    uidPrefix = 'att_copy',
} = {}) {
    if (targetShape === 'composer') {
        return toComposerAttachment(input, {
            preserveUid: false,
            forceNewUid: true,
            uidPrefix,
        });
    }
    return toMessageAttachment(input, {
        preserveUid: false,
        preserveHidden,
        forceNewUid: true,
        uidPrefix,
    });
}

function signatureOfAttachment(att) {
    if (!att || typeof att !== 'object') return '';
    const fm = att._fileManagerData && typeof att._fileManagerData === 'object' ? att._fileManagerData : {};
    const uid = getAttachmentIdentityKey(att) || '';
    const isLive = att.isLiveReference === true || fm.isLiveReference === true;
    const key = isLive
        ? `live:${att.liveSource || fm.liveSource || ''}:${att.sourcePath || fm.sourcePath || att.src || ''}`
        : `cas:${att.hash || fm.hash || ''}:${att.src || att.internalPath || fm.internalPath || ''}`;
    const hidden = att.hiddenInContext === true ? '1' : '0';
    const name = att.name || att.originalName || fm.name || '';
    return `${uid}|${key}|${hidden}|${name}`;
}

/**
 * Structural equivalence test for edit-mode save checks (`textChanged || attachmentsChanged`).
 */
export function areAttachmentListsEquivalent(leftList, rightList) {
    const a = Array.isArray(leftList) ? leftList : [];
    const b = Array.isArray(rightList) ? rightList : [];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (signatureOfAttachment(a[i]) !== signatureOfAttachment(b[i])) {
            return false;
        }
    }
    return true;
}
