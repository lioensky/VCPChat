/**
 * modules/renderer/attachmentIngestPipeline.js
 * Unified external attachment ingestion pipeline across Main Chat, Group Chat,
 * Side-Chat, and Sent User Message blocks (Display & Edit modes).
 *
 * Responsibilities:
 *   1. File Picker (`default` snapshot / workspace auto-live vs `source` explicit live-ref + Oversize modal)
 *   2. External OS File Drop (`webUtils.getPathForFile` path-first streaming + Oversize modal + memory FileReader fallback)
 *   3. Three-context Clipboard Paste matrix:
 *      - `'composer'`: files/images -> attachment; plain text > 2000 chars -> `.txt` attachment; <= 2000 -> passthrough
 *      - `'message-edit'`: files/images -> attachment; ALL plain text (even > 2000 chars) -> passthrough to textarea!
 *      - `'explicit-attachment'`: files/images -> attachment; ANY non-empty plain text -> `.txt` attachment!
 */

export const LONG_TEXT_PASTE_THRESHOLD = 2000;

export function carriesExternalFiles(dataTransfer) {
    if (!dataTransfer?.types) return false;
    return [...dataTransfer.types].includes('Files');
}

export function getRealPathForFile(chatAPI, file) {
    if (!file) return '';
    try {
        const resolved = typeof chatAPI?.getPathForFile === 'function'
            ? chatAPI.getPathForFile(file)
            : '';
        if (typeof resolved === 'string' && resolved.trim()) return resolved.trim();
    } catch {
        // Fallback below
    }
    return (typeof file.path === 'string' && file.path.trim()) ? file.path.trim() : '';
}

function readFileAsUint8Array(file, FileReaderCtor = globalThis.FileReader) {
    if (typeof file?.arrayBuffer === 'function') {
        return file.arrayBuffer().then(buf => new Uint8Array(buf));
    }
    return new Promise((resolve, reject) => {
        if (typeof FileReaderCtor !== 'function') {
            reject(new Error('当前环境不支持读取文件字节流'));
            return;
        }
        const reader = new FileReaderCtor();
        reader.onload = (e) => {
            const buf = e?.target?.result;
            if (!(buf instanceof ArrayBuffer)) {
                reject(new Error(`无法读取文件 "${file?.name || '未知文件'}" 的内容`));
                return;
            }
            resolve(new Uint8Array(buf));
        };
        reader.onerror = () => reject(new Error(`读取文件 "${file?.name || '未知文件'}" 失败`));
        reader.readAsArrayBuffer(file);
    });
}

/**
 * Unified File Picker ingestion (left-click `'default'`, right-click `'source'`).
 */
export async function ingestPickedFiles({
    linkMode = 'default',
    chatAPI,
    agentId,
    topicId,
    itemType = 'agent',
    doc = null,
    sourceLinkHelper = globalThis.VCPSourceLinkHelper,
    onItemError = null,
} = {}) {
    if (!chatAPI || !agentId || !topicId) {
        return { cancelled: false, attachments: [], error: '缺少会话或话题标识' };
    }
    if (sourceLinkHelper?.pickFilesWithSourceSupport) {
        const result = await sourceLinkHelper.pickFilesWithSourceSupport({
            chatAPI,
            agentId,
            topicId,
            itemType: itemType === 'group' ? 'group' : 'agent',
            linkMode: linkMode === 'source' ? 'source' : 'default',
            doc: doc || globalThis.document || null,
            onItemError,
        });
        if (!result) return { cancelled: true, attachments: [] };
        const valid = (Array.isArray(result.attachments) ? result.attachments : []).filter((att) => {
            if (!att || att.error) {
                if (att?.error) onItemError?.(att);
                return false;
            }
            return true;
        });
        return {
            cancelled: Boolean(result.cancelled),
            attachments: valid,
            error: result.error || null,
        };
    }

    if (typeof chatAPI.selectFilesToSend !== 'function') {
        return { cancelled: false, attachments: [], error: '当前环境不支持选择文件' };
    }
    const rawResult = linkMode === 'source'
        ? await chatAPI.selectFilesToSend(agentId, topicId, { linkMode: 'source' })
        : await chatAPI.selectFilesToSend(agentId, topicId);
    if (!rawResult || rawResult.canceled || rawResult.cancelled) {
        return { cancelled: true, attachments: [] };
    }
    if (rawResult.error) {
        return { cancelled: false, attachments: [], error: rawResult.error };
    }
    const valid = (Array.isArray(rawResult.attachments) ? rawResult.attachments : []).filter((att) => {
        if (!att || att.error) {
            if (att?.error) onItemError?.(att);
            return false;
        }
        return true;
    });
    return { cancelled: false, attachments: valid, error: null };
}

