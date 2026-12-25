/**
 * modules/renderer/messageEditAttachmentBar.js
 * Transactional attachment orchestration session for Sent User Message Edit Mode
 * (shared across Main Chat, Group Chat, and Workspace Side-Chat).
 *
 * Implements Single-Owner Floor Exclusivity:
 *   - Snapshots existing `message.attachments` into an isolated `draftEntries` list;
 *   - Renders an interactive attachment bar beneath `.message-edit-textarea` (with
 *     top-left Cutout-Ring live-ref badges, intra-bar drag/Alt+Arrow reorder, `×` remove,
 *     and a `+ 添加附件` capsule supporting left-click normal & right-click source-link);
 *   - Intercepts `Ctrl+V` on `.message-edit-textarea` ONLY for files/images (never
 *     hijacking >2000-char plain text prose edits!);
 *   - Mounts `@` floating autocomplete (`mountMentionAutocomplete`) for Notes & Workspaces;
 *   - Captures external OS file drops onto the editing bubble into `draftEntries`;
 *   - Expands `@{"path1" | "path2"}` via `VCPSourceLinkHelper.expandDraftBraceMentions`
 *     upon Save, returning `{ aborted: true }` on syntax/path error to preserve draft.
 */

import {
    mountAttachmentSortable,
    reconcileAttachmentsOrder,
    getAttachmentIdentityKey,
} from './attachmentSortable.js';
import {
    toComposerAttachment,
    toMessageAttachment,
    areAttachmentListsEquivalent,
} from './attachmentModelAdapter.js';
import {
    ingestPickedFiles,
    ingestDroppedFiles,
    ingestPastedClipboard,
} from './attachmentIngestPipeline.js';
import { mountMentionAutocomplete } from './mentionAutocomplete.js';

