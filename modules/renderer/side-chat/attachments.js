/* side-chat/attachments.js
 * Attachments and emoticons for the side chat composer. Files are picked, pasted or
 * dropped through the same IPC as the main composer and stored under the side topic.
 * Paste and drop: files in the clipboard or the drop become attachments, plain
 * text keeps the default behaviour.
 */
'use strict';

import '../../shared/oversize-file-modal.js';
import '../../shared/modal-shell.js';
import '../../shared/attachment-edit-modal.js';
import '../../shared/source-link-helper.js';
import '../../shared/code-context-format.js';
import { mountAttachmentSortable, reconcileAttachmentsOrder, getAttachmentIdentityKey } from '../attachmentSortable.js';
import { toComposerAttachment, cloneAttachmentForCopy } from '../attachmentModelAdapter.js';
import { ingestDroppedFiles, ingestPastedClipboard, LONG_TEXT_PASTE_THRESHOLD } from '../attachmentIngestPipeline.js';
import { getSharedAttachmentTransferCoordinator } from '../attachmentTransferCoordinator.js';
import { mountMentionAutocomplete } from '../mentionAutocomplete.js';

let sideComposerUidSeq = 0;

export function createSideChatAttachments({
    chatCapabilities,
    descriptor,
    attachBtn,
    emoticonBtn,
    previewArea,
    textarea,
    dropTarget,
    getWindow,
    onChange
}) {
    let files = [];
    let pendingFiles = [];
    let disposed = false;
    const chatAPI = chatCapabilities?.electronAPI;
    const uiHelper = chatCapabilities?.uiHelper;
    const endpointKey = `side-composer:${descriptor?.child?.itemId || ''}:${descriptor?.child?.topicId || ''}:${++sideComposerUidSeq}`;
    const transferCoordinator = getSharedAttachmentTransferCoordinator();

    function getAt(index = -1, clientEditUid = null) {
        if (disposed) return null;
        if (clientEditUid) {
            const matched = files.find(f => getAttachmentIdentityKey(f) === clientEditUid);
            if (matched) return matched;
        }
        return (Number.isInteger(index) && index >= 0 && index < files.length) ? files[index] : null;
    }

    function removeByUidOrIndex(index = -1, clientEditUid = null) {
        if (disposed) return false;
        let idx = -1;
        if (clientEditUid) {
            idx = files.findIndex(f => getAttachmentIdentityKey(f) === clientEditUid);
        }
        if (idx < 0 && Number.isInteger(index) && index >= 0 && index < files.length) {
            idx = index;
        }
        if (idx < 0) return false;
        return removeAt(idx);
    }

    function insertAt(index, incoming) {
        if (disposed) return false;
        const list = (Array.isArray(incoming) ? incoming : [incoming])
            .map(item => toComposerAttachment(item, { preserveUid: true, uidPrefix: 'side_att' }))
            .filter(Boolean);
        if (list.length === 0) return false;
        const clamped = Number.isInteger(index)
            ? Math.max(0, Math.min(files.length, index))
            : files.length;
        const next = [...files];
        next.splice(clamped, 0, ...list);
        files = next;
        render();
        return true;
    }

    const transferEndpoint = Object.freeze({
        endpointKey,
        surface: 'side',
        kind: 'composer',
        getScope: () => ({
            itemType: 'agent',
            itemId: descriptor?.child?.itemId || null,
            topicId: descriptor?.child?.topicId || null,
        }),
        getAttachment: (index, uid) => getAt(index, uid),
        canRemoveSource: () => !disposed && !attachBtn?.disabled,
        removeSource: async ({ sourceIndex, sourceUid }) => removeByUidOrIndex(sourceIndex, sourceUid),
    });

    function openPendingAttachment(af, index) {
        if (disposed || !af) return;
        const editHelper = globalThis.VCPAttachmentEditHelper;
        const ownerDoc = previewArea?.ownerDocument || getWindow?.()?.document || null;
        const theme = ownerDoc?.body?.classList?.contains('light-theme') ? 'light' : 'dark';
        const scope = {
            itemType: 'agent',
            itemId: descriptor?.child?.itemId || null,
            topicId: descriptor?.child?.topicId || null,
        };
        const fileType = af.file?.type || af._fileManagerData?.type || '';
        if (fileType.startsWith('image/')) {
            if (editHelper?.openImageAttachment) {
                editHelper.openImageAttachment({
                    attachment: af,
                    targetKind: 'side-composer',
                    attachmentIndex: index,
                    scope,
                    theme,
                    electronAPI: chatAPI,
                    uiHelper,
                });
            } else if (chatAPI?.openImageViewer) {
                chatAPI.openImageViewer({ src: af.localPath, title: af.originalName || af.file?.name, theme });
            }
            return;
        }
        const itemHash = String(af.hash || af._fileManagerData?.hash || '').toLowerCase();
        const pendingExtraCount = itemHash
            ? files.filter(f => !(f.isLiveReference || f._fileManagerData?.isLiveReference)
                && String(f.hash || f._fileManagerData?.hash || '').toLowerCase() === itemHash).length
            : 1;
        editHelper?.openFileAttachment?.({
            attachment: af,
            targetKind: 'side-composer',
            attachmentIndex: index,
            scope,
            pendingExtraCount,
            electronAPI: chatAPI,
            uiHelper,
            doc: ownerDoc,
        });
    }

    function reorder(fromIndex, toIndex, { orderedUids = null, skipDomRebuild = false } = {}) {
        if (disposed || files.length < 2) return false;
        const next = reconcileAttachmentsOrder(files, orderedUids, { fromIndex, toIndex });
        const changed = next.length === files.length && next.some((item, idx) => item !== files[idx]);
        if (!changed) return false;
        files = next;
        if (skipDomRebuild) {
            previewArea.hidden = files.length === 0;
            onChange?.();
        } else {
            render();
        }
        return true;
    }

    function render() {
        if (disposed || !previewArea) return;
        if (typeof uiHelper?.updateAttachmentPreview === 'function') {
            uiHelper.updateAttachmentPreview(files, previewArea, removeAt, {
                onOpenAttachment: openPendingAttachment,
                getFiles: () => files,
                pendingFiles,
                allowSingleItemDrag: true,
                mountSortable: (area) => mountAttachmentSortable({
                    container: area,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    ignoreSelector: '.file-preview-remove-btn',
                    isLocked: () => Boolean(disposed || attachBtn?.disabled),
                    electronAPI: chatAPI,
                    transferEndpoint,
                    transferCoordinator,
                    onReorder: ({ fromIndex, toIndex, orderedUids }) => reorder(
                        fromIndex,
                        toIndex,
                        { orderedUids, skipDomRebuild: true }
                    ),
                }),
            });
        }
        previewArea.hidden = files.length === 0 && pendingFiles.length === 0;
        onChange?.();
    }

    function toUpdatedSideEntry(prev, updatedFileData) {
        const fm = updatedFileData && typeof updatedFileData === 'object' ? updatedFileData : {};
        const uid = prev?._clientEditUid || fm._clientEditUid || `side_att_${Date.now().toString(36)}_${++sideComposerUidSeq}`;
        const isLive = fm.isLiveReference === true;
        const name = fm.name || prev?.originalName || prev?.file?.name || '未命名文件';
        const type = fm.type || prev?.file?.type || 'application/octet-stream';
        const size = typeof fm.size === 'number' ? fm.size : (prev?.file?.size || 0);
        return {
            ...prev,
            file: { name, type, size },
            localPath: fm.internalPath || prev?.localPath,
            originalName: name,
            hash: isLive ? null : (fm.hash ?? prev?.hash ?? null),
            isLiveReference: isLive,
            _clientEditUid: uid,
            _fileManagerData: {
                ...fm,
                _clientEditUid: uid,
            },
        };
    }

    function replaceByTarget({ clientEditUid = null, attachmentIndex = -1, src = '' } = {}, updatedFileData) {
        if (disposed || !updatedFileData) return false;
        let idx = -1;
        if (clientEditUid) {
            idx = files.findIndex(item => item?._clientEditUid === clientEditUid || item?._fileManagerData?._clientEditUid === clientEditUid);
        }
        if (idx < 0 && src) {
            idx = files.findIndex(item => item?.localPath === src || item?._fileManagerData?.internalPath === src);
        }
        if (idx < 0 && Number.isInteger(attachmentIndex) && attachmentIndex >= 0 && attachmentIndex < files.length) {
            idx = attachmentIndex;
        }
        if (idx < 0) return false;
        files = files.map((item, i) => (i === idx ? toUpdatedSideEntry(item, updatedFileData) : item));
        render();
        return true;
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
            return toUpdatedSideEntry(item, updatedFileData);
        });
        if (count > 0) {
            files = next;
            render();
        }
        return count;
    }

    function removeAt(index) {
        if (index < 0 || index >= files.length) return false;
        files = files.filter((_, i) => i !== index);
        render();
        return true;
    }

    async function pick(linkMode = 'default') {
        if (disposed || attachBtn?.disabled) return;
        if (typeof chatAPI?.selectFilesToSend !== 'function') {
            uiHelper?.showToastNotification?.('当前环境不支持添加附件', 'warning');
            return;
        }
        const helper = globalThis.VCPSourceLinkHelper;
        const ownerDoc = attachBtn?.ownerDocument || getWindow?.()?.document || null;
        let result;
        try {
            result = helper?.pickFilesWithSourceSupport
                ? await helper.pickFilesWithSourceSupport({
                    chatAPI,
                    agentId: descriptor.child.itemId,
                    topicId: descriptor.child.topicId,
                    itemType: 'agent',
                    linkMode,
                    doc: ownerDoc,
                    onItemError: (att) => {
                        uiHelper?.showToastNotification?.(`处理文件 ${att?.name || '未知文件'} 失败: ${att?.error || '未知错误'}`, 'error');
                    },
                })
                : await chatAPI.selectFilesToSend(descriptor.child.itemId, descriptor.child.topicId);
        } catch (error) {
            uiHelper?.showToastNotification?.(`选择文件时出错: ${error?.message || error}`, 'error');
            return;
        }
        if (disposed) return;
        if (result && Array.isArray(result.attachments) && result.attachments.length > 0) {
            accept(result.attachments);
        } else if (result?.error) {
            uiHelper?.showToastNotification?.(`选择文件时出错: ${result.error}`, 'error');
        }
    }

    function onAttachClick() {
        return pick('default');
    }

    function onAttachContextMenu(event) {
        event?.preventDefault?.();
        if (disposed || attachBtn?.disabled) return;
        return pick('source');
    }

    function pathKeyOf(item) {
        const raw = item?._fileManagerData?.sourcePath || item?._fileManagerData?.internalPath || item?.sourcePath || item?.internalPath || item?.localPath || '';
        const norm = globalThis.VCPCodeContextFormat?.normalizePathKey;
        return typeof norm === 'function' ? norm(raw) : String(raw || '').toLowerCase();
    }

    function accept(stored, { dedupe = false } = {}) {
        const existingKeys = dedupe ? new Set(files.map(pathKeyOf).filter(Boolean)) : null;
        const added = [];
        let skipped = 0;
        for (const att of stored) {
            if (!att || att.error) {
                uiHelper?.showToastNotification?.(`处理文件 ${att?.name || '未知文件'} 失败: ${att?.error || '未知错误'}`, 'error');
                continue;
            }
            if (existingKeys) {
                const key = pathKeyOf(att);
                if (key && existingKeys.has(key)) {
                    skipped += 1;
                    continue;
                }
                if (key) existingKeys.add(key);
            }
            const uid = att._clientEditUid || `side_att_${Date.now().toString(36)}_${++sideComposerUidSeq}`;
            const normalizedEntry = toComposerAttachment({ ...att, _clientEditUid: uid }, {
                preserveUid: true,
                uidPrefix: 'side_att',
            });
            if (normalizedEntry) added.push(normalizedEntry);
        }
        if (added.length > 0) {
            files = [...files, ...added];
            render();
        }
        return { attached: added.length, skipped, total: files.length };
    }

    // 粘贴截图、拖进文件：和主输入框走同一个 handle-file-drop 通道，存到辅助话题下
    async function addFiles(list) {
        if (typeof chatAPI?.handleFileDrop !== 'function') {
            uiHelper?.showToastNotification?.('当前环境不支持添加附件', 'warning');
            return;
        }
        const { itemId, topicId } = descriptor.child;
        try {
            const payload = await Promise.all(list.map(async file => ({
                name: file.name || 'image.png',
                type: file.type || 'application/octet-stream',
                data: new Uint8Array(await file.arrayBuffer()),
                size: file.size
            })));
            if (disposed) return;
            const results = await chatAPI.handleFileDrop(itemId, topicId, payload);
            if (disposed) return;
            accept((Array.isArray(results) ? results : []).map((result, i) => result?.success && result.attachment
                ? result.attachment : { name: payload[i]?.name, error: result?.error || '未知错误' }));
        } catch (error) {
            if (!disposed) uiHelper?.showToastNotification?.(`添加附件时出错: ${error?.message || error}`, 'error');
        }
    }

    // 剪贴板里是截图位图、拿不到 File 时（部分系统的截图工具），和主输入框一样再从系统剪贴板读一次
    async function addClipboardImage() {
        if (typeof chatAPI?.readImageFromClipboard !== 'function' || typeof chatAPI?.handleFilePaste !== 'function') return;
        const { itemId, topicId } = descriptor.child;
        try {
            const image = await chatAPI.readImageFromClipboard();
            if (disposed || !image?.data) return;
            const result = await chatAPI.handleFilePaste(itemId, topicId, { type: 'base64', data: image.data, extension: image.extension || 'png' });
            if (disposed) return;
            accept([result?.success && result.attachment ? result.attachment : { name: '截图', error: result?.error || '截图处理失败' }]);
        } catch (error) {
            if (!disposed) uiHelper?.showToastNotification?.(`粘贴截图时出错: ${error?.message || error}`, 'error');
        }
    }

    function beginPending(descriptors) {
        const batch = Array.isArray(descriptors) ? descriptors : [];
        pendingFiles = [...pendingFiles, ...batch];
        render();
        return () => {
            pendingFiles = pendingFiles.filter(item => !batch.includes(item));
            if (!disposed) render();
        };
    }

    function onPaste(event) {
        if (disposed || !event?.clipboardData) return;
        const items = [...(event.clipboardData.items || [])];
        const hasFiles = items.some(item => item.kind === 'file');
        const plainText = !hasFiles && typeof event.clipboardData.getData === 'function'
            ? (event.clipboardData.getData('text/plain') || '')
            : '';
        if (!hasFiles && plainText.length <= LONG_TEXT_PASTE_THRESHOLD) return;

        event.preventDefault();
        if (attachBtn?.disabled) return;
        const { itemId, topicId } = descriptor?.child || {};
        if (!itemId || !topicId) return;

        if (hasFiles) {
            const concrete = items.filter(i => i.kind === 'file').map(i => i.getAsFile?.()).filter(Boolean);
            if (concrete.length === 0) {
                void addClipboardImage();
                return;
            }
        }

        void ingestPastedClipboard({
            clipboardData: event.clipboardData,
            contextMode: 'composer',
            chatAPI,
            agentId: itemId,
            topicId,
            onPendingStart: beginPending,
            onItemError: err => uiHelper?.showToastNotification?.(`粘贴附件失败: ${err?.error || '未知错误'}`, 'error'),
        }).then((outcome) => {
            if (!disposed && Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                accept(outcome.attachments);
            }
        });
    }

    const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
    function onDragOver(event) {
        if (disposed || !carriesFiles(event)) return;
        // Yield to sent user message bubbles inside side-chat so direct bubble drop works
        if (event.target?.closest?.('.message-item.user')) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = attachBtn?.disabled ? 'none' : 'copy';
    }
    function onDrop(event) {
        if (disposed || !carriesFiles(event)) return;
        if (event.target?.closest?.('.message-item.user')) return;
        event.preventDefault();
        if (attachBtn?.disabled) return;
        const dropped = [...(event.dataTransfer?.files || [])];
        if (dropped.length === 0) return;
        const { itemId, topicId } = descriptor?.child || {};
        if (!itemId || !topicId) return;
        const ownerDoc = previewArea?.ownerDocument || getWindow?.()?.document || null;
        void ingestDroppedFiles({
            files: dropped,
            altKey: Boolean(event.altKey),
            chatAPI,
            agentId: itemId,
            topicId,
            itemType: 'agent',
            doc: ownerDoc,
            onPendingStart: beginPending,
            onItemError: err => uiHelper?.showToastNotification?.(`添加附件失败: ${err?.error || '未知错误'}`, 'error'),
        }).then((outcome) => {
            if (!disposed && Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                accept(outcome.attachments);
            } else if (!disposed && typeof chatAPI?.handleFileDrop === 'function' && outcome?.attachments?.length === 0 && !outcome?.cancelled && outcome?.errors?.length === 0) {
                void addFiles(dropped);
            }
        });
    }

    function toggleEmoticons(event) {
        event?.stopPropagation?.();
        const manager = getWindow?.()?.emoticonManager;
        if (typeof manager?.togglePanel !== 'function') {
            uiHelper?.showToastNotification?.('表情包尚未就绪', 'warning');
            return;
        }
        manager.togglePanel(emoticonBtn, textarea);
    }

    const composerSurfaceEl = textarea?.closest?.('.side-chat-composer, form') || previewArea?.parentElement || null;
    const mentionController = textarea ? mountMentionAutocomplete({
        textarea,
        chatAPI,
        getConversationOwner: () => ({ type: 'agent', id: descriptor?.child?.itemId || null }),
        getScope: () => ({ agentId: descriptor?.child?.itemId || null, topicId: descriptor?.child?.topicId || null }),
        onAttachmentSelected: (rawAtt) => {
            if (!disposed && rawAtt) accept([rawAtt]);
        },
        onError: (msg) => uiHelper?.showToastNotification?.(msg, 'error'),
        doc: previewArea?.ownerDocument || getWindow?.()?.document || null,
    }) : null;

    const unregisterDropZone = transferCoordinator.registerDropZone({
        resolveHit(hitEl) {
            if (disposed || !composerSurfaceEl || !hitEl) return null;
            if (!composerSurfaceEl.contains(hitEl) && !previewArea?.contains?.(hitEl)) return null;
            const inputCardEl = composerSurfaceEl.querySelector?.('.chat-input-card') || composerSurfaceEl;
            const locked = Boolean(attachBtn?.disabled);
            return {
                endpointKey,
                surface: 'side',
                kind: 'composer',
                scope: {
                    itemType: 'agent',
                    itemId: descriptor?.child?.itemId || null,
                    topicId: descriptor?.child?.topicId || null,
                },
                highlightElement: inputCardEl,
                itemSelector: '.attachment-preview-item:not([aria-busy])',
                locked,
                lockReason: locked ? '辅助对话正在处理中，暂无法向输入框投递附件' : '',
                onBlockedToast: msg => uiHelper?.showToastNotification?.(msg, 'warning'),
                onErrorToast: msg => uiHelper?.showToastNotification?.(msg, 'error'),
                async acceptTransfer({ mode, attachment, sourceIndex, sourceUid, sourceEndpoint, insertIndex }) {
                    const nextEntry = mode === 'copy'
                        ? cloneAttachmentForCopy(attachment, { targetShape: 'composer', uidPrefix: 'side_att' })
                        : toComposerAttachment(attachment, { preserveUid: true, uidPrefix: 'side_att' });
                    if (!nextEntry) return false;
                    // Add-Then-Remove fail-safe ordering
                    const inserted = insertAt(insertIndex, [nextEntry]);
                    if (!inserted) return false;
                    if (mode === 'move' && typeof sourceEndpoint?.removeSource === 'function') {
                        const removed = await sourceEndpoint.removeSource({ sourceIndex, sourceUid });
                        if (removed === false) {
                            removeByUidOrIndex(-1, nextEntry._clientEditUid);
                            return false;
                        }
                    }
                    return true;
                },
            };
        },
    });

    attachBtn?.addEventListener('click', onAttachClick);
    attachBtn?.addEventListener('contextmenu', onAttachContextMenu);
    emoticonBtn?.addEventListener('click', toggleEmoticons);
    textarea?.addEventListener('paste', onPaste);
    dropTarget?.addEventListener('dragover', onDragOver);
    dropTarget?.addEventListener('drop', onDrop);

    return Object.freeze({
        get count() { return files.length; },
        getFiles() { return [...files]; },
        getAt,
        insertAt,
        removeByUidOrIndex,
        reorder,
        replaceByTarget,
        replaceByHash,
        acceptStored(stored, options) {
            if (disposed || !Array.isArray(stored) || stored.length === 0) {
                return { attached: 0, skipped: 0, total: files.length };
            }
            return accept(stored, { dedupe: true, ...options });
        },
        /** Hands the current files to a send and clears the composer. */
        take() {
            const taken = files;
            files = [];
            render();
            return taken;
        },
        /** Puts files back after a send was retracted, ahead of any picked since. */
        restore(taken) {
            if (disposed || !Array.isArray(taken) || taken.length === 0) return;
            files = [...taken, ...files.filter(f => !taken.includes(f))];
            render();
        },
        setDisabled(disabled) {
            if (attachBtn) attachBtn.disabled = Boolean(disabled);
            if (emoticonBtn) emoticonBtn.disabled = Boolean(disabled);
        },
        dispose() {
            disposed = true;
            unregisterDropZone?.();
            mentionController?.dispose?.();
            if (previewArea?._vcpAttachmentSortable) {
                try { previewArea._vcpAttachmentSortable.destroy(); } catch { /* ignore */ }
                delete previewArea._vcpAttachmentSortable;
            }
            attachBtn?.removeEventListener('click', onAttachClick);
            attachBtn?.removeEventListener('contextmenu', onAttachContextMenu);
            emoticonBtn?.removeEventListener('click', toggleEmoticons);
            textarea?.removeEventListener('paste', onPaste);
            dropTarget?.removeEventListener('dragover', onDragOver);
            dropTarget?.removeEventListener('drop', onDrop);
            files = [];
        }
    });
}