/**
 * Unified OS File Drop ingestion with Electron 44 `getPathForFile`, Workspace Live-Reference,
 * Alt-key source-link mode, and >1MB Oversize modal support.
 */
export async function ingestDroppedFiles({
    files,
    altKey = false,
    chatAPI,
    agentId,
    topicId,
    itemType = 'agent',
    doc = null,
    sourceLinkHelper = globalThis.VCPSourceLinkHelper,
    onPendingStart = null,
    onItemError = null,
} = {}) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (fileList.length === 0) return { attachments: [], errors: [], cancelled: false };
    if (typeof chatAPI?.handleFileDrop !== 'function' || !agentId || !topicId) {
        const err = { error: '当前环境不支持文件拖入处理' };
        onItemError?.(err);
        return { attachments: [], errors: [err], cancelled: false };
    }

    const pendingDescriptors = fileList.map(f => ({
        name: f.name || '附件',
        type: f.type || 'application/octet-stream',
    }));
    const finishPending = typeof onPendingStart === 'function'
        ? onPendingStart(pendingDescriptors)
        : null;

    let succeeded = false;
    try {
        const payload = [];
        const preReadErrors = [];

        for (const file of fileList) {
            const realPath = getRealPathForFile(chatAPI, file);
            if (realPath) {
                payload.push({
                    name: file.name || '未命名文件',
                    type: file.type || 'application/octet-stream',
                    size: typeof file.size === 'number' ? file.size : 0,
                    path: realPath,
                    checkOversize: true,
                    ...(altKey ? { linkMode: 'source' } : {}),
                });
                continue;
            }
            try {
                const bytes = await readFileAsUint8Array(file);
                if (bytes.length === 0 && file.size > 0) {
                    const errItem = { name: file.name, error: '无法读取文件内容' };
                    preReadErrors.push(errItem);
                    onItemError?.(errItem);
                    continue;
                }
                payload.push({
                    name: file.name || 'image.png',
                    type: file.type || 'application/octet-stream',
                    size: typeof file.size === 'number' ? file.size : bytes.length,
                    data: bytes,
                });
            } catch (readErr) {
                const errItem = { name: file?.name || '未知文件', error: readErr?.message || String(readErr) };
                preReadErrors.push(errItem);
                onItemError?.(errItem);
            }
        }

        if (payload.length === 0) {
            finishPending?.([], { failed: true });
            return { attachments: [], errors: preReadErrors, cancelled: false };
        }

        const results = await chatAPI.handleFileDrop(agentId, topicId, payload);
        if (!Array.isArray(results)) {
            const errItem = { error: results?.error || '处理拖放文件失败' };
            onItemError?.(errItem);
            finishPending?.([], { failed: true });
            return { attachments: [], errors: [...preReadErrors, errItem], cancelled: false };
        }

        const readyAttachments = [];
        const oversizeCandidates = [];
        const errors = [...preReadErrors];

        for (const item of results) {
            if (item?.oversizeCandidate) {
                oversizeCandidates.push(item.oversizeCandidate);
            } else if (item?.success && item.attachment) {
                readyAttachments.push(item.attachment);
            } else if (item) {
                const errItem = { name: item.name || '未知文件', error: item.error || '未知错误' };
                errors.push(errItem);
                onItemError?.(errItem);
            }
        }

        let cancelled = false;
        if (oversizeCandidates.length > 0 && sourceLinkHelper?.resolveOversizeBatch) {
            const oversizeOutcome = await sourceLinkHelper.resolveOversizeBatch({
                chatAPI,
                agentId,
                topicId,
                itemType: itemType === 'group' ? 'group' : 'agent',
                candidates: oversizeCandidates,
                defaultLinkMode: altKey ? 'source' : 'default',
                doc: doc || globalThis.document || null,
            });
            cancelled = Boolean(oversizeOutcome?.cancelled);
            if (Array.isArray(oversizeOutcome?.attachments)) {
                readyAttachments.push(...oversizeOutcome.attachments);
            }
            if (Array.isArray(oversizeOutcome?.errors)) {
                for (const errItem of oversizeOutcome.errors) {
                    errors.push(errItem);
                    onItemError?.(errItem);
                }
            }
        }

        succeeded = readyAttachments.length > 0;
        finishPending?.(readyAttachments, { failed: !succeeded && errors.length > 0 });
        return { attachments: readyAttachments, errors, cancelled };
    } catch (error) {
        const errItem = { error: error?.message || String(error) };
        onItemError?.(errItem);
        finishPending?.([], { failed: true });
        return { attachments: [], errors: [errItem], cancelled: false };
    }
}

/**
 * Three-context PasteEvent handler:
 * - `contextMode === 'composer'`: files/images -> attachment; text > 2000 -> `.txt` attachment; <= 2000 -> passthrough
 * - `contextMode === 'message-edit'`: files/images -> attachment; ALL plain text -> passthrough (never hijack edited prose!)
 * - `contextMode === 'explicit-attachment'`: files/images -> attachment; ANY non-empty text -> `.txt` attachment
 */