export function createMessageEditAttachmentSession({
    doc,
    messageItem,
    textarea,
    initialAttachments = [],
    chatAPI = null,
    uiHelper = null,
    getScope = () => null,             // () => ({ itemId, itemType, topicId })
    getConversationOwner = () => null, // () => ({ type, id })
    onDraftChanged = null,
} = {}) {
    const ownerDoc = doc || textarea?.ownerDocument || globalThis.document;
    const baselineMessageAttachments = Array.isArray(initialAttachments)
        ? initialAttachments.map(att => toMessageAttachment(att, { preserveUid: true, preserveHidden: true })).filter(Boolean)
        : [];

    // Maintain hiddenInContext map by UID so undisturbed hidden cards preserve visibility state on save
    const hiddenByUid = new Map();
    for (const att of baselineMessageAttachments) {
        const uid = getAttachmentIdentityKey(att);
        if (uid && att.hiddenInContext === true) {
            hiddenByUid.set(uid, true);
        }
    }

    let draftEntries = baselineMessageAttachments
        .map(att => toComposerAttachment(att, { preserveUid: true }))
        .filter(Boolean);
    let pendingFiles = [];
    let disposed = false;

    const barEl = ownerDoc.createElement('div');
    barEl.className = 'message-edit-attachments-bar';

    const listEl = ownerDoc.createElement('div');
    listEl.className = 'attachment-preview-area message-edit-attachments-list';
    listEl.style.display = 'flex';

    const attachBtn = ownerDoc.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'message-edit-attach-btn';
    attachBtn.title = '添加附件（左键常规添加 · 右键以源文件实时链路引用）';
    attachBtn.setAttribute('aria-label', '添加附件（左键常规添加，右键以源文件实时链路引用）');
    attachBtn.innerHTML = '<i class="fas fa-paperclip" aria-hidden="true"></i><span>添加附件</span>';

    barEl.append(listEl);

    const toast = (msg, type = 'info') => uiHelper?.showToastNotification?.(msg, type);

    function removeAt(index) {
        if (disposed || index < 0 || index >= draftEntries.length) return false;
        draftEntries = draftEntries.filter((_, idx) => idx !== index);
        renderBar();
        onDraftChanged?.();
        return true;
    }

    function reorder(fromIndex, toIndex, { orderedUids = null, skipDomRebuild = false } = {}) {
        if (disposed || draftEntries.length < 2) return false;
        const next = reconcileAttachmentsOrder(draftEntries, orderedUids, { fromIndex, toIndex });
        const changed = next.length === draftEntries.length && next.some((item, idx) => item !== draftEntries[idx]);
        if (!changed) return false;
        draftEntries = next;
        if (!skipDomRebuild) renderBar();
        onDraftChanged?.();
        return true;
    }

    function appendRawAttachments(rawList) {
        if (disposed || !Array.isArray(rawList) || rawList.length === 0) return 0;
        const converted = rawList
            .map(raw => toComposerAttachment(raw, { preserveUid: false }))
            .filter(Boolean);
        if (converted.length === 0) return 0;
        draftEntries = [...draftEntries, ...converted];
        renderBar();
        onDraftChanged?.();
        return converted.length;
    }

    function beginPending(descriptors) {
        const batch = Array.isArray(descriptors) ? descriptors : [];
        pendingFiles = [...pendingFiles, ...batch];
        renderBar();
        return (resolvedAttachments = []) => {
            pendingFiles = pendingFiles.filter(item => !batch.includes(item));
            if (Array.isArray(resolvedAttachments) && resolvedAttachments.length > 0) {
                const converted = resolvedAttachments
                    .map(raw => toComposerAttachment(raw, { preserveUid: false }))
                    .filter(Boolean);
                draftEntries = [...draftEntries, ...converted];
                onDraftChanged?.();
            }
            if (!disposed) renderBar();
        };
    }

    function renderBar() {
        if (disposed) return;
        if (attachBtn.parentNode === listEl) {
            attachBtn.remove();
        }
        if (typeof uiHelper?.updateAttachmentPreview === 'function') {
            uiHelper.updateAttachmentPreview(draftEntries, listEl, removeAt, {
                getFiles: () => draftEntries,
                pendingFiles,
                mountSortable: (area) => mountAttachmentSortable({
                    container: area,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    ignoreSelector: '.file-preview-remove-btn, .message-edit-attach-btn',
                    isLocked: () => disposed,
                    electronAPI: chatAPI,
                    onReorder: ({ fromIndex, toIndex, orderedUids }) => reorder(
                        fromIndex,
                        toIndex,
                        { orderedUids, skipDomRebuild: true }
                    ),
                }),
            });
        } else {
            listEl.replaceChildren();
            draftEntries.forEach((entry, idx) => {
                const pill = ownerDoc.createElement('div');
                pill.className = 'attachment-preview-item';
                pill.dataset.attachmentIndex = String(idx);
                if (entry._clientEditUid) pill.dataset.clientEditUid = entry._clientEditUid;
                const nameSpan = ownerDoc.createElement('span');
                nameSpan.className = 'file-preview-name';
                nameSpan.textContent = entry.originalName || entry.file?.name || '附件';
                const rm = ownerDoc.createElement('button');
                rm.type = 'button';
                rm.className = 'file-preview-remove-btn';
                rm.textContent = '×';
                rm.onclick = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    removeAt(idx);
                };
                pill.append(nameSpan, rm);
                listEl.appendChild(pill);
            });
        }
        // Keep `+ 添加附件` flowing inline right after the final attachment pill on the same flex level
        listEl.appendChild(attachBtn);
        listEl.style.display = 'flex';
    }

    async function handlePickFiles(linkMode = 'default') {
        if (disposed || !chatAPI) return;
        const scope = getScope?.() || {};
        if (!scope.itemId || !scope.topicId) {
            toast('当前会话状态不可用，无法选择附件', 'warning');
            return;
        }
        const outcome = await ingestPickedFiles({
            linkMode,
            chatAPI,
            agentId: scope.itemId,
            topicId: scope.topicId,
            itemType: scope.itemType || 'agent',
            doc: ownerDoc,
            onItemError: err => toast(`处理文件 ${err?.name || ''} 失败: ${err?.error || '未知错误'}`, 'error'),
        });
        if (disposed) return;
        if (outcome.error) {
            toast(`选择文件出错: ${outcome.error}`, 'error');
            return;
        }
        appendRawAttachments(outcome.attachments);
    }

    const onAttachClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        void handlePickFiles('default');
    };

    const onAttachContextMenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        void handlePickFiles('source');
    };

    const onTextareaPaste = async (e) => {
        if (disposed || !chatAPI || !e.clipboardData) return;
        const items = Array.from(e.clipboardData.items || []);
        const hasFileItem = items.some(item => item && item.kind === 'file');
        // Fast synchronous check: in `'message-edit'` mode, plain text (regardless of length!)
        // MUST pass straight through to the textarea without `preventDefault()`.
        if (!hasFileItem) return;

        const scope = getScope?.() || {};
        if (!scope.itemId || !scope.topicId) return;
        e.preventDefault();
        e.stopPropagation();

        await ingestPastedClipboard({
            clipboardData: e.clipboardData,
            contextMode: 'message-edit',
            chatAPI,
            agentId: scope.itemId,
            topicId: scope.topicId,
            onPendingStart: beginPending,
            onItemError: err => toast(`粘贴附件失败: ${err?.error || '未知错误'}`, 'error'),
        });
    };

    const mentionController = textarea ? mountMentionAutocomplete({
        textarea,
        chatAPI,
        getConversationOwner,
        getScope: () => {
            const s = getScope?.() || {};
            return { agentId: s.itemId, itemId: s.itemId, topicId: s.topicId };
        },
        onAttachmentSelected: (rawAtt) => {
            appendRawAttachments([rawAtt]);
        },
        onError: (msg) => toast(msg, 'error'),
        doc: ownerDoc,
    }) : null;

    // Register floor-exclusive external OS file drop sink while this message is in Edit Mode
    const externalDropSink = async (files, { altKey = false } = {}) => {
        if (disposed || !chatAPI) return false;
        const scope = getScope?.() || {};
        if (!scope.itemId || !scope.topicId) return false;
        await ingestDroppedFiles({
            files,
            altKey,
            chatAPI,
            agentId: scope.itemId,
            topicId: scope.topicId,
            itemType: scope.itemType || 'agent',
            doc: ownerDoc,
            onPendingStart: beginPending,
            onItemError: err => toast(`读取拖入文件失败: ${err?.error || '未知错误'}`, 'error'),
        });
        return true;
    };

    if (messageItem) {
        messageItem._vcpActiveEditAttachmentSink = externalDropSink;
    }

    attachBtn.addEventListener('click', onAttachClick);
    attachBtn.addEventListener('contextmenu', onAttachContextMenu);
    textarea?.addEventListener('paste', onTextareaPaste);

    renderBar();

    function buildMessageAttachmentsSnapshot(extraComposerEntries = []) {
        const combined = [...draftEntries, ...extraComposerEntries];
        return combined.map((entry) => {
            const uid = getAttachmentIdentityKey(entry);
            const wasHidden = Boolean(uid && hiddenByUid.get(uid));
            return toMessageAttachment(
                wasHidden ? { ...entry, hiddenInContext: true } : entry,
                { preserveUid: true, preserveHidden: true }
            );
        }).filter(Boolean);
    }

    /**
     * Expands `@{"path"}` mentions in `rawText` (if any) and returns the finalized
     * `{ aborted, cleanedText, attachments, attachmentsChanged }` payload for atomic save.
     */
    async function prepareCommit(rawText) {
        if (pendingFiles.length > 0) {
            toast('附件正在处理中，请稍候再保存', 'warning');
            return { aborted: true, reason: 'pending_attachments' };
        }
        let cleanedText = typeof rawText === 'string' ? rawText : '';
        let braceEntries = [];

        if (cleanedText.includes('@{') && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions) {
            const scope = getScope?.() || {};
            if (chatAPI && scope.itemId && scope.topicId) {
                const expanded = await globalThis.VCPSourceLinkHelper.expandDraftBraceMentions({
                    draftText: cleanedText,
                    chatAPI,
                    agentId: scope.itemId,
                    topicId: scope.topicId,
                    itemType: scope.itemType || 'agent',
                    doc: ownerDoc,
                    toast: (msg, ty) => toast(msg, ty),
                });
                if (expanded?.aborted) {
                    return { aborted: true, reason: expanded.reason || 'brace_mention_error' };
                }
                if (expanded?.hasMentions) {
                    cleanedText = expanded.cleanedText;
                    braceEntries = Array.isArray(expanded.composerAttachments)
                        ? expanded.composerAttachments.map(item => toComposerAttachment(item, { preserveUid: false })).filter(Boolean)
                        : [];
                }
            }
        }

        const nextAttachments = buildMessageAttachmentsSnapshot(braceEntries);
        const attachmentsChanged = !areAttachmentListsEquivalent(baselineMessageAttachments, nextAttachments);

        return {
            aborted: false,
            cleanedText,
            attachments: nextAttachments,
            attachmentsChanged,
        };
    }

    function tryPrepareCommitSync(rawText) {
        if (pendingFiles.length > 0) {
            toast('附件正在处理中，请稍候再保存', 'warning');
            return { aborted: true, reason: 'pending_attachments' };
        }
        const cleanedText = typeof rawText === 'string' ? rawText : '';
        if (cleanedText.includes('@{')
            && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions
            && typeof chatAPI?.resolveSourceLinks === 'function') {
            return null; // Requires async brace-mention expansion
        }
        const nextAttachments = buildMessageAttachmentsSnapshot([]);
        const attachmentsChanged = !areAttachmentListsEquivalent(baselineMessageAttachments, nextAttachments);
        return {
            aborted: false,
            cleanedText,
            attachments: nextAttachments,
            attachmentsChanged,
        };
    }

    return Object.freeze({
        element: barEl,
        getDraftEntries: () => [...draftEntries],
        hasChanges: () => !areAttachmentListsEquivalent(baselineMessageAttachments, buildMessageAttachmentsSnapshot()),
        appendRawAttachments,
        restoreDraftFromMessageAttachments(attList) {
            if (disposed || !Array.isArray(attList)) return;
            draftEntries = attList.map(att => toComposerAttachment(att, { preserveUid: true })).filter(Boolean);
            renderBar();
        },
        tryPrepareCommitSync,
        prepareCommit,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (messageItem && messageItem._vcpActiveEditAttachmentSink === externalDropSink) {
                delete messageItem._vcpActiveEditAttachmentSink;
            }
            mentionController?.dispose?.();
            if (listEl._vcpAttachmentSortable) {
                try { listEl._vcpAttachmentSortable.destroy(); } catch { /* ignore */ }
                delete listEl._vcpAttachmentSortable;
            }
            attachBtn.removeEventListener('click', onAttachClick);
            attachBtn.removeEventListener('contextmenu', onAttachContextMenu);
            textarea?.removeEventListener('paste', onTextareaPaste);
            barEl.remove();
        },
    });
}
