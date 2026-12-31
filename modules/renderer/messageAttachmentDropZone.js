import { isContextCheckpoint } from '../chat/contextCompactionState.js';
import { getSharedAttachmentTransferCoordinator } from './attachmentTransferCoordinator.js';
import { currentAttachmentScope, isMessageBusy } from './messageInteraction.js';
import { cloneAttachmentForCopy, toMessageAttachment } from './attachmentSortable.js';
import { carriesExternalFiles, ingestDroppedFiles } from './attachmentIngestPipeline.js';
import { findAttachmentsContainer } from './messageAttachmentRenderer.js';

export function registerMessageAttachmentDropZone({ mainRendererReferences, streamManager, surfaceId, offscreenWindow, ownRendererListener }) {
    // --- 跨容器附件卡片投递 DropZone（支持所有 user 块含 0 附件空泡、近邻磁吸热区、离屏冷壳唤醒与同会话单事务/跨端先增后删） ---
    function resolveNearestUserMessageByProximity(root, hitEl, clientX, clientY, excludedEndpointKey = '') {
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
        if (hitEl?.closest?.('.message-item.assistant, .message-item.system')) return null;
        const candidates = typeof root.querySelectorAll === 'function'
            ? root.querySelectorAll(':scope > .message-item.user')
            : [...(root.children || [])].filter(el => el?.classList?.contains?.('message-item') && el.classList.contains('user'));
        let bestItem = null;
        let bestScore = Infinity;
        for (const cand of candidates) {
            const candId = cand?.dataset?.messageId || '';
            if (!candId) continue;
            if (`${surfaceId}:msg:${candId}` === excludedEndpointKey) continue;
            const bubbleEl = cand.querySelector?.('.md-content') || cand;
            const rect = bubbleEl?.getBoundingClientRect?.();
            if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
            const dx = clientX < rect.left ? (rect.left - clientX) : (clientX > rect.right ? (clientX - rect.right) : 0);
            const dy = clientY < rect.top ? (rect.top - clientY) : (clientY > rect.bottom ? (clientY - rect.bottom) : 0);
            if (dy > 22) continue;
            const rowRect = cand.getBoundingClientRect?.();
            const inRowBand = Boolean(
                rowRect
                && clientX >= rowRect.left - 8
                && clientX <= rowRect.right + 8
                && dy <= 16
            );
            if (dx > 44 && !inRowBand) continue;
            const score = dy * 1.4 + Math.min(dx, 60) * 0.5;
            if (score < bestScore) {
                bestScore = score;
                bestItem = cand;
            }
        }
        return bestItem;
    }

    const unregister = getSharedAttachmentTransferCoordinator().registerDropZone({
        resolveHit(hitEl, { clientX, clientY, sourceEndpoint } = {}) {
            const root = mainRendererReferences?.chatMessagesDiv;
            if (!root || !hitEl || !root.contains(hitEl)) return null;
            const excludedKey = sourceEndpoint?.endpointKey || '';
            let messageItem = hitEl.closest?.('.message-item.user');
            if (messageItem && root.contains(messageItem)) {
                const directId = messageItem.dataset?.messageId || '';
                if (!directId || `${surfaceId}:msg:${directId}` === excludedKey) {
                    return null;
                }
            } else {
                messageItem = resolveNearestUserMessageByProximity(root, hitEl, clientX, clientY, excludedKey);
            }
            if (!messageItem || !root.contains(messageItem)) return null;
            const targetMessageId = messageItem.dataset?.messageId || '';
            if (!targetMessageId) return null;
            const endpointKey = `${surfaceId}:msg:${targetMessageId}`;
            if (endpointKey === excludedKey) return null;
            const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
            const liveTargetMsg = history.find(m => m?.id === targetMessageId) || messageItem._vcpMessageModel || null;
            const cmdLock = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(targetMessageId);
            const isEditingOrStreaming = isMessageBusy(messageItem, streamManager, targetMessageId);
            const isCheckpoint = isContextCheckpoint(liveTargetMsg);
            const hasInsertCapability = typeof mainRendererReferences.messageCommands?.insertAttachmentsToMessage === 'function';
            const locked = Boolean(!hasInsertCapability || isEditingOrStreaming || isCheckpoint || cmdLock?.locked);
            const lockReason = !hasInsertCapability
                ? '当前视图不支持向消息投递附件'
                : (isCheckpoint
                    ? '上下文压缩锚点不支持拖入附件'
                    : (isEditingOrStreaming
                        ? '该消息处于编辑或生成状态，请先保存或退出编辑后再拖入附件卡片'
                        : (cmdLock?.reason || '')));

            const mdContent = messageItem.querySelector('.md-content');
            const attachmentsEl = mdContent?.querySelector?.(':scope > .message-attachments')
                || messageItem.querySelector('.message-attachments')
                || null;
            const isColdShell = messageItem.dataset?.vcpDomEvicted === 'true';

            return {
                endpointKey,
                surface: surfaceId,
                kind: 'message',
                messageId: targetMessageId,
                scope: currentAttachmentScope(mainRendererReferences),
                highlightElement: mdContent || messageItem,
                itemsContainer: attachmentsEl,
                itemSelector: '.message-attachment-wrapper',
                locked,
                lockReason,
                offscreenHoldKey: isColdShell ? endpointKey : '',
                acquireOffscreenHold: (isColdShell && offscreenWindow?.hold)
                    ? () => {
                        let releaseFn = null;
                        let cancelled = false;
                        Promise.resolve(offscreenWindow.hold([messageItem]))
                            .then((rel) => {
                                if (cancelled) rel?.();
                                else releaseFn = rel;
                            })
                            .catch(() => {});
                        return () => {
                            cancelled = true;
                            releaseFn?.();
                            releaseFn = null;
                        };
                    }
                    : null,
                onBlockedToast: msg => mainRendererReferences.uiHelper?.showToastNotification?.(msg, 'warning'),
                onErrorToast: msg => mainRendererReferences.uiHelper?.showToastNotification?.(msg, 'error'),
                async acceptTransfer({ mode, attachment, sourceIndex, sourceUid, sourceEndpoint: srcEp, insertIndex }) {
                    const myScope = currentAttachmentScope(mainRendererReferences);
                    const srcScope = srcEp?.getScope?.() || {};
                    const sameConversation = Boolean(
                        srcEp?.kind === 'message'
                        && srcEp?.surface === surfaceId
                        && srcEp?.messageId
                        && myScope.itemId
                        && myScope.topicId
                        && srcScope.itemId === myScope.itemId
                        && srcScope.topicId === myScope.topicId
                        && (srcScope.itemType || 'agent') === (myScope.itemType || 'agent')
                    );
                    const transferBetweenCmd = mainRendererReferences.messageCommands?.transferAttachmentBetweenMessages;
                    if (sameConversation && typeof transferBetweenCmd === 'function') {
                        const res = await transferBetweenCmd({
                            sourceMessageId: srcEp.messageId,
                            targetMessageId,
                            sourceIndex,
                            sourceUid,
                            attachment,
                            insertIndex,
                            mode,
                        });
                        return Boolean(res?.success);
                    }

                    const prepared = mode === 'copy'
                        ? cloneAttachmentForCopy(attachment, { targetShape: 'message', preserveHidden: true })
                        : toMessageAttachment(attachment, { preserveUid: true, preserveHidden: true });
                    if (!prepared) return false;
                    const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
                    if (typeof insertCmd !== 'function') return false;
                    const addRes = await insertCmd(targetMessageId, [prepared], {
                        insertIndex,
                        preserveUid: true,
                        preserveHidden: true,
                        toastMessage: mode === 'copy'
                            ? '已复制附件到该消息'
                            : (srcEp?.kind === 'composer' ? '已从输入区移入附件' : '已跨会话转移附件'),
                    });
                    if (!addRes?.success) return false;
                    if (mode === 'move' && typeof srcEp?.removeSource === 'function') {
                        const removed = await srcEp.removeSource({ sourceIndex, sourceUid });
                        if (removed === false) {
                            await mainRendererReferences.messageCommands?.removeAttachmentFromMessage?.(
                                targetMessageId,
                                insertIndex,
                                prepared._clientEditUid
                            );
                            return false;
                        }
                    }
                    return true;
                },
            };
        },
    });

    // --- 用户气泡外部系统文件拖拽支持（阅读态直拖乐观占位落盘 + 编辑态转交事务缓冲） ---
    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'dragover', (e) => {
        if (!carriesExternalFiles(e.dataTransfer)) return;
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        if (typeof messageItem._vcpActiveEditAttachmentSink === 'function') {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'copy';
            const editBar = messageItem.querySelector('.message-edit-attachments-bar') || messageItem;
            editBar.classList.add('drag-over');
            return;
        }

        const mdContent = messageItem.querySelector('.md-content');
        if (!mdContent) return;

        const messageId = messageItem.dataset.messageId;
        const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
        const liveMsg = history.find(m => m?.id === messageId) || messageItem._vcpMessageModel;
        const cmdLock = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(messageId);
        if (isContextCheckpoint(liveMsg) || cmdLock?.locked) {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'none';
            return;
        }

        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';

        if (!mdContent.classList.contains('drag-over')) {
            mdContent.classList.add('drag-over');
        }
    });

    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'dragleave', (e) => {
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        const editBar = messageItem.querySelector('.message-edit-attachments-bar');
        if (editBar?.classList.contains('drag-over')) {
            const barRect = editBar.getBoundingClientRect();
            if (e.clientX <= barRect.left || e.clientX >= barRect.right || e.clientY <= barRect.top || e.clientY >= barRect.bottom) {
                editBar.classList.remove('drag-over');
            }
        }

        const mdContent = messageItem.querySelector('.md-content');
        if (!mdContent) return;

        const rect = mdContent.getBoundingClientRect();
        if (e.clientX <= rect.left || e.clientX >= rect.right || e.clientY <= rect.top || e.clientY >= rect.bottom) {
            mdContent.classList.remove('drag-over');
        }
    });

    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'drop', async (e) => {
        if (!carriesExternalFiles(e.dataTransfer)) return;
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        e.preventDefault();
        e.stopPropagation();
        messageItem.querySelector('.message-edit-attachments-bar')?.classList.remove('drag-over');
        const mdContent = messageItem.querySelector('.md-content');
        mdContent?.classList.remove('drag-over');

        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;

        // 编辑态：直接汇入当前楼层的草稿附件缓冲会话，保存时一并持久化
        if (typeof messageItem._vcpActiveEditAttachmentSink === 'function') {
            await messageItem._vcpActiveEditAttachmentSink(files, { altKey: Boolean(e.altKey) });
            return;
        }

        if (!mdContent) return;
        const messageId = messageItem.dataset.messageId;
        const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
        const liveMsg = history.find(m => m?.id === messageId) || messageItem._vcpMessageModel;
        if (isContextCheckpoint(liveMsg)) {
            mainRendererReferences.uiHelper?.showToastNotification?.('上下文压缩锚点不支持添加附件', 'warning');
            return;
        }
        const lockState = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(messageId);
        if (lockState?.locked) {
            mainRendererReferences.uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return;
        }

        const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
        const api = mainRendererReferences.electronAPI;
        const selectedItem = mainRendererReferences.currentSelectedItemRef?.get?.();
        const topicId = mainRendererReferences.currentTopicIdRef?.get?.();
        const canUseUnifiedPipeline = Boolean(
            typeof insertCmd === 'function'
            && selectedItem?.id
            && topicId
            && typeof api?.handleFileDrop === 'function'
        );

        if (canUseUnifiedPipeline) {
            const ownerDoc = messageItem.ownerDocument || document;
            const mountPendingPlaceholders = (descriptors) => {
                let hostContainer = findAttachmentsContainer(mdContent);
                let createdHost = false;
                if (!hostContainer) {
                    hostContainer = ownerDoc.createElement('div');
                    hostContainer.className = 'message-attachments';
                    mdContent.appendChild(hostContainer);
                    createdHost = true;
                }
                const nodes = (Array.isArray(descriptors) ? descriptors : []).map((desc) => {
                    const card = ownerDoc.createElement('div');
                    card.className = 'message-attachment-pending-card';
                    card.setAttribute('aria-busy', 'true');
                    const spinner = ownerDoc.createElement('span');
                    spinner.className = 'file-preview-spinner';
                    const label = ownerDoc.createElement('span');
                    label.textContent = desc?.name || '正在读取附件…';
                    card.append(spinner, label);
                    hostContainer.appendChild(card);
                    return card;
                });
                return () => {
                    nodes.forEach(n => n.remove());
                    if (createdHost && hostContainer.children.length === 0) {
                        hostContainer.remove();
                    }
                };
            };

            const outcome = await ingestDroppedFiles({
                files,
                altKey: Boolean(e.altKey),
                chatAPI: api,
                agentId: selectedItem.id,
                topicId,
                itemType: selectedItem.type || 'agent',
                doc: ownerDoc,
                onPendingStart: mountPendingPlaceholders,
                onItemError: err => mainRendererReferences.uiHelper?.showToastNotification?.(
                    `读取文件失败: ${err?.error || '未知错误'}`,
                    'error'
                ),
            });
            if (Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                await insertCmd(messageId, outcome.attachments, { preserveUid: false });
            }
            return;
        }

        if (mainRendererReferences.messageCommands?.processFilesData) {
            const processedFiles = await mainRendererReferences.messageCommands.processFilesData(files);
            const successfulFiles = processedFiles.filter(f => !f.error);
            if (successfulFiles.length > 0) {
                mainRendererReferences.messageCommands.addAttachmentsToMessage?.(messageId, successfulFiles);
            } else if (processedFiles.length > 0) {
                const firstError = processedFiles.find(f => f.error)?.error;
                mainRendererReferences.uiHelper?.showToastNotification?.(`读取文件失败: ${firstError}`, 'error');
            }
        } else {
            console.error('[MessageRenderer] chat manager file capability is unavailable.');
        }
    });
    return unregister;
}