export async function ingestPastedClipboard({
    clipboardData,
    contextMode = 'composer',
    chatAPI,
    agentId,
    topicId,
    longTextThreshold = LONG_TEXT_PASTE_THRESHOLD,
    onPendingStart = null,
    onItemError = null,
} = {}) {
    if (!clipboardData || !chatAPI || !agentId || !topicId) {
        return { intercepted: false, attachments: [], errors: [] };
    }

    const items = Array.from(clipboardData.items || []);
    const fileItems = items.filter(item => item && item.kind === 'file');

    if (fileItems.length > 0) {
        const concreteFiles = fileItems.map(item => item.getAsFile?.()).filter(Boolean);
        if (concreteFiles.length > 0) {
            const finishPending = typeof onPendingStart === 'function'
                ? onPendingStart(concreteFiles.map(f => ({ name: f.name || '粘贴文件', type: f.type || '' })))
                : null;
            try {
                const payload = [];
                const errors = [];
                for (const file of concreteFiles) {
                    const realPath = getRealPathForFile(chatAPI, file);
                    if (realPath) {
                        payload.push({
                            name: file.name || '粘贴文件',
                            type: file.type || 'application/octet-stream',
                            size: typeof file.size === 'number' ? file.size : 0,
                            path: realPath,
                        });
                        continue;
                    }
                    const bytes = await readFileAsUint8Array(file);
                    if (bytes.length === 0 && file.size > 0) {
                        const errItem = { name: file.name, error: '无法读取粘贴文件内容' };
                        errors.push(errItem);
                        onItemError?.(errItem);
                        continue;
                    }
                    payload.push({
                        name: file.name || 'image.png',
                        type: file.type || 'application/octet-stream',
                        size: typeof file.size === 'number' ? file.size : bytes.length,
                        data: bytes,
                    });
                }
                const results = payload.length > 0
                    ? await chatAPI.handleFileDrop(agentId, topicId, payload)
                    : [];
                const attachments = [];
                for (const res of (Array.isArray(results) ? results : [])) {
                    if (res?.success && res.attachment) attachments.push(res.attachment);
                    else if (res) {
                        const errItem = { name: res.name || '粘贴文件', error: res.error || '粘贴处理失败' };
                        errors.push(errItem);
                        onItemError?.(errItem);
                    }
                }
                finishPending?.(attachments, { failed: attachments.length === 0 });
                return { intercepted: true, attachments, errors };
            } catch (err) {
                const errItem = { error: err?.message || String(err) };
                onItemError?.(errItem);
                finishPending?.([], { failed: true });
                return { intercepted: true, attachments: [], errors: [errItem] };
            }
        }

        // Screenshot tools where `kind === 'file'` has null `getAsFile()` -> fallback to main-process clipboard image
        if (typeof chatAPI.readImageFromClipboard === 'function' && typeof chatAPI.handleFilePaste === 'function') {
            const finishPending = typeof onPendingStart === 'function'
                ? onPendingStart([{ name: '剪贴板图片', type: 'image/png' }])
                : null;
            try {
                const image = await chatAPI.readImageFromClipboard();
                if (image?.data) {
                    const res = await chatAPI.handleFilePaste(agentId, topicId, {
                        type: 'base64',
                        data: image.data,
                        extension: image.extension || 'png',
                    });
                    if (res?.success && res.attachment) {
                        finishPending?.([res.attachment], { failed: false });
                        return { intercepted: true, attachments: [res.attachment], errors: [] };
                    }
                    const errItem = { name: '剪贴板图片', error: res?.error || '截图处理失败' };
                    onItemError?.(errItem);
                    finishPending?.([], { failed: true });
                    return { intercepted: true, attachments: [], errors: [errItem] };
                }
                finishPending?.([], { failed: true });
            } catch (err) {
                const errItem = { name: '剪贴板图片', error: err?.message || String(err) };
                onItemError?.(errItem);
                finishPending?.([], { failed: true });
                return { intercepted: true, attachments: [], errors: [errItem] };
            }
        }
    }

    // Plain-text evaluation by contextMode:
    if (contextMode === 'message-edit') {
        // Never hijack plain text when editing an existing message's prose!
        return { intercepted: false, attachments: [], errors: [] };
    }

    const pastedText = typeof clipboardData.getData === 'function'
        ? (clipboardData.getData('text/plain') || '')
        : '';

    const shouldConvertText = contextMode === 'explicit-attachment'
        ? pastedText.trim().length > 0
        : pastedText.length > longTextThreshold;

    if (!shouldConvertText) {
        return { intercepted: false, attachments: [], errors: [] };
    }

    if (typeof chatAPI.handleTextPasteAsFile !== 'function') {
        const errItem = { error: '当前环境不支持文本转附件接口' };
        onItemError?.(errItem);
        return { intercepted: true, attachments: [], errors: [errItem] };
    }

    const finishPending = typeof onPendingStart === 'function'
        ? onPendingStart([{ name: '粘贴文本.txt', type: 'text/plain' }])
        : null;
    try {
        const res = await chatAPI.handleTextPasteAsFile(agentId, topicId, pastedText);
        if (res?.success && res.attachment) {
            finishPending?.([res.attachment], { failed: false });
            return { intercepted: true, attachments: [res.attachment], errors: [] };
        }
        const errItem = { name: '粘贴文本.txt', error: res?.error || '文本转存失败' };
        onItemError?.(errItem);
        finishPending?.([], { failed: true });
        return { intercepted: true, attachments: [], errors: [errItem] };
    } catch (err) {
        const errItem = { name: '粘贴文本.txt', error: err?.message || String(err) };
        onItemError?.(errItem);
        finishPending?.([], { failed: true });
        return { intercepted: true, attachments: [], errors: [errItem] };
    }
}

