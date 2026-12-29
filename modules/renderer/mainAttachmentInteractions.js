import { getSharedAttachmentTransferCoordinator } from './attachmentTransferCoordinator.js';
import { cloneAttachmentForCopy, toComposerAttachment } from './attachmentSortable.js';

export function mountAttachmentInteractions({
    currentSelectedItemRef, currentTopicIdRef, mainChatAttachmentOwner,
    chatManager, uiHelperFunctions, chatAPI, chatInputCard,
    attachmentPreviewArea, attachFileBtn, ownedRendererSubscriptions
}) {
    if (window.VCPAttachmentEditHelper) {
        const unregisterMainActiveTopic = window.VCPAttachmentEditHelper.registerActiveTopicsProvider(() => {
            const selected = currentSelectedItemRef.get();
            const topicId = currentTopicIdRef.get();
            if (!selected?.id || !topicId) return null;
            return { itemType: selected.type || 'agent', itemId: selected.id, topicId };
        });
        const unsubscribeMainAttachmentCommit = window.VCPAttachmentEditHelper.subscribeEditCommitted(async (eventPayload) => {
            if (!eventPayload?.updatedAttachment) return;
            const {
                mode,
                oldHash,
                target = {},
                updatedAttachment,
                persistedInMain = false,
                reboundCount = 0,
                orphanedTarget = false,
                touchedScopes = [],
                backgroundStats,
            } = eventPayload;
            const selected = currentSelectedItemRef.get();
            const topicId = currentTopicIdRef.get();
            const scopeMatchesMain = Boolean(
                selected?.id && topicId
                && (!target.scope?.itemId || target.scope.itemId === selected.id)
                && (!target.scope?.topicId || target.scope.topicId === topicId)
                && (!target.scope?.itemType || target.scope.itemType === (selected.type || 'agent'))
            );
            const currentScopeTouched = Boolean(
                selected?.id && topicId && Array.isArray(touchedScopes) && touchedScopes.some(s =>
                    s?.itemId === selected.id && s?.topicId === topicId && (!s.itemType || s.itemType === (selected.type || 'agent'))
                )
            );

            if (persistedInMain) {
                let pendingUpdated = 0;
                if (mode === 'cow-cascade' && oldHash) {
                    pendingUpdated = mainChatAttachmentOwner.replaceByHash(oldHash, updatedAttachment);
                }
                if (currentScopeTouched || (mode !== 'cow-cascade' && scopeMatchesMain && reboundCount > 0)) {
                    await chatManager?.syncHistoryFromFile?.(selected.id, selected.type, topicId);
                }
                if (mode === 'cow-cascade') {
                    const totalTopics = Math.max(backgroundStats?.updatedTopics || 0, touchedScopes.length);
                    const totalAtts = (reboundCount || backgroundStats?.updatedAttachments || 0) + pendingUpdated;
                    if (totalAtts > 0) {
                        uiHelperFunctions?.showToastNotification?.(
                            `已保存「${updatedAttachment.name}」并联动刷新 ${Math.max(1, totalTopics)} 个话题共 ${totalAtts} 处附件`,
                            'success'
                        );
                    } else {
                        uiHelperFunctions?.showToastNotification?.(
                            `已保存「${updatedAttachment.name}」至本地附件库，原关联消息均已移除未绑定到对话`,
                            'info'
                        );
                    }
                    return;
                }
                if (reboundCount > 0) {
                    uiHelperFunctions?.showToastNotification?.(`附件「${updatedAttachment.name}」已保存并刷新上下文提取文本`, 'success');
                } else if (orphanedTarget) {
                    if (target?.clientEditUid && mainChatAttachmentOwner.replaceByTarget({ clientEditUid: target.clientEditUid }, updatedAttachment)) {
                        uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                        return;
                    }
                    uiHelperFunctions?.showToastNotification?.(
                        `已保存「${updatedAttachment.name}」至本地附件库，因原消息已移除未绑定到对话`,
                        'info'
                    );
                }
                return;
            }

            if (mode === 'cow-cascade' && oldHash) {
                const pendingUpdated = mainChatAttachmentOwner.replaceByHash(oldHash, updatedAttachment);
                const activeRes = await chatManager?.cascadeRebindHashInCurrentHistory?.(oldHash, updatedAttachment)
                    || { updatedMessages: 0, updatedAttachments: 0 };
                const totalTopics = (backgroundStats?.updatedTopics || 0) + (activeRes.updatedAttachments > 0 ? 1 : 0);
                const totalAtts = (backgroundStats?.updatedAttachments || 0) + (activeRes.updatedAttachments || 0) + pendingUpdated;
                if (totalAtts > 0) {
                    uiHelperFunctions?.showToastNotification?.(
                        `已保存「${updatedAttachment.name}」并联动刷新 ${Math.max(1, totalTopics)} 个话题共 ${totalAtts} 处附件`,
                        'success'
                    );
                }
                return;
            }

            if (target.targetKind === 'composer') {
                const replacedPending = mainChatAttachmentOwner.replaceByTarget(target, updatedAttachment);
                if (replacedPending) {
                    uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                    return;
                }
                // 若用户在编辑中途已将消息发送，按 _clientEditUid 无缝续接更新到已发送楼层
                if (scopeMatchesMain && (target.clientEditUid || target.src)) {
                    const followRes = await chatManager?.replaceAttachmentInMessage?.(null, target, updatedAttachment);
                    if (followRes?.success) {
                        uiHelperFunctions?.showToastNotification?.(`已发送附件「${updatedAttachment.name}」已保存并更新上下文`, 'success');
                        return;
                    }
                }
                uiHelperFunctions?.showToastNotification?.(
                    `已保存「${updatedAttachment.name}」至本地附件库，因原暂存或消息已移除未绑定到对话`,
                    'info'
                );
                return;
            }

            if (target.targetKind === 'message' && scopeMatchesMain) {
                const res = await chatManager?.replaceAttachmentInMessage?.(target.messageId, target, updatedAttachment);
                if (res?.success) {
                    uiHelperFunctions?.showToastNotification?.(`附件「${updatedAttachment.name}」已保存并刷新上下文提取文本`, 'success');
                } else if (target.clientEditUid && mainChatAttachmentOwner.replaceByTarget({ clientEditUid: target.clientEditUid }, updatedAttachment)) {
                    uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                } else {
                    uiHelperFunctions?.showToastNotification?.(
                        `已保存「${updatedAttachment.name}」至本地附件库，因原消息已移除未绑定到对话`,
                        'info'
                    );
                }
            }
        }, chatAPI);
        const unregisterMainComposerDropZone = getSharedAttachmentTransferCoordinator().registerDropZone({
            resolveHit(hitEl, { clientX, clientY } = {}) {
                if (!chatInputCard || !hitEl) return null;
                const directHit = chatInputCard.contains(hitEl) || Boolean(attachmentPreviewArea?.contains?.(hitEl));
                let nearHit = false;
                if (!directHit && Number.isFinite(clientX) && Number.isFinite(clientY)) {
                    const hostArea = chatInputCard.parentElement;
                    if (hostArea?.contains?.(hitEl)) {
                        const rect = chatInputCard.getBoundingClientRect?.();
                        if (rect && (rect.width > 0 || rect.height > 0)) {
                            nearHit = clientX >= rect.left - 24
                                && clientX <= rect.right + 24
                                && clientY >= rect.top - 18
                                && clientY <= rect.bottom + 18;
                        }
                    }
                }
                if (!directHit && !nearHit) return null;
                const selected = currentSelectedItemRef.get();
                const topicId = currentTopicIdRef.get();
                const missingScope = !selected?.id || !topicId;
                const btnLocked = Boolean(attachFileBtn?.disabled);
                const locked = missingScope || btnLocked;
                return {
                    endpointKey: 'main-composer',
                    surface: 'main',
                    kind: 'composer',
                    scope: {
                        itemType: selected?.type || 'agent',
                        itemId: selected?.id || null,
                        topicId: topicId || null,
                    },
                    highlightElement: chatInputCard,
                    itemsContainer: attachmentPreviewArea,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    locked,
                    lockReason: missingScope ? '请先选择一个会话话题再投递附件' : (btnLocked ? '当前输入区暂不可变更附件' : ''),
                    onBlockedToast: msg => uiHelperFunctions?.showToastNotification?.(msg, 'warning'),
                    onErrorToast: msg => uiHelperFunctions?.showToastNotification?.(msg, 'error'),
                    async acceptTransfer({ mode: transferMode, attachment, sourceIndex, sourceUid, sourceEndpoint, insertIndex }) {
                        const nextEntry = transferMode === 'copy'
                            ? cloneAttachmentForCopy(attachment, { targetShape: 'composer' })
                            : toComposerAttachment(attachment, { preserveUid: true });
                        if (!nextEntry) return false;
                        const inserted = mainChatAttachmentOwner.insertAt(insertIndex, [nextEntry]);
                        if (!inserted) return false;
                        if (transferMode === 'move' && typeof sourceEndpoint?.removeSource === 'function') {
                            const removed = await sourceEndpoint.removeSource({ sourceIndex, sourceUid });
                            if (removed === false) {
                                mainChatAttachmentOwner.removeByUidOrIndex(-1, nextEntry._clientEditUid);
                                return false;
                            }
                        }
                        return true;
                    },
                };
            },
        });
        ownedRendererSubscriptions.add({
            dispose() {
                unregisterMainComposerDropZone?.();
                unregisterMainActiveTopic?.();
                unsubscribeMainAttachmentCommit?.();
            },
        });
    }
}
