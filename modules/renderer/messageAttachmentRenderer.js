import { isContextCheckpoint } from '../chat/contextCompactionState.js';
import { getSharedAttachmentTransferCoordinator } from './attachmentTransferCoordinator.js';
import { currentAttachmentScope, isMessageBusy } from './messageInteraction.js';
import { TOOL_RESULT_HIDE_ICON, TOOL_RESULT_SHOW_ICON } from './messageInteraction.js';
import { ensureAttachmentClientEditUid, mountAttachmentSortable } from './attachmentSortable.js';
import { ingestPastedClipboard } from './attachmentIngestPipeline.js';
import { attachAttachmentPeek } from './attachmentPeek.js';

function getAttachmentFileVisualDescriptor(mainRendererReferences, name = '', type = '') {
    const resolver = mainRendererReferences.uiHelper?.resolveAttachmentFileVisual;
    if (typeof resolver === 'function') {
        return resolver(name, type);
    }
    return {
        kind: 'file',
        iconMarkup: `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
</svg>`
    };
}

const ATTACHMENT_HOLD_VISUAL_DELAY_MS = 180;
const ATTACHMENT_HOLD_DELETE_MS = 2000;
const ATTACHMENT_HOLD_RING_SVG = `<svg class="message-attachment-hold-ring" viewBox="0 0 28 28" aria-hidden="true"><circle class="hold-ring-track" cx="14" cy="14" r="12" /><circle class="hold-ring-progress" cx="14" cy="14" r="12" /></svg>`;

/** 附件区可能在气泡里，也可能是用户消息里挂在气泡前面的那一排（message-attachments--above）。 */
export function findAttachmentsContainer(contentDiv) {
    const inside = contentDiv?.querySelector?.(':scope > .message-attachments');
    if (inside) return inside;
    const before = contentDiv?.previousElementSibling;
    return before?.classList?.contains('message-attachments') ? before : null;
}

export function syncAttachmentVisibilityDom(wrapper, eyeBtn, targetHidden) {
    if (!wrapper) return;
    const hidden = targetHidden === true;
    wrapper.classList.toggle('is-hidden', hidden);
    wrapper.dataset.vcpAttachmentHidden = hidden ? 'true' : 'false';

    if (eyeBtn) {
        const title = hidden
            ? '当前已从上下文隐藏（左键恢复注入 · 右键或长按2秒移除）'
            : '当前已注入上下文（左键隐藏 · 右键或长按2秒移除）';
        eyeBtn.classList.toggle('is-hidden', hidden);
        eyeBtn.dataset.vcpHidden = hidden ? 'true' : 'false';
        eyeBtn.title = title;
        eyeBtn.setAttribute('aria-label', title);
        eyeBtn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
        const iconSlot = eyeBtn.querySelector('.message-attachment-eye-icon');
        if (iconSlot) {
            iconSlot.innerHTML = hidden ? TOOL_RESULT_HIDE_ICON : TOOL_RESULT_SHOW_ICON;
        }
    }

    let badge = wrapper.querySelector(':scope > .message-attachment-hidden-badge');
    if (hidden && !badge) {
        badge = wrapper.ownerDocument.createElement('span');
        badge.className = 'message-attachment-hidden-badge';
        badge.textContent = '已隐藏';
        badge.title = '此附件已从上下文隐藏，不会发送给AI（点击小眼睛可随时恢复）';
        wrapper.appendChild(badge);
    } else if (!hidden && badge) {
        badge.remove();
    }
}

const ATTACHMENT_DRAG_HANDLE_SVG = `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><circle cx="5.5" cy="3.5" r="1.3"/><circle cx="10.5" cy="3.5" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12.5" r="1.3"/><circle cx="10.5" cy="12.5" r="1.3"/></svg>`;