/**
 * Direct system-clipboard reader for explicit context-menu "从剪贴板粘贴为附件"
 * (where no DOM PasteEvent / `clipboardData` exists).
 * Priority: 1. Native clipboard bitmap image -> 2. Native clipboard plain text (any non-empty length -> `.txt`).
 */
export async function ingestSystemClipboardAsAttachment({
    chatAPI,
    navClipboard = null,
    agentId,
    topicId,
    onPendingStart = null,
    onItemError = null,
} = {}) {
    if (!chatAPI || !agentId || !topicId) {
        return { empty: true, attachments: [], error: '缺少会话或话题标识' };
    }

    // 1. Check clipboard bitmap image via zero-permission main-process IPC
    if (typeof chatAPI.readImageFromClipboard === 'function' && typeof chatAPI.handleFilePaste === 'function') {
        try {
            const image = await chatAPI.readImageFromClipboard();
            if (image?.data) {
                const finishPending = typeof onPendingStart === 'function'
                    ? onPendingStart([{ name: '剪贴板图片', type: `image/${image.extension || 'png'}` }])
                    : null;
                try {
                    const res = await chatAPI.handleFilePaste(agentId, topicId, {
                        type: 'base64',
                        data: image.data,
                        extension: image.extension || 'png',
                    });
                    if (res?.success && res.attachment) {
                        finishPending?.([res.attachment], { failed: false });
                        return { empty: false, attachments: [res.attachment], error: null };
                    }
                    const errMsg = res?.error || '截图处理失败';
                    onItemError?.({ name: '剪贴板图片', error: errMsg });
                    finishPending?.([], { failed: true });
                    return { empty: false, attachments: [], error: errMsg };
                } catch (err) {
                    const errMsg = err?.message || String(err);
                    onItemError?.({ name: '剪贴板图片', error: errMsg });
                    finishPending?.([], { failed: true });
                    return { empty: false, attachments: [], error: errMsg };
                }
            }
        } catch {
            // Fall through to text probe
        }
    }

    // 2. Check clipboard text via main-process IPC (fallback to navigator.clipboard)
    let text = '';
    if (typeof chatAPI.readTextFromClipboard === 'function') {
        try {
            text = await chatAPI.readTextFromClipboard();
        } catch {
            text = '';
        }
    }
    if (!text && typeof navClipboard?.readText === 'function') {
        try {
            text = await navClipboard.readText();
        } catch {
            text = '';
        }
    }

    if (typeof text !== 'string' || text.trim().length === 0) {
        return { empty: true, attachments: [], error: null };
    }

    if (typeof chatAPI.handleTextPasteAsFile !== 'function') {
        const errMsg = '当前环境不支持文本转附件接口';
        onItemError?.({ error: errMsg });
        return { empty: false, attachments: [], error: errMsg };
    }

    const finishPending = typeof onPendingStart === 'function'
        ? onPendingStart([{ name: '剪贴板文本.txt', type: 'text/plain' }])
        : null;
    try {
        const res = await chatAPI.handleTextPasteAsFile(agentId, topicId, text);
        if (res?.success && res.attachment) {
            finishPending?.([res.attachment], { failed: false });
            return { empty: false, attachments: [res.attachment], error: null };
        }
        const errMsg = res?.error || '文本转存失败';
        onItemError?.({ name: '剪贴板文本.txt', error: errMsg });
        finishPending?.([], { failed: true });
        return { empty: false, attachments: [], error: errMsg };
    } catch (err) {
        const errMsg = err?.message || String(err);
        onItemError?.({ name: '剪贴板文本.txt', error: errMsg });
        finishPending?.([], { failed: true });
        return { empty: false, attachments: [], error: errMsg };
    }
}
