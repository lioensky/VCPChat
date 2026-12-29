import { resolveTargetAttachmentSlot, transferMessageAttachment } from './messageAttachmentTransfer.js';
import { createSurfaceConversation } from '../chat/surfaceConversation.js';
import { createStreamProjection } from './streamManager.js';
import { createMessageRenderer } from '../messageRenderer.js';
import { createStreamTransientHistory } from '../chat/streamTransientHistory.js';
import { ensureAttachmentClientEditUid, seedAndReconcileMessageAttachments, toMessageAttachment } from './attachmentSortable.js';

export function createInternalChatRendererFactory({
    currentSelectedItemRef, currentTopicIdRef, getGlobalSettings, chatRepository,
    historyMutationAuthority, uiHelperFunctions, chatAPI, getMarked,
}) {
    return function createOwnedInternalChatRenderer({
        root,
        mode = 'readonly',
        handleSendMessage = null,
        conversation = null,
        shouldScrollToBottom = null,
        isMutationBusy = null,
    } = {}) {
        if (!root?.querySelector) throw new TypeError('Internal chat renderer requires a Surface root');
        const conversationCapability = createSurfaceConversation({
            selectedItem: conversation?.selectedItem || currentSelectedItemRef.get(),
            topicId: conversation?.topicId ?? currentTopicIdRef.get(),
        });
        let localSettings = getGlobalSettings();
        let disposed = false;
        const syncLocalSettingsFromGlobal = () => {
            if (disposed) return;
            localSettings = getGlobalSettings();
        };
        const syncLocalSettingsFromPatch = (event) => {
            if (disposed) return;
            const patch = event?.detail?.patch;
            if (!patch || typeof patch !== 'object' || Object.keys(patch).length === 0) return;
            localSettings = { ...(localSettings || getGlobalSettings()), ...patch };
        };
        window.addEventListener('global-settings-updated', syncLocalSettingsFromGlobal);
        window.addEventListener('vcp-typed-settings-committed', syncLocalSettingsFromPatch);
        const streamProjection = createStreamProjection();
        const transientStreamHistory = createStreamTransientHistory({
            repository: chatRepository,
            currentHistory: {
                get: () => conversationCapability.historyRef.get(),
                replace: history => conversationCapability.historyRef.set(history),
            },
        });
        const surfacePretextPrefix = `surface-${conversationCapability.id || Date.now().toString(36)}`;
        const createSurfacePretextBridge = (bridge) => {
            if (!bridge) return null;
            const key = id => `${surfacePretextPrefix}:${id}`;
            return Object.freeze({
                isReady: () => bridge.isReady?.() === true,
                getMeasurementOptions: (...args) => bridge.getMeasurementOptions?.(...args),
                estimateHeight: (id, ...args) => bridge.estimateHeight?.(key(id), ...args),
                evict: id => bridge.evict?.(key(id)),
            });
        };
        const surfacePretextBridge = createSurfacePretextBridge(window.pretextBridge);
        const renderer = createMessageRenderer({
            streamManager: streamProjection,
            initializeStreamProjection: mode === 'interactive',
            enableContextMenu: false,
            enableMiddleClick: false,
            exposeGlobalCommands: false,
        });
        const surfaceFeedback = Object.freeze({
            resolveAttachmentFileVisual: uiHelperFunctions.resolveAttachmentFileVisual,
            createLiveReferenceBadgeElement: uiHelperFunctions.createLiveReferenceBadgeElement,
            updateAttachmentPreview: uiHelperFunctions.updateAttachmentPreview,
            getCompiledRegex: uiHelperFunctions.getCompiledRegex,
            regexFromString: uiHelperFunctions.regexFromString,
            showToastNotification: uiHelperFunctions.showToastNotification,
            scrollToBottom() {
                // 宿主可以按自己的贴底状态拒绝滚动（例如用户在辅助对话里往上翻时不被拉回底部）
                if (typeof shouldScrollToBottom === 'function' && shouldScrollToBottom() === false) return;
                const scrollRoot = root.closest('.chat-messages-container') || root;
                scrollRoot.scrollTop = scrollRoot.scrollHeight;
            },
        });
        const checkSideAttachmentLock = (messageId = null) => {
            if (typeof isMutationBusy === 'function' && isMutationBusy()) {
                return {
                    locked: true,
                    reason: '辅助对话正在生成回复，请等待流结束后再修改历史附件（按住 Ctrl 可复制拖出）',
                };
            }
            if (messageId) {
                const history = conversationCapability.historyRef.get() || [];
                const msg = history.find(m => m?.id === messageId);
                if (msg?.contextCompaction || msg?.vcpContextCheckpoint) {
                    return { locked: true, reason: '上下文压缩锚点不支持修改附件' };
                }
                const msgEl = root?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);
                if (msgEl?.classList?.contains('streaming')
                    || msgEl?.classList?.contains('thinking')
                    || msgEl?.classList?.contains('editing')
                    || msgEl?.classList?.contains('message-item-editing')
                    || msgEl?.classList?.contains('side-chat-editing')) {
                    return { locked: true, reason: '当前消息正在生成或编辑中，暂无法直接变更附件' };
                }
            }
            return { locked: false, reason: '' };
        };
        const insertAttachmentsToSideMessage = async (messageId, incomingAttachments, {
            insertIndex = null,
            preserveUid = false,
            preserveHidden = false,
            toastMessage = null,
        } = {}) => {
            const selected = conversationCapability.selectedItemRef.get();
            const topicId = conversationCapability.topicIdRef.get();
            const history = conversationCapability.historyRef.get();
            if (!selected?.id || !topicId || !Array.isArray(history)) {
                return { success: false, error: '会话状态不可用' };
            }
            const lock = checkSideAttachmentLock(messageId);
            if (lock.locked) {
                surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
                return { success: false, error: lock.reason };
            }
            const targetMsg = history.find(m => m?.id === messageId);
            if (!targetMsg || targetMsg.role !== 'user') {
                return { success: false, error: '未找到目标用户消息' };
            }
            const normalizedList = (Array.isArray(incomingAttachments) ? incomingAttachments : [incomingAttachments])
                .map(item => toMessageAttachment(item, { preserveUid, preserveHidden }))
                .filter(Boolean);
            if (normalizedList.length === 0) {
                return { success: false, error: '没有可添加的有效附件' };
            }
            const commit = await historyMutationAuthority.mutate({
                itemId: selected.id,
                itemType: selected.type || 'agent',
                topicId,
                category: 'side-chat-message-attachments',
            }, latest => latest.map(item => {
                if (item.id !== messageId) return item;
                const existing = Array.isArray(item.attachments) ? [...item.attachments] : [];
                const clamped = Number.isInteger(insertIndex)
                    ? Math.max(0, Math.min(existing.length, insertIndex))
                    : existing.length;
                existing.splice(clamped, 0, ...normalizedList);
                return { ...item, attachments: existing };
            }));
            if (disposed) return { success: false, error: '视图已销毁' };
            const updated = commit.history.find(m => m.id === messageId);
            if (!updated) return { success: false, error: '消息不存在' };
            conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
            await renderer.updateMessageUI?.(messageId, updated);
            if (toastMessage !== false) {
                surfaceFeedback.showToastNotification?.(
                    typeof toastMessage === 'string' ? toastMessage : `成功添加 ${normalizedList.length} 个附件`,
                    'success'
                );
            }
            return { success: true, addedCount: normalizedList.length, message: updated };
        };
        renderer.initializeMessageRenderer({
            chatRepository,
            historyMutationAuthority,
            currentChatHistoryRef: conversationCapability.historyRef,
            currentSelectedItemRef: conversationCapability.selectedItemRef,
            currentTopicIdRef: conversationCapability.topicIdRef,
            transientStreamHistory,
            viewAuthority: {
                isCurrent: context => {
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const itemId = context?.groupId || context?.hostAgentId || context?.agentId;
                    return Boolean(selected?.id && topicId && itemId === selected.id && context?.topicId === topicId);
                }
            },
            globalSettingsRef: { get: () => localSettings, set: value => { localSettings = value; } },
            chatMessagesDiv: root,
            electronAPI: chatAPI,
            markedInstance: getMarked(),
            morphdom: window.morphdom,
            pretextBridge: surfacePretextBridge,
            flowlockProtocol: window.flowlockProtocol,
            uiHelper: surfaceFeedback,
            interruptHandler: null,
            messageCommands: {
                handleSendMessage,
                isMessageAttachmentLocked: (messageId) => checkSideAttachmentLock(messageId),
                insertAttachmentsToMessage: insertAttachmentsToSideMessage,
                transferAttachmentBetweenMessages: async ({
                    sourceMessageId,
                    targetMessageId,
                    sourceIndex = -1,
                    sourceUid = null,
                    attachment,
                    insertIndex = null,
                    mode: transferMode = 'move',
                } = {}) => {
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const history = conversationCapability.historyRef.get();
                    if (!selected?.id || !topicId || !Array.isArray(history)) {
                        return { success: false, error: '会话状态不可用' };
                    }
                    if (!sourceMessageId || !targetMessageId || sourceMessageId === targetMessageId || !attachment) {
                        return { success: false, error: '跨楼层转移参数无效' };
                    }
                    const targetLock = checkSideAttachmentLock(targetMessageId);
                    if (targetLock.locked) {
                        surfaceFeedback.showToastNotification?.(targetLock.reason, 'warning');
                        return { success: false, error: targetLock.reason };
                    }
                    if (transferMode === 'move') {
                        const sourceLock = checkSideAttachmentLock(sourceMessageId);
                        if (sourceLock.locked) {
                            surfaceFeedback.showToastNotification?.(sourceLock.reason, 'warning');
                            return { success: false, error: sourceLock.reason };
                        }
                    }
                    let targetChanged = false;
                    const commit = await historyMutationAuthority.mutate({
                        itemId: selected.id,
                        itemType: selected.type || 'agent',
                        topicId,
                        category: 'side-chat-message-attachments',
                    }, latest => {
                        const next = transferMessageAttachment(latest, {
                            sourceMessageId, targetMessageId, sourceIndex, sourceUid, attachment, insertIndex,
                            mode: transferMode, preserveHiddenOnCopy: true,
                        });
                        targetChanged = next !== latest;
                        return next;
                    });
                    if (disposed || !targetChanged) return { success: false, error: '未执行变更' };
                    const updatedSource = commit.history.find(m => m.id === sourceMessageId);
                    const updatedTarget = commit.history.find(m => m.id === targetMessageId);
                    conversationCapability.historyRef.set(conversationCapability.historyRef.get().map((m) => {
                        if (updatedSource && m.id === sourceMessageId) return { ...m, attachments: updatedSource.attachments, content: updatedSource.content };
                        if (updatedTarget && m.id === targetMessageId) return { ...m, attachments: updatedTarget.attachments, content: updatedTarget.content };
                        return m;
                    }));
                    if (updatedSource && transferMode === 'move') await renderer.updateMessageUI?.(sourceMessageId, updatedSource);
                    if (updatedTarget) await renderer.updateMessageUI?.(targetMessageId, updatedTarget);
                    surfaceFeedback.showToastNotification?.(
                        transferMode === 'copy' ? '已复制附件到目标楼层' : '已移动附件到目标楼层',
                        'success'
                    );
                    return { success: true, mode: transferMode };
                },
                removeAttachmentFromMessage: async (messageId, attachmentIndex, clientEditUid = null) => {
                    const lock = checkSideAttachmentLock(messageId);
                    if (lock.locked) {
                        surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
                        return { success: false, error: lock.reason };
                    }
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const history = conversationCapability.historyRef.get();
                    if (!selected?.id || !topicId || !Array.isArray(history)) return { success: false };
                    const msg = history.find(m => m.id === messageId);
                    if (!Array.isArray(msg?.attachments)) return { success: false };
                    const byUidIdx = clientEditUid
                        ? msg.attachments.findIndex(a => (a?._clientEditUid || a?._fileManagerData?._clientEditUid) === clientEditUid)
                        : -1;
                    const resolvedSlot = byUidIdx >= 0 ? byUidIdx : attachmentIndex;
                    const attToRemove = msg.attachments[resolvedSlot];
                    if (!attToRemove) return { success: false };
                    let changed = false;
                    const commit = await historyMutationAuthority.mutate({
                        itemId: selected.id,
                        itemType: selected.type || 'agent',
                        topicId,
                        category: 'side-chat-message-attachments',
                    }, latest => latest.map(item => {
                        if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                        const nextAttachments = [...item.attachments];
                        const idx = resolveTargetAttachmentSlot(nextAttachments, attToRemove, resolvedSlot, clientEditUid);
                        if (idx < 0) return item;
                        changed = true;
                        nextAttachments.splice(idx, 1);
                        return { ...item, attachments: nextAttachments };
                    }));
                    if (!changed) return { success: false, error: '目标附件已变更' };
                    if (disposed) return { success: false };
                    const updated = commit.history.find(m => m.id === messageId);
                    if (!updated) return { success: false };
                    conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                        m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                    await renderer.updateMessageUI?.(messageId, updated);
                    surfaceFeedback.showToastNotification?.('附件已移除', 'success');
                    return { success: true, message: updated };
                },
                toggleAttachmentVisibilityInMessage: async (messageId, attachmentIndex, targetHidden = null, clientEditUid = null) => {
                    const lock = checkSideAttachmentLock(messageId);
                    if (lock.locked) {
                        surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
                        return { success: false, error: lock.reason };
                    }
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const history = conversationCapability.historyRef.get();
                    if (!selected?.id || !topicId || !Array.isArray(history)) return { success: false, error: '会话状态不可用' };
                    const msg = history.find(m => m.id === messageId);
                    if (!Array.isArray(msg?.attachments)) return { success: false, error: '未找到目标附件' };
                    const byUidIdx = clientEditUid
                        ? msg.attachments.findIndex(a => (a?._clientEditUid || a?._fileManagerData?._clientEditUid) === clientEditUid)
                        : -1;
                    const resolvedSlot = byUidIdx >= 0 ? byUidIdx : attachmentIndex;
                    const targetAtt = msg.attachments[resolvedSlot];
                    if (!targetAtt) return { success: false, error: '未找到目标附件' };
                    const nextHidden = typeof targetHidden === 'boolean' ? targetHidden : targetAtt.hiddenInContext !== true;
                    let changed = false;
                    const commit = await historyMutationAuthority.mutate({
                        itemId: selected.id,
                        itemType: selected.type || 'agent',
                        topicId,
                        category: 'side-chat-message-attachments',
                    }, latest => latest.map(item => {
                        if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                        const nextAttachments = [...item.attachments];
                        const idx = resolveTargetAttachmentSlot(nextAttachments, targetAtt, resolvedSlot, clientEditUid);
                        if (idx < 0) return item;
                        changed = true;
                        const patched = { ...nextAttachments[idx] };
                        if (nextHidden) patched.hiddenInContext = true;
                        else delete patched.hiddenInContext;
                        nextAttachments[idx] = patched;
                        return { ...item, attachments: nextAttachments };
                    }));
                    if (!changed) return { success: false, error: '目标附件已变更' };
                    if (disposed) return { success: false, error: '视图已销毁' };
                    const updated = commit.history.find(m => m.id === messageId);
                    if (!updated) return { success: false, error: '消息不存在' };
                    conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                        m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                    surfaceFeedback.showToastNotification?.(
                        nextHidden ? '附件已从上下文隐藏（再次点击小眼睛可恢复）' : '附件已恢复注入上下文',
                        'info'
                    );
                    return { success: true, hiddenInContext: nextHidden, message: updated };
                },
                replaceAttachmentInMessage: async (messageId, matcherOrIndex, updatedFileData) => {
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const history = conversationCapability.historyRef.get();
                    if (!selected?.id || !topicId || !Array.isArray(history) || !updatedFileData) return { success: false };
                    const matches = (att, idx) => {
                        if (typeof matcherOrIndex === 'number') return idx === matcherOrIndex;
                        if (!matcherOrIndex || typeof matcherOrIndex !== 'object') return false;
                        if (matcherOrIndex.clientEditUid && (att._clientEditUid === matcherOrIndex.clientEditUid || att._fileManagerData?._clientEditUid === matcherOrIndex.clientEditUid)) return true;
                        if (matcherOrIndex.attachmentId && (att.id === matcherOrIndex.attachmentId || att._fileManagerData?.id === matcherOrIndex.attachmentId)) return true;
                        if (matcherOrIndex.src && (att.src === matcherOrIndex.src || att.internalPath === matcherOrIndex.src)) return true;
                        if (Number.isInteger(matcherOrIndex.attachmentIndex) && idx === matcherOrIndex.attachmentIndex) return true;
                        return false;
                    };
                    let targetMsgId = messageId;
                    if (!targetMsgId && matcherOrIndex?.clientEditUid) {
                        const hit = history.find(m => Array.isArray(m.attachments) && m.attachments.some(matches));
                        if (hit) targetMsgId = hit.id;
                    }
                    if (!targetMsgId) return { success: false };
                    let changedCount = 0;
                    const commit = await historyMutationAuthority.mutate({
                        itemId: selected.id,
                        itemType: selected.type || 'agent',
                        topicId,
                        category: 'side-chat-message-attachments',
                    }, latest => latest.map(item => {
                        if (item.id !== targetMsgId || !Array.isArray(item.attachments)) return item;
                        let replaced = false;
                        const nextAttachments = item.attachments.map((att, idx) => {
                            if (!replaced && matches(att, idx)) {
                                replaced = true;
                                changedCount += 1;
                                const isLive = updatedFileData.isLiveReference === true;
                                return {
                                    ...att,
                                    id: updatedFileData.id || att.id,
                                    name: updatedFileData.name || att.name,
                                    type: updatedFileData.type || att.type,
                                    size: typeof updatedFileData.size === 'number' ? updatedFileData.size : att.size,
                                    src: updatedFileData.internalPath || updatedFileData.src || att.src,
                                    internalPath: updatedFileData.internalPath || att.internalPath,
                                    hash: isLive ? null : (updatedFileData.hash ?? att.hash ?? null),
                                    isLiveReference: isLive,
                                    extractedText: updatedFileData.extractedText ?? null,
                                    imageFrames: updatedFileData.imageFrames ?? null,
                                    pdfMeta: updatedFileData.pdfMeta ?? null,
                                    _fileManagerData: {
                                        ...updatedFileData,
                                        ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                                    },
                                };
                            }
                            return att;
                        });
                        return replaced ? { ...item, attachments: nextAttachments } : item;
                    }));
                    if (disposed) return { success: false };
                    const updated = commit.history.find(m => m.id === targetMsgId);
                    if (!updated || changedCount === 0) return { success: false };
                    conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                        m.id === targetMsgId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                    await renderer.updateMessageUI?.(targetMsgId, updated);
                    return { success: true, replacedCount: changedCount, message: updated };
                },
                reorderAttachmentsInMessage: async (messageId, { fromIndex = -1, toIndex = -1, orderedUids = [] } = {}) => {
                    const lock = checkSideAttachmentLock(messageId);
                    if (lock.locked) {
                        return { success: false, error: lock.reason };
                    }
                    const selected = conversationCapability.selectedItemRef.get();
                    const topicId = conversationCapability.topicIdRef.get();
                    const history = conversationCapability.historyRef.get();
                    if (!selected?.id || !topicId || !Array.isArray(history) || !messageId) {
                        return { success: false, error: '会话状态不可用' };
                    }
                    const memoryMsg = history.find(m => m.id === messageId);
                    if (!memoryMsg || !Array.isArray(memoryMsg.attachments) || memoryMsg.attachments.length < 2) {
                        return { success: false, error: '无可调序附件' };
                    }
                    memoryMsg.attachments.forEach(att => ensureAttachmentClientEditUid(att));
                    const memoryBefore = [...memoryMsg.attachments];
                    let didChange = false;
                    const commit = await historyMutationAuthority.mutate({
                        itemId: selected.id,
                        itemType: selected.type || 'agent',
                        topicId,
                        category: 'side-chat-message-attachments',
                    }, latest => latest.map(item => {
                        if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                        const reconciled = seedAndReconcileMessageAttachments(
                            item.attachments,
                            memoryBefore,
                            { orderedUids, fromIndex, toIndex }
                        );
                        if (!reconciled.changed) return item;
                        didChange = true;
                        return { ...item, attachments: reconciled.attachments };
                    }));
                    if (disposed) return { success: false, error: '视图已销毁' };
                    const updated = commit.history.find(m => m.id === messageId);
                    if (!updated) return { success: false, error: '消息不存在' };
                    if (didChange) {
                        conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                            m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                    }
                    return { success: true, changed: didChange, message: updated };
                },
            },
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => false,
        });
        return Object.freeze({
            renderer,
            mode,
            conversation: conversationCapability,
            insertAttachmentsToMessage: insertAttachmentsToSideMessage,
            async dispose() {
                if (disposed) return;
                disposed = true;
                window.removeEventListener('global-settings-updated', syncLocalSettingsFromGlobal);
                window.removeEventListener('vcp-typed-settings-committed', syncLocalSettingsFromPatch);
                await streamProjection.dispose();
                await renderer.disposeRootResources(root);
                renderer.disposeRendererResources();
                conversationCapability.dispose();
                localSettings = null;
            },
        });
    };
}