export function cleanupAttachmentResources(root) {
    if (!root) return;
    const release = node => {
        const cleanup = node._vcpAttachmentCleanup;
        if (typeof cleanup !== 'function') return;
        delete node._vcpAttachmentCleanup;
        try { cleanup.call(node); }
        catch (error) { console.warn('[MessageRenderer] attachment cleanup failed:', error); }
    };
    release(root);
    root.querySelectorAll('[data-vcp-attachment-cleanup], .message-attachment-wrapper *').forEach(release);
}

export async function renderAttachments(message, contentDiv, {
    mainRendererReferences, streamManager, surfaceId, offscreenWindow, imageHandler, recordKnownMessageHeight, computeMessageSourceSignature, applyKnownMessageHeight
}) {
    const { electronAPI } = mainRendererReferences;
    if (message.attachments && message.attachments.length > 0) {
        const ownerDocument = contentDiv?.ownerDocument || mainRendererReferences.document;
        if (!ownerDocument) throw new TypeError('MessageRenderer attachment projection requires an owning document');
        const attachmentsContainer = ownerDocument.createElement('div');
        attachmentsContainer.classList.add('message-attachments');
        attachmentsContainer.dataset.vcpAttachmentCleanup = 'true';

        const resolveLiveMessage = () => mainRendererReferences.currentChatHistoryRef?.get?.()?.find?.(m => m.id === message.id)
            || contentDiv?.closest?.('.message-item')?._vcpMessageModel
            || message;

        const isContainerSortingLocked = () => {
            const msgEl = attachmentsContainer.closest?.('.message-item');
            return isMessageBusy(msgEl, streamManager, message.id) || isContextCheckpoint(resolveLiveMessage());
        };

        message.attachments.forEach((att, index) => {
            const editUid = ensureAttachmentClientEditUid(att);
            const wrapper = ownerDocument.createElement('div');
            wrapper.classList.add('message-attachment-wrapper');
            wrapper.tabIndex = 0;
            wrapper.dataset.attachmentIndex = String(index);
            if (editUid) wrapper.dataset.clientEditUid = String(editUid);

            const getLiveIndex = () => {
                const parsed = Number.parseInt(wrapper.dataset.attachmentIndex, 10);
                return Number.isInteger(parsed) && parsed >= 0 ? parsed : index;
            };
            const getLiveAttachment = () => {
                const liveMsg = resolveLiveMessage();
                const list = Array.isArray(liveMsg?.attachments) ? liveMsg.attachments : [];
                if (editUid) {
                    const matched = list.find(item => (item?._clientEditUid || item?._fileManagerData?._clientEditUid) === editUid);
                    if (matched) return matched;
                }
                return list[getLiveIndex()] || att;
            };

            const isLiveRef = att.isLiveReference === true || att._fileManagerData?.isLiveReference === true;
            const liveSourcePath = att.sourcePath || att._fileManagerData?.sourcePath || '';
            const getCurrentScope = () => currentAttachmentScope(mainRendererReferences);

            let attachmentElement;
            let videoDragHandleBtn = null;
            if (att.type.startsWith('image/')) {
                attachmentElement = ownerDocument.createElement('img');
                attachmentElement.draggable = false;
                attachmentElement.src = att.src;
                attachmentElement.alt = `附件图片: ${att.name}`;
                attachmentElement.title = `点击预览或标注编辑: ${att.name}`;
                attachmentElement.classList.add('message-attachment-image-thumbnail');
                const releaseImageDims = imageHandler.prepareAttachmentImage?.(attachmentElement, att.src);
                const onImageClick = (e) => {
                    e.stopPropagation();
                    const liveAtt = getLiveAttachment();
                    const liveIdx = getLiveIndex();
                    const currentTheme = ownerDocument.body?.classList.contains('light-theme') ? 'light' : 'dark';
                    const editHelper = globalThis.VCPAttachmentEditHelper;
                    if (editHelper?.openImageAttachment) {
                        editHelper.openImageAttachment({
                            attachment: liveAtt,
                            targetKind: 'message',
                            messageId: message.id,
                            attachmentIndex: liveIdx,
                            scope: getCurrentScope(),
                            theme: currentTheme,
                            electronAPI,
                            uiHelper: mainRendererReferences.uiHelper,
                            doc: ownerDocument,
                        });
                        return;
                    }
                    electronAPI.openImageViewer({ src: liveAtt.src || att.src, title: liveAtt.name || att.name, theme: currentTheme });
                };
                const onImageContextMenu = (e) => {
                    e.preventDefault(); e.stopPropagation();
                    const liveAtt = getLiveAttachment();
                    electronAPI.showImageContextMenu(liveAtt.src || att.src);
                };
                attachmentElement.addEventListener('click', onImageClick);
                attachmentElement.addEventListener('contextmenu', onImageContextMenu);
                attachmentElement._vcpAttachmentCleanup = () => {
                    releaseImageDims?.();
                    attachmentElement.removeEventListener('click', onImageClick);
                    attachmentElement.removeEventListener('contextmenu', onImageContextMenu);
                };
            } else if (att.type.startsWith('audio/')) {
                attachmentElement = ownerDocument.createElement('audio');
                attachmentElement.src = att.src;
                attachmentElement.controls = true;
                attachmentElement.dataset.audioTitle = att.name || '音频附件';
            } else if (att.type.startsWith('video/')) {
                wrapper.classList.add('message-attachment-wrapper--video');
                attachmentElement = ownerDocument.createElement('video');
                attachmentElement.src = att.src;
                attachmentElement.controls = true;
                attachmentElement.style.maxWidth = '300px';
                videoDragHandleBtn = ownerDocument.createElement('button');
                videoDragHandleBtn.type = 'button';
                videoDragHandleBtn.className = 'message-attachment-drag-handle';
                videoDragHandleBtn.title = '按住拖动调整附件顺序';
                videoDragHandleBtn.setAttribute('aria-label', '拖动调整视频附件顺序');
                videoDragHandleBtn.innerHTML = ATTACHMENT_DRAG_HANDLE_SVG;
            } else {
                attachmentElement = ownerDocument.createElement('a');
                attachmentElement.draggable = false;
                attachmentElement.href = att.src;
                const fileVisual = getAttachmentFileVisualDescriptor(mainRendererReferences, att.name, att.type);
                const isPythonAttachment = /\.py$/i.test((att.name || '').trim())
                    || (() => {
                        try {
                            return /\.py$/i.test(decodeURIComponent(new URL(att.src).pathname));
                        } catch (error) {
                            return false;
                        }
                    })();
                attachmentElement.classList.add('message-attachment-file', `message-attachment-file--${fileVisual.kind}`);
                attachmentElement.title = isLiveRef
                    ? `点击编辑实时源文件: ${liveSourcePath || att.name}`
                    : (isPythonAttachment
                        ? `安全文本编辑器打开（不会执行）: ${att.name}`
                        : `点击打开或编辑附件: ${att.name}`);
                const onFileClick = async (e) => {
                    e.preventDefault();
                    // 阻止聊天区的全局链接委托再次按系统文件关联打开同一个附件。
                    // 对 .py/.bat/.ps1/.js 等可执行脚本而言，二次打开可能触发脚本执行。
                    e.stopPropagation();

                    const liveAtt = getLiveAttachment();
                    const liveIdx = getLiveIndex();
                    const liveSrc = liveAtt.src || att.src;

                    const editHelper = globalThis.VCPAttachmentEditHelper;
                    if (editHelper?.openFileAttachment) {
                        await editHelper.openFileAttachment({
                            attachment: liveAtt,
                            targetKind: 'message',
                            messageId: message.id,
                            attachmentIndex: liveIdx,
                            scope: getCurrentScope(),
                            electronAPI,
                            uiHelper: mainRendererReferences.uiHelper,
                            doc: ownerDocument,
                            onReplaceAttachment: async (updatedFileData) => {
                                await mainRendererReferences.messageCommands.replaceAttachmentInMessage?.(
                                    message.id,
                                    {
                                        clientEditUid: editUid || liveAtt._clientEditUid || liveAtt._fileManagerData?._clientEditUid,
                                        attachmentId: liveAtt.id || liveAtt._fileManagerData?.id,
                                        src: liveSrc,
                                        attachmentIndex: getLiveIndex(),
                                    },
                                    updatedFileData
                                );
                            },
                        });
                        return;
                    }

                    if (!liveSrc.startsWith('file://')) {
                        console.warn("Cannot open local file attachment", liveSrc);
                        return;
                    }

                    if (isPythonAttachment) {
                        try {
                            const result = await electronAPI.openPythonAttachmentInTextEditor?.(liveSrc);
                            if (!result?.success) {
                                const errorMessage = result?.error || '安全文本编辑器接口不可用';
                                console.error('[MessageRenderer] Failed to open Python attachment safely:', errorMessage);
                                mainRendererReferences.uiHelper?.showToastNotification?.(`无法用记事本打开 Python 附件: ${errorMessage}`, 'error');
                            }
                        } catch (error) {
                            console.error('[MessageRenderer] Failed to open Python attachment safely:', error);
                            mainRendererReferences.uiHelper?.showToastNotification?.(`无法用记事本打开 Python 附件: ${error.message}`, 'error');
                        }
                    } else if (electronAPI.sendOpenExternalLink) {
                        electronAPI.sendOpenExternalLink(liveSrc);
                    }
                };
                attachmentElement.addEventListener('click', onFileClick);
                attachmentElement._vcpAttachmentCleanup = () => attachmentElement.removeEventListener('click', onFileClick);
                const iconSpan = ownerDocument.createElement('span');
                iconSpan.className = 'message-attachment-file-icon';
                iconSpan.innerHTML = fileVisual.iconMarkup;
                const liveBadgeEl = mainRendererReferences.uiHelper?.createLiveReferenceBadgeElement?.(ownerDocument, att);
                if (liveBadgeEl) {
                    iconSpan.appendChild(liveBadgeEl);
                    const badgeKind = liveBadgeEl.dataset?.liveRefKind || liveBadgeEl.dataset?.badgeKind;
                    if (badgeKind) {
                        wrapper.dataset.liveRef = badgeKind;
                    }
                }
                const nameSpan = ownerDocument.createElement('span');
                nameSpan.className = 'message-attachment-file-name';
                let displayName = att.name;
                const pdfMeta = att.pdfMeta || att._fileManagerData?.pdfMeta;
                const isPdf = fileVisual.kind === 'pdf' || /\.pdf$/i.test(att.name || '');
                const hasImageFrames = (Array.isArray(att.imageFrames) && att.imageFrames.length > 0)
                    || (Array.isArray(att._fileManagerData?.imageFrames) && att._fileManagerData.imageFrames.length > 0);
                const isScannedPdf = isPdf && (pdfMeta?.isScanned === true || hasImageFrames);

                if (isScannedPdf) {
                    const pages = pdfMeta?.totalPages || att.imageFrames?.length || att._fileManagerData?.imageFrames?.length;
                    displayName += pages ? ` [扫描件·${pages}页]` : ` [扫描件]`;
                    attachmentElement.title = `点击打开或编辑文件: ${att.name} (扫描版·已提供多模态图像)`;
                } else if (isPdf && pdfMeta?.totalPages) {
                    displayName += ` [${pdfMeta.totalPages}页]`;
                }
                nameSpan.textContent = displayName;
                attachmentElement.appendChild(iconSpan);
                attachmentElement.appendChild(nameSpan);
            }
            if (attachmentElement) {
                wrapper.appendChild(attachmentElement);
                if (videoDragHandleBtn && message.attachments.length >= 1) {
                    wrapper.appendChild(videoDragHandleBtn);
                }
                // 添加小眼睛显隐按钮（左键切换上下文显隐，右键直删，左键长按 2 秒蓄力删除）
                const eyeBtn = ownerDocument.createElement('button');
                eyeBtn.type = 'button';
                eyeBtn.className = 'message-attachment-eye-btn';
                const eyeIconSpan = ownerDocument.createElement('span');
                eyeIconSpan.className = 'message-attachment-eye-icon';
                eyeBtn.appendChild(eyeIconSpan);
                eyeBtn.insertAdjacentHTML('beforeend', ATTACHMENT_HOLD_RING_SVG);

                syncAttachmentVisibilityDom(wrapper, eyeBtn, att.hiddenInContext === true);

                let visualTimer = null;
                let deleteTimer = null;
                let holdEngaged = false;
                let suppressNextClick = false;
                let toggleBusy = false;

                const clearHoldTimers = () => {
                    if (visualTimer !== null) {
                        clearTimeout(visualTimer);
                        visualTimer = null;
                    }
                    if (deleteTimer !== null) {
                        clearTimeout(deleteTimer);
                        deleteTimer = null;
                    }
                    eyeBtn.classList.remove('is-charging');
                };

                const triggerDelete = () => {
                    if (isContainerSortingLocked()) {
                        mainRendererReferences.uiHelper?.showToastNotification?.('消息正在生成或编辑中，暂时无法移除附件', 'warning');
                        return;
                    }
                    mainRendererReferences.messageCommands.removeAttachmentFromMessage?.(message.id, getLiveIndex(), editUid);
                };

                const onPointerDown = (e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    clearHoldTimers();
                    holdEngaged = false;
                    suppressNextClick = false;

                    visualTimer = setTimeout(() => {
                        visualTimer = null;
                        holdEngaged = true;
                        eyeBtn.classList.add('is-charging');
                    }, ATTACHMENT_HOLD_VISUAL_DELAY_MS);

                    deleteTimer = setTimeout(() => {
                        deleteTimer = null;
                        suppressNextClick = true;
                        holdEngaged = false;
                        eyeBtn.classList.remove('is-charging');
                        triggerDelete();
                    }, ATTACHMENT_HOLD_DELETE_MS);
                };

                const onPointerCancelOrUp = (e) => {
                    if (e?.type === 'pointerup' && e.button !== 0) return;
                    if (holdEngaged) {
                        suppressNextClick = true;
                    }
                    holdEngaged = false;
                    clearHoldTimers();
                };

                const onEyeClick = async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (suppressNextClick) {
                        suppressNextClick = false;
                        return;
                    }
                    if (toggleBusy) return;
                    if (isContainerSortingLocked()) {
                        mainRendererReferences.uiHelper?.showToastNotification?.('消息正在生成中，暂时无法修改附件显隐状态', 'warning');
                        return;
                    }
                    const toggleCmd = mainRendererReferences.messageCommands.toggleAttachmentVisibilityInMessage;
                    if (typeof toggleCmd !== 'function') {
                        mainRendererReferences.uiHelper?.showToastNotification?.('当前视图不支持修改附件显隐状态', 'warning');
                        return;
                    }
                    toggleBusy = true;
                    const currentlyHidden = eyeBtn.dataset.vcpHidden === 'true';
                    const nextHidden = !currentlyHidden;
                    try {
                        const result = await toggleCmd(message.id, getLiveIndex(), nextHidden, editUid);
                        if (result?.success) {
                            syncAttachmentVisibilityDom(wrapper, eyeBtn, result.hiddenInContext === true);
                        }
                    } finally {
                        toggleBusy = false;
                    }
                };

                const onEyeContextMenu = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    clearHoldTimers();
                    holdEngaged = false;
                    suppressNextClick = false;
                    triggerDelete();
                };

                eyeBtn.addEventListener('pointerdown', onPointerDown);
                eyeBtn.addEventListener('pointerup', onPointerCancelOrUp);
                eyeBtn.addEventListener('pointerleave', onPointerCancelOrUp);
                eyeBtn.addEventListener('pointercancel', onPointerCancelOrUp);
                eyeBtn.addEventListener('click', onEyeClick);
                eyeBtn.addEventListener('contextmenu', onEyeContextMenu);
                eyeBtn._vcpAttachmentCleanup = () => {
                    clearHoldTimers();
                    eyeBtn.removeEventListener('pointerdown', onPointerDown);
                    eyeBtn.removeEventListener('pointerup', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('pointerleave', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('pointercancel', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('click', onEyeClick);
                    eyeBtn.removeEventListener('contextmenu', onEyeContextMenu);
                };
                wrapper.appendChild(eyeBtn);
                attachmentsContainer.appendChild(wrapper);
            }
        });

        const reorderCmd = mainRendererReferences.messageCommands?.reorderAttachmentsInMessage;
        const canCrossTransfer = Boolean(
            message?.role === 'user'
            && (typeof mainRendererReferences.messageCommands?.insertAttachmentsToMessage === 'function'
                || typeof mainRendererReferences.messageCommands?.removeAttachmentFromMessage === 'function')
        );

        const onAttachmentContainerPaste = async (pasteEvent) => {
            if (message?.role !== 'user') return;
            if (isContainerSortingLocked() || mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(message.id)?.locked) {
                return;
            }
            const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
            if (typeof insertCmd !== 'function') return;
            const focusedWrapper = pasteEvent.target?.closest?.('.message-attachment-wrapper');
            if (!focusedWrapper || !attachmentsContainer.contains(focusedWrapper)) return;
            const scopeItem = mainRendererReferences.currentSelectedItemRef?.get?.();
            const scopeTopicId = mainRendererReferences.currentTopicIdRef?.get?.();
            if (!scopeItem?.id || !scopeTopicId || !pasteEvent.clipboardData) return;
            const clipItems = Array.from(pasteEvent.clipboardData.items || []);
            const hasClipFile = clipItems.some(item => item && item.kind === 'file');
            const clipPlainText = !hasClipFile && typeof pasteEvent.clipboardData.getData === 'function'
                ? (pasteEvent.clipboardData.getData('text/plain') || '')
                : '';
            if (!hasClipFile && clipPlainText.trim().length === 0) return;
            pasteEvent.preventDefault();
            pasteEvent.stopPropagation();
            const outcome = await ingestPastedClipboard({
                clipboardData: pasteEvent.clipboardData,
                contextMode: 'explicit-attachment',
                chatAPI: electronAPI,
                agentId: scopeItem.id,
                topicId: scopeTopicId,
                onItemError: err => mainRendererReferences.uiHelper?.showToastNotification?.(
                    err?.error || '粘贴附件失败',
                    'error'
                ),
            });
            if (!outcome?.intercepted) return;
            if (Array.isArray(outcome.attachments) && outcome.attachments.length > 0) {
                const parsedIdx = Number.parseInt(focusedWrapper.dataset.attachmentIndex, 10);
                const insertIndex = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx + 1 : null;
                await insertCmd(message.id, outcome.attachments, {
                    insertIndex,
                    preserveUid: false,
                });
            }
        };
        attachmentsContainer.addEventListener('paste', onAttachmentContainerPaste);

        let sortableHandle = null;
        if ((message.attachments.length >= 2 && typeof reorderCmd === 'function')
            || (message.attachments.length >= 1 && canCrossTransfer)) {
            const transferCoordinator = canCrossTransfer ? getSharedAttachmentTransferCoordinator() : null;
            const transferEndpoint = canCrossTransfer ? {
                endpointKey: `${surfaceId}:msg:${message.id}`,
                surface: surfaceId,
                kind: 'message',
                messageId: message.id,
                getScope: () => currentAttachmentScope(mainRendererReferences),
                getAttachment: (srcIdx, srcUid) => {
                    const liveMsg = resolveLiveMessage();
                    const list = Array.isArray(liveMsg?.attachments) ? liveMsg.attachments : [];
                    if (srcUid) {
                        const byUid = list.find(item => (item?._clientEditUid || item?._fileManagerData?._clientEditUid) === srcUid);
                        if (byUid) return byUid;
                    }
                    return list[srcIdx] || message.attachments[srcIdx] || null;
                },
                canRemoveSource: () => !isContainerSortingLocked()
                    && !mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(message.id)?.locked
                    && typeof mainRendererReferences.messageCommands?.removeAttachmentFromMessage === 'function',
                removeSource: async ({ sourceIndex, sourceUid }) => {
                    const removeCmd = mainRendererReferences.messageCommands?.removeAttachmentFromMessage;
                    if (typeof removeCmd !== 'function') return false;
                    const res = await removeCmd(message.id, sourceIndex, sourceUid);
                    return res?.success !== false;
                },
                onCrossDragActiveChange: (active) => {
                    offscreenWindow?.setEvictionDeferred?.(active);
                },
            } : null;

            sortableHandle = mountAttachmentSortable({
                container: attachmentsContainer,
                itemSelector: '.message-attachment-wrapper',
                ignoreSelector: '.message-attachment-eye-btn, .message-attachment-remove-btn, .vcp-audio-button, .vcp-audio-range, .vcp-audio-download',
                shouldFilter: (_event, itemEl, rawTarget) => {
                    if (itemEl?.classList?.contains('message-attachment-wrapper--video')) {
                        return !rawTarget?.closest?.('.message-attachment-drag-handle');
                    }
                    return false;
                },
                isLocked: isContainerSortingLocked,
                electronAPI,
                transferCoordinator,
                transferEndpoint,
                onDragStateChange: (isSorting) => {
                    const msgEl = attachmentsContainer.closest?.('.message-item');
                    if (!msgEl) return;
                    if (isSorting) {
                        msgEl.dataset.vcpAttachmentSorting = 'true';
                    } else {
                        delete msgEl.dataset.vcpAttachmentSorting;
                    }
                },
                onReorder: async ({ fromIndex, toIndex, orderedUids }) => {
                    if (typeof reorderCmd !== 'function') return false;
                    const result = await reorderCmd(message.id, { fromIndex, toIndex, orderedUids });
                    if (!result || result.success === false) {
                        if (result?.error) {
                            mainRendererReferences.uiHelper?.showToastNotification?.(`调整附件顺序失败: ${result.error}`, 'error');
                        }
                        return false;
                    }
                    const msgEl = attachmentsContainer.closest?.('.message-item');
                    const updatedMsg = result.message || resolveLiveMessage();
                    if (msgEl && updatedMsg) {
                        msgEl._vcpMessageModel = updatedMsg;
                        const shellHeight = msgEl.offsetHeight;
                        const contentHeight = contentDiv.offsetHeight;
                        if (shellHeight > 0) {
                            msgEl.dataset.vcpMeasuredHeight = String(shellHeight);
                            recordKnownMessageHeight(msgEl, {
                                shellHeight,
                                contentHeight: contentHeight > 0 ? contentHeight : null,
                                signature: computeMessageSourceSignature(updatedMsg),
                            });
                            applyKnownMessageHeight(msgEl, updatedMsg, mainRendererReferences.chatMessagesDiv);
                        }
                    }
                    return true;
                },
            });
        }
        attachmentsContainer._vcpAttachmentCleanup = () => {
            attachmentsContainer.removeEventListener('paste', onAttachmentContainerPaste);
            sortableHandle?.destroy();
        };

        // 用户消息的附件放在气泡上方，悬停小图时显示大图（attachmentPeek.js）。
        const bubbleWrapper = contentDiv.parentElement;
        if (message?.role === 'user' && bubbleWrapper?.classList?.contains('details-and-bubble-wrapper')) {
            attachmentsContainer.classList.add('message-attachments--above');
            bubbleWrapper.insertBefore(attachmentsContainer, contentDiv);
            attachAttachmentPeek(attachmentsContainer);
        } else {
            contentDiv.appendChild(attachmentsContainer);
        }
    }
}
