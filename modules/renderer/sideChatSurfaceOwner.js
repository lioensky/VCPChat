/* sideChatSurfaceOwner.js
 * Surface owner for Workspace Side Chat: an independent conversation on a child topic,
 * with selection references and lifecycle disposal. Replies, queueing and saving belong to
 * the chat core (side-chat/core-session.js); this file only submits intent and shows the view.
 */
'use strict';

import { escapeHtmlValue as escapeHtml } from '../ui-system/text-escape.js';
import { createSideChatShell } from './side-chat/shell.js';
import { createSideChatComposerState } from './side-chat/composer-state.js';
import { createSideChatScrolling } from './side-chat/scrolling.js';
import { createSideChatMessageActions } from './side-chat/message-actions.js';
import { createSideChatMessageEditor } from './side-chat/message-edit.js';
import { createSideChatReferences } from './side-chat/references.js';
import { createSideChatPersistence } from './side-chat/persistence.js';
import { createSideChatModelPicker } from './side-chat/model-picker.js';
import { createSideChatAttachments } from './side-chat/attachments.js';
import { createSideChatDraftCache } from './side-chat/draft-cache.js';
import { createSideChatDraftStore } from './side-chat/draft-store.js';
import { createSideChatBranchRail } from './side-chat/branch-rail.js';
import { buildBranchNote } from './side-chat/note-exporter.js';
import { ingestPickedFiles, ingestSystemClipboardAsAttachment } from './attachmentIngestPipeline.js';
import { createChatSurface } from '../chat/chatSurface.js';
import { createSideChatCoreSession } from './side-chat/core-session.js';
import { unconfirmedSubmits } from './unconfirmedSubmits.js';
import { createOutgoingUserMessage, toComposerAttachments } from '../chat/outgoingUserMessage.js';
import { createChatHistoryMutationAuthority } from '../chat/chatHistoryMutationAuthority.js';
import { validateReferenceList } from '../ui-system/side-pane/selection-reference.js';
import '../shared/brace-path-mentions.js';
import '../shared/oversize-file-modal.js';
import '../shared/source-link-helper.js';

/**
 * Mounts a full interactive side-chat surface into container.
 * @param {HTMLElement} container
 * @param {Object} options
 * @param {Object} options.descriptor - SideChatDescriptor
 * @param {Object} options.chatCapabilities - Shared chat capabilities
 * @param {Object} [options.scope] - LifecycleScope
 * @param {Function} [options.onStatusChange]
 * @returns {Promise<Object>} TabHandle
 */
export async function mountSideChatSurface(container, {
    descriptor,
    chatCapabilities,
    scope = null,
    onStatusChange = null,
    draftStore = null,
    visible = true
} = {}) {
    if (!container || !container.ownerDocument) {
        throw new TypeError('mountSideChatSurface requires a valid container element');
    }
    if (!descriptor) {
        throw new TypeError('mountSideChatSurface requires a descriptor');
    }

    const doc = container.ownerDocument;
    const composerDrafts = draftStore || createSideChatDraftStore({ getStorage: () => doc.defaultView?.localStorage });
    const storedInput = composerDrafts.read(descriptor).input;
    if (storedInput) descriptor = { ...descriptor, ...storedInput };
    const repository = chatCapabilities?.repository;
    const createRenderer = chatCapabilities?.createRenderer;
    const coreApi = chatCapabilities?.electronAPI;
    // 挂在这次挂载的 view scope 下：view 被释放时，整个对话面板跟着拆（见下方 ownTeardown）
    const childScope = scope?.active !== false && typeof scope?.child === 'function'
        ? scope.child(`side-chat-${descriptor.id}`)
        : null;
    // 拆卸只跑一次：handle.dispose 和 scope 释放谁先到都走同一份
    function ownTeardown(teardown) {
        let pending = null;
        // 同步部分立刻执行（比如先存输入框），和原来直接调 dispose 的时序一致
        const run = () => (pending ||= (async () => teardown())());
        // 挂载途中 scope 已被释放时不再登记，控制器随后会直接调 handle.dispose
        if (childScope?.active) childScope.own(run, 'side-chat-surface');
        return async (reason) => {
            await run();
            await childScope?.dispose?.(reason);
        };
    }

    // Resolve agent config from descriptor or capability or fallback
    const agentConfig = descriptor.child?.config
        || descriptor.parent?.config
        || (typeof chatCapabilities?.resolveAgentConfig === 'function'
            ? await chatCapabilities.resolveAgentConfig(descriptor.child?.itemId)
            : null)
        || { streamOutput: true };

    const clonedConfig = agentConfig ? structuredClone(agentConfig) : {};
    let currentModel = descriptor.model || clonedConfig?.model || '';
    clonedConfig.model = currentModel;

    const selectedItem = {
        id: descriptor.child.itemId,
        type: 'agent',
        name: descriptor.parent.name,
        avatarUrl: descriptor.parent.avatar,
        config: clonedConfig,
        model: currentModel,
        systemPrompt: clonedConfig?.systemPrompt,
        streamOutput: clonedConfig?.streamOutput
    };

    // Shell template: the composer mirrors the main chat input card (textarea, then one actions row
    // with a ghost model select on the right and the round send button), nothing else.
    const shellOwner = createSideChatShell({
        currentModel,
        container,
        descriptor,
        escapeHtml
    });
    const { root, branchRailSlot, pedigreeBridge: pedigreeBridgeSlot, form, textarea, sendBtn, stopBtn, statusText, referenceList, modelPickerBtn, modelPopover, modelNameSpan, attachBtn, emoticonBtn, attachmentPreview } = shellOwner;
    textarea.value = descriptor.draft || '';

    let currentDescriptor = {
        ...descriptor,
        model: currentModel
    };

    // 父快照：来源话题的历史，首条消息发送前会重新截取
    let snapshotMessages = Array.isArray(descriptor.parentSnapshot) ? [...descriptor.parentSnapshot] : [];




    let isDisposed = false;
    let isHistoryLoaded = false;
    let isDeletingMessage = false;
    let isSavingMessageEdit = false;
    const pendingHistoryWrites = new Set();
    // 子话题的历史由聊天核心写，回复随时可能存进去。这里不交窗口手里的整份历史（它可能是旧的，
    // 整份替换会删掉核心刚存下的回复）：每次在刚读到的最新历史上按消息标识改，并带着读到的那一份作基线提交；
    // 读与写之间核心写过文件就以冲突拒绝，重读重算（transform 只按标识改，可以重放）。
    const HISTORY_MUTATE_ATTEMPTS = 3;
    let historyAuthority = null;
    function mutateOwnedHistory(transform) {
        if (isDisposed) return Promise.reject(new Error('SIDE_CHAT_DISPOSED'));
        historyAuthority ||= createChatHistoryMutationAuthority({ repository });
        const scope = { itemId: descriptor.child.itemId, itemType: 'agent', topicId: descriptor.child.topicId, category: 'side-chat' };
        const pending = (async () => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return (await historyAuthority.mutate(scope, transform)).result || { success: true };
                } catch (error) {
                    if (error?.code !== 'HISTORY_CONFLICT' || attempt >= HISTORY_MUTATE_ATTEMPTS) throw error;
                }
            }
        })();
        pendingHistoryWrites.add(pending);
        pending.then(() => pendingHistoryWrites.delete(pending), () => pendingHistoryWrites.delete(pending));
        return pending;
    }
    // 一次提交（发送或重新回复）交给核心、等它确认收下的这段时间
    let isSubmitting = false;
    let isStopping = false;
    let isComposing = false;
    let submitInteractiveContent = null;
    let coreSession = null;
    // 渲染器和会话在聊天能力就绪后才创建；右键菜单通过这里取用
    let liveRenderer = null;
    let liveConversation = null;
    let liveRegenerate = null;
    const references = []; // { id, text, sourceMessageId }
    for (const ref of descriptor.references || []) {
        if (validateReferenceList(references, ref).ok) references.push(ref);
    }

    const store = Object.freeze({
        get currentModel() { return currentModel; },
        set currentModel(value) { currentModel = value; },
        get currentDescriptor() { return currentDescriptor; },
        set currentDescriptor(value) { currentDescriptor = value; },
        get snapshotMessages() { return snapshotMessages; },
        set snapshotMessages(value) { snapshotMessages = value; },
        get isDisposed() { return isDisposed; },
        set isDisposed(value) { isDisposed = value; },
        get isHistoryLoaded() { return isHistoryLoaded; },
        set isHistoryLoaded(value) { isHistoryLoaded = value; },
        get isDeletingMessage() { return isDeletingMessage; },
        get isSavingMessageEdit() { return isSavingMessageEdit; },
        get references() { return references; }
    });

    const composerStateOwner = createSideChatComposerState({
        store,
        onStatusChange,
        root,
        sendBtn,
        statusText,
        textarea,
        toolButtons: [attachBtn, emoticonBtn]
    });
    const { updateStatus, updateEmptyState, updateComposerState } = composerStateOwner;

    // 送出时清空控件只是临时交接，原样重发仍要带回执。
    let takingAttachments = false;
    function forgetEmptyDraft() {
        if (coreSession && !takingAttachments && !textarea.value.trim() && !references.length && !attachmentsOwner.count) {
            unconfirmedSubmits().forget(coreSession.topic());
        }
    }
    const attachmentsOwner = createSideChatAttachments({
        chatCapabilities,
        descriptor,
        attachBtn,
        emoticonBtn,
        previewArea: attachmentPreview,
        textarea,
        dropTarget: root,
        getWindow: () => doc.defaultView,
        onChange: () => { forgetEmptyDraft(); updateComposerState(); }
    });

    const scrollingOwner = createSideChatScrolling({
        store,
        doc,
        root
    });
    const { pinToBottomIfSticky } = scrollingOwner;

    const liveRegenerateProxy = (id) => liveRegenerate?.(id);
    const isSideSurfaceBusy = () => Boolean(
        isDisposed || isSubmitting || coreSession?.isReplying() || isDeletingMessage || isSavingMessageEdit || form.hasAttribute('aria-busy')
    );

    const messageEditor = createSideChatMessageEditor({
        doc,
        chatCapabilities,
        descriptor,
        getHistory: () => liveConversation?.historyRef?.get?.() || [],
        setHistory: (history) => liveConversation?.historyRef?.set?.(history),
        mutateHistory: mutateOwnedHistory,
        rerender: (messageId, text) => liveRenderer?.updateMessageContent?.(messageId, text),
        updateMessageUI: (messageId, updatedMsg) => liveRenderer?.updateMessageUI?.(messageId, updatedMsg),
        isBusy: isSideSurfaceBusy,
        onSavingChange: (pending) => { isSavingMessageEdit = pending; updateComposerState(); },
        toast: (message, type) => chatCapabilities?.uiHelper?.showToastNotification?.(message, type)
    });

    const forkDescriptor = {
        ...descriptor,
        onFork: async ({ forkLabel, forkMessageId }) => {
            if (isSubmitting || coreSession?.isBusy()) {
                chatCapabilities?.uiHelper?.showToastNotification?.('请等当前回复完成后再开分支', 'warning');
                return;
            }
            const ref = {
                id: Date.now().toString(),
                text: forkLabel,
                sourceMessageId: forkMessageId,
                capturedAt: Date.now()
            };
            await branchApi.forkBranch({
                descriptor: currentDescriptor,
                ancestorMessages: collectAncestorContext(),
                forkMessageId,
                forkLabel,
                branchTitle: forkLabel,
                reference: ref
            });
        }
    };

    let liveInsertAttachmentsToMessage = null;

    const messageActionsOwner = createSideChatMessageActions({
        store,
        chatCapabilities,
        descriptor: forkDescriptor,
        doc,
        root,
        textarea,
        getHistory: () => liveConversation?.historyRef?.get?.() || [],
        mutateHistory: mutateOwnedHistory,
        removeMessage: (messageId) => liveRenderer?.removeMessageById?.(messageId, false),
        isBusy: isSideSurfaceBusy,
        onDeletingChange: (pending) => { isDeletingMessage = pending; updateComposerState(); },
        onComposerFilled: () => scheduleInputSave(),
        editMessage: (messageItem, message) => messageEditor.start(messageItem, message),
        addAttachmentsToMessage: async (messageId, linkMode = 'default') => {
            if (isSideSurfaceBusy()) {
                chatCapabilities?.uiHelper?.showToastNotification?.('辅助对话正在生成回复，请稍后再修改历史附件', 'warning');
                return;
            }
            const chatAPI = chatCapabilities?.electronAPI;
            const { itemId, topicId } = descriptor?.child || {};
            const outcome = await ingestPickedFiles({
                linkMode,
                chatAPI,
                agentId: itemId,
                topicId,
                itemType: 'agent',
                doc,
                onItemError: err => chatCapabilities?.uiHelper?.showToastNotification?.(`处理文件失败: ${err?.error || '未知错误'}`, 'error'),
            });
            if (outcome?.error) {
                chatCapabilities?.uiHelper?.showToastNotification?.(`选择文件失败: ${outcome.error}`, 'error');
                return;
            }
            if (Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                await liveInsertAttachmentsToMessage?.(messageId, outcome.attachments);
            }
        },
        pasteClipboardToMessage: async (messageId) => {
            if (isSideSurfaceBusy()) {
                chatCapabilities?.uiHelper?.showToastNotification?.('辅助对话正在生成回复，请稍后再修改历史附件', 'warning');
                return;
            }
            const outcome = await ingestSystemClipboardAsAttachment({
                chatAPI: chatCapabilities?.electronAPI,
                navClipboard: doc.defaultView?.navigator?.clipboard || null,
                agentId: descriptor?.child?.itemId,
                topicId: descriptor?.child?.topicId,
                onItemError: err => chatCapabilities?.uiHelper?.showToastNotification?.(`剪贴板转附件失败: ${err?.error || '未知错误'}`, 'error'),
            });
            if (outcome?.empty) {
                chatCapabilities?.uiHelper?.showToastNotification?.('剪贴板中没有可粘贴的图片或文本', 'info');
                return;
            }
            if (Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                await liveInsertAttachmentsToMessage?.(messageId, outcome.attachments, {
                    toastMessage: '已将剪贴板内容作为附件添加至消息',
                });
            }
        },
        inspectContextVisibility: (message) => liveRenderer?.inspectMessageContextVisibility?.(message) || null,
        setContextItemsVisibility: (messageItem, targetHidden) => liveRenderer?.setMessageContextItemsVisibility?.(messageItem, targetHidden),
        regenerate: liveRegenerateProxy,
        updateEmptyState: (...args) => updateEmptyState(...args),
        pinToBottomIfSticky
    });

    const referencesOwner = createSideChatReferences({
        store,
        doc,
        referenceList,
        getHandle: () => handle
    });
    const { renderReferences } = referencesOwner;
    renderReferences();

    const persistenceOwner = createSideChatPersistence({
        store,
        chatCapabilities,
        descriptor,
        doc,
        statusText,
        textarea,
        updateComposerState: (...args) => updateComposerState(...args),
        updateEmptyState: (...args) => updateEmptyState(...args),
        updateStatus: (...args) => updateStatus(...args),
        getConversation: () => conversation,
        getSurface: () => surface,
        saveDraft: (metadata, input) => composerDrafts.save(metadata, input)
    });
    const { needsSnapshotRefresh, refreshSnapshot, scheduleInputSave, flushInputSave, loadHistoryFn } = persistenceOwner;

    const modelPickerOwner = createSideChatModelPicker({
        store,
        chatCapabilities,
        doc,
        modelNameSpan,
        modelPickerBtn,
        modelPopover,
        persistMetadata: () => persistenceOwner.saveComposerInput(),
        onModelChange: model => {
            selectedItem.model = model;
            if (selectedItem.config) selectedItem.config.model = model;
            // 发送时提示过「请先选择模型」，选好之后别让这条错误还挂着
            if (statusText?.textContent === '请先选择模型') updateStatus('就绪');
        },
        updateComposerState: (...args) => updateComposerState(...args)
    });
    const { updateModel } = modelPickerOwner;




    if (!repository || typeof createRenderer !== 'function' || typeof coreApi?.chatCoreCommand !== 'function') {
        updateStatus('聊天能力尚未就绪', 'error');
        const release = ownTeardown(() => {
            composerStateOwner.dispose();
            scrollingOwner.dispose();
            messageActionsOwner.dispose();
            messageEditor.dispose();
            referencesOwner.dispose();
            persistenceOwner.dispose();
            modelPickerOwner.dispose();
            attachmentsOwner.dispose();
            container.replaceChildren();
        });
        const unavailableDispose = () => release('side-chat-unavailable');
        return {
            descriptor,
            focus() {},
            async requestClose() { return { closed: true }; },
            dispose: unavailableDispose,
            addReference() {},
            removeReference() {},
        };
    }

    // Mount owned isolated internal renderer
    const rendererOwner = createRenderer({
        root,
        mode: 'interactive',
        conversation: {
            selectedItem,
            topicId: descriptor.child.topicId,
        },
        isMutationBusy: isSideSurfaceBusy,
        handleSendMessage: (text) => submitInteractiveContent?.(text),
        shouldScrollToBottom: () => scrollingOwner.isSticky(),
    });
    liveInsertAttachmentsToMessage = rendererOwner.insertAttachmentsToMessage || null;

    const renderer = rendererOwner.renderer;
    liveRenderer = renderer;

    // 父快照不进这里的历史：核心组装请求时按子话题的元数据读取
    const conversation = rendererOwner.conversation;
    liveConversation = conversation;
    liveRegenerate = (id) => regenerate(id);

    const surface = createChatSurface({
        root,
        renderer,
        repository,
        focusTarget: textarea,
        mode: 'interactive',
        disposeRenderer: () => rendererOwner.dispose(),
        conversation
    });

    const loadPromise = loadHistoryFn().catch(() => {});
    const topicScope = { itemType: 'agent', itemId: descriptor.child.itemId, topicId: descriptor.child.topicId };
    coreSession = createSideChatCoreSession({
        api: coreApi,
        createClient: chatCapabilities?.createCoreClient,
        scope: topicScope,
        describe: () => ({
            name: selectedItem.name || clonedConfig?.name,
            avatarUrl: selectedItem.avatarUrl || clonedConfig?.avatarUrl,
            avatarColor: clonedConfig?.avatarCalculatedColor || clonedConfig?.avatarColor,
        }),
        renderer,
        historyRef: conversation.historyRef,
        repository,
        queueParent: form,
        queueBefore: form.firstChild,
        notify: (message, type) => chatCapabilities?.uiHelper?.showToastNotification?.(message, type),
        whenLoaded: () => loadPromise,
        isReplyingElsewhere: target => chatCapabilities?.isTopicReplying?.(target) === true,
        replyElsewhere: target => chatCapabilities?.replyOfTopic?.(target) || null,
        restoreReturned: messages => restoreReturnedMessages(messages),
        flushDraft: () => flushInputSave(),
        onChange: () => onCoreChange(),
    });

    const editHelper = globalThis.VCPAttachmentEditHelper;
    let unregisterSideActiveTopic = null;
    let unsubscribeSideAttachmentCommit = null;
    if (editHelper) {
        const sideScope = {
            itemType: 'agent',
            itemId: descriptor.child.itemId,
            topicId: descriptor.child.topicId,
        };
        unregisterSideActiveTopic = editHelper.registerActiveTopicsProvider?.(() => (isDisposed ? null : sideScope));
        unsubscribeSideAttachmentCommit = editHelper.subscribeEditCommitted?.(async (eventPayload) => {
            if (isDisposed || !eventPayload?.updatedAttachment) return;
            const {
                mode,
                oldHash,
                target = {},
                updatedAttachment,
                persistedInMain = false,
                reboundCount = 0,
                orphanedTarget = false,
                touchedScopes = [],
            } = eventPayload;
            const scopeMatchesSide = Boolean(
                target.scope?.itemId === sideScope.itemId
                && target.scope?.topicId === sideScope.topicId
            );
            const sideScopeTouched = Array.isArray(touchedScopes) && touchedScopes.some(s =>
                s?.itemId === sideScope.itemId && s?.topicId === sideScope.topicId
            );

            if (persistedInMain) {
                if (mode === 'cow-cascade' && oldHash) {
                    attachmentsOwner.replaceByHash?.(oldHash, updatedAttachment);
                }
                if (sideScopeTouched || (mode !== 'cow-cascade' && scopeMatchesSide && reboundCount > 0)) {
                    try {
                        const freshHistory = await repository.getHistory(sideScope.itemId, 'agent', sideScope.topicId);
                        if (!isDisposed && Array.isArray(freshHistory)) {
                            const prevById = new Map((conversation.historyRef.get() || []).map(m => [m.id, m]));
                            conversation.historyRef.set(freshHistory);
                            for (const msg of freshHistory) {
                                const prev = prevById.get(msg.id);
                                if (!prev || JSON.stringify(prev.attachments || []) !== JSON.stringify(msg.attachments || [])) {
                                    await renderer.updateMessageUI?.(msg.id, msg);
                                }
                            }
                        }
                    } catch (err) {
                        console.warn('[SideChat] 主进程持久化后重读刷新失败:', err.message);
                    }
                }
                if (scopeMatchesSide && mode !== 'cow-cascade') {
                    if (reboundCount > 0) {
                        chatCapabilities?.uiHelper?.showToastNotification?.(`副屏附件「${updatedAttachment.name}」已保存并刷新上下文`, 'success');
                    } else if (orphanedTarget) {
                        if (target?.clientEditUid && attachmentsOwner.replaceByTarget?.({ clientEditUid: target.clientEditUid }, updatedAttachment)) {
                            chatCapabilities?.uiHelper?.showToastNotification?.(`副屏暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                            return;
                        }
                        chatCapabilities?.uiHelper?.showToastNotification?.(
                            `已保存「${updatedAttachment.name}」至本地附件库，因原消息已移除未绑定到副屏对话`,
                            'info'
                        );
                    }
                }
                return;
            }

            if (mode === 'cow-cascade' && oldHash) {
                attachmentsOwner.replaceByHash?.(oldHash, updatedAttachment);
                const normalizedOldHash = String(oldHash).toLowerCase();
                const touchedIds = new Set();
                const cascade = (historyNow, touched = new Set()) => historyNow.map(msg => {
                    if (!Array.isArray(msg?.attachments) || msg.attachments.length === 0) return msg;
                    let changed = false;
                    const nextAtts = msg.attachments.map(att => {
                        const isLive = att?.isLiveReference === true || att?._fileManagerData?.isLiveReference === true;
                        if (isLive) return att;
                        const attHash = String(att?.hash || att?._fileManagerData?.hash || '').toLowerCase();
                        if (attHash !== normalizedOldHash) return att;
                        changed = true;
                        return {
                            ...att,
                            id: updatedAttachment.id || att.id,
                            name: updatedAttachment.name || att.name,
                            type: updatedAttachment.type || att.type,
                            size: typeof updatedAttachment.size === 'number' ? updatedAttachment.size : att.size,
                            src: updatedAttachment.internalPath || updatedAttachment.src || att.src,
                            internalPath: updatedAttachment.internalPath || att.internalPath,
                            hash: updatedAttachment.hash ?? att.hash ?? null,
                            isLiveReference: false,
                            extractedText: updatedAttachment.extractedText ?? null,
                            imageFrames: updatedAttachment.imageFrames ?? null,
                            pdfMeta: updatedAttachment.pdfMeta ?? null,
                            _fileManagerData: {
                                ...updatedAttachment,
                                ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                            },
                        };
                    });
                    if (!changed) return msg;
                    touched.add(msg.id);
                    return { ...msg, attachments: nextAtts };
                });
                cascade(conversation.historyRef.get() || [], touchedIds);
                if (touchedIds.size > 0) {
                    await mutateOwnedHistory(fresh => cascade(fresh));
                    if (!isDisposed) {
                        // 画面上的那一份照同样的规则改：等保存期间到的新消息不丢
                        const nextHistory = cascade(conversation.historyRef.get() || []);
                        conversation.historyRef.set(nextHistory);
                        for (const msg of nextHistory) {
                            if (touchedIds.has(msg.id)) await renderer.updateMessageUI?.(msg.id, msg);
                        }
                    }
                }
                return;
            }

            if (target.targetKind === 'side-composer' && scopeMatchesSide) {
                const replacedPending = attachmentsOwner.replaceByTarget?.(target, updatedAttachment);
                if (replacedPending) {
                    chatCapabilities?.uiHelper?.showToastNotification?.(`副屏暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                    return;
                }
                if (target.clientEditUid || target.src) {
                    const rebind = historyNow => {
                      let hitMsgId = null;
                      const nextHistory = historyNow.map(msg => {
                        if (hitMsgId || !Array.isArray(msg?.attachments)) return msg;
                        let matched = false;
                        const nextAtts = msg.attachments.map(att => {
                            if (!matched && ((target.clientEditUid && (att._clientEditUid === target.clientEditUid || att._fileManagerData?._clientEditUid === target.clientEditUid))
                                || (target.src && (att.src === target.src || att.internalPath === target.src)))) {
                                matched = true;
                                hitMsgId = msg.id;
                                return {
                                    ...att,
                                    id: updatedAttachment.id || att.id,
                                    name: updatedAttachment.name || att.name,
                                    type: updatedAttachment.type || att.type,
                                    size: typeof updatedAttachment.size === 'number' ? updatedAttachment.size : att.size,
                                    src: updatedAttachment.internalPath || updatedAttachment.src || att.src,
                                    internalPath: updatedAttachment.internalPath || att.internalPath,
                                    hash: updatedAttachment.isLiveReference ? null : (updatedAttachment.hash ?? att.hash ?? null),
                                    isLiveReference: updatedAttachment.isLiveReference === true,
                                    extractedText: updatedAttachment.extractedText ?? null,
                                    imageFrames: updatedAttachment.imageFrames ?? null,
                                    pdfMeta: updatedAttachment.pdfMeta ?? null,
                                    _fileManagerData: {
                                        ...updatedAttachment,
                                        ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                                    },
                                };
                            }
                            return att;
                        });
                        return matched ? { ...msg, attachments: nextAtts } : msg;
                      });
                      return { hitMsgId, nextHistory };
                    };
                    const { hitMsgId } = rebind(conversation.historyRef.get() || []);
                    if (hitMsgId) {
                        await mutateOwnedHistory(fresh => rebind(fresh).nextHistory);
                        if (!isDisposed) {
                            const { nextHistory } = rebind(conversation.historyRef.get() || []);
                            conversation.historyRef.set(nextHistory);
                            const updatedMsg = nextHistory.find(m => m.id === hitMsgId);
                            if (updatedMsg) await renderer.updateMessageUI?.(hitMsgId, updatedMsg);
                        }
                    }
                }
                return;
            }

            if (target.targetKind === 'message' && scopeMatchesSide && target.messageId) {
                const replaceInMessage = historyNow => {
                  let hit = false;
                  const nextHistory = historyNow.map(msg => {
                    if (msg.id !== target.messageId || !Array.isArray(msg.attachments)) return msg;
                    const nextAtts = msg.attachments.map((att, idx) => {
                        if (!hit && (
                            (target.clientEditUid && (att._clientEditUid === target.clientEditUid || att._fileManagerData?._clientEditUid === target.clientEditUid))
                            || (target.attachmentId && (att.id === target.attachmentId || att._fileManagerData?.id === target.attachmentId))
                            || (target.src && (att.src === target.src || att.internalPath === target.src))
                            || (Number.isInteger(target.attachmentIndex) && idx === target.attachmentIndex)
                        )) {
                            hit = true;
                            return {
                                ...att,
                                id: updatedAttachment.id || att.id,
                                name: updatedAttachment.name || att.name,
                                type: updatedAttachment.type || att.type,
                                size: typeof updatedAttachment.size === 'number' ? updatedAttachment.size : att.size,
                                src: updatedAttachment.internalPath || updatedAttachment.src || att.src,
                                internalPath: updatedAttachment.internalPath || att.internalPath,
                                hash: updatedAttachment.isLiveReference ? null : (updatedAttachment.hash ?? att.hash ?? null),
                                isLiveReference: updatedAttachment.isLiveReference === true,
                                extractedText: updatedAttachment.extractedText ?? null,
                                imageFrames: updatedAttachment.imageFrames ?? null,
                                pdfMeta: updatedAttachment.pdfMeta ?? null,
                                _fileManagerData: {
                                    ...updatedAttachment,
                                    ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                                },
                            };
                        }
                        return att;
                    });
                    return hit ? { ...msg, attachments: nextAtts } : msg;
                  });
                  return { hit, nextHistory };
                };
                const { hit } = replaceInMessage(conversation.historyRef.get() || []);
                if (hit) {
                    await mutateOwnedHistory(fresh => replaceInMessage(fresh).nextHistory);
                    if (!isDisposed) {
                        const { nextHistory } = replaceInMessage(conversation.historyRef.get() || []);
                        conversation.historyRef.set(nextHistory);
                        const updatedMsg = nextHistory.find(m => m.id === target.messageId);
                        if (updatedMsg) await renderer.updateMessageUI?.(target.messageId, updatedMsg);
                        chatCapabilities?.uiHelper?.showToastNotification?.(`副屏附件「${updatedAttachment.name}」已保存并刷新上下文`, 'success');
                    }
                }
            }
        }, chatCapabilities?.electronAPI);
    }

    // Composer event handling
    textarea.addEventListener('compositionstart', () => { isComposing = true; });
    textarea.addEventListener('compositionend', () => { isComposing = false; });

    textarea.addEventListener('input', () => {
        forgetEmptyDraft();
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
        updateComposerState();
    });

    textarea.addEventListener('keydown', (e) => {
        // 生成中按 Esc 停止；只认输入框里的 Esc，不和侧栏里菜单、搜索的 Esc 抢
        if (e.key === 'Escape' && !isComposing && !e.defaultPrevented && coreSession.isReplying()) {
            e.preventDefault();
            onStop();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !isComposing && e.keyCode !== 229) {
            e.preventDefault();
            form.requestSubmit();
        }
    });

    // 核心的视图有变化（回复起止、排队增减）或一次提交起止：按现状摆好发送/停止按钮与提示
    let shownPause = '';
    let wasReplying = false;
    function onCoreChange() {
        if (isDisposed) return;
        const replying = coreSession.isReplying();
        if (!replying) isStopping = false;
        if (replying || isSubmitting) form.setAttribute('aria-busy', 'true');
        else form.removeAttribute('aria-busy');
        sendBtn.hidden = replying;
        stopBtn.hidden = !replying;
        if (!replying && doc.activeElement === stopBtn) textarea.focus();
        // 排队暂停（请求失败等）的原因写在输入框下方，排队那一行可以继续或撤回
        const pause = coreSession.pausedReason();
        if (pause !== shownPause) {
            shownPause = pause;
            if (pause) updateStatus(`回复未完成：${pause}`, 'error');
            else updateStatus('就绪');
        } else if (replying !== wasReplying && !pause) {
            updateStatus(replying ? '生成中...' : '就绪');
        }
        wasReplying = replying;
        updateComposerState();
        updateEmptyState();
        pinToBottomIfSticky();
    }

    // 停止后核心退回的提问（还没入场的排队、时限内撤回的那条）：放回输入框，接在已写内容之前，两段都不丢
    function restoreReturnedMessages(messages) {
        if (isDisposed) return;
        const texts = messages
            .map(message => (typeof message?.content === 'string' ? message.content : (message?.content?.text || '')))
            .filter(Boolean);
        if (texts.length) textarea.value = [...texts, ...(textarea.value ? [textarea.value] : [])].join('\n\n');
        attachmentsOwner.restore(messages.flatMap(message => toComposerAttachments(
            Array.isArray(message?.attachments) ? message.attachments : [])));
        updateComposerState();
        scheduleInputSave();
    }

    // 随提交交给请求组装方的参数：侧栏自己选的模型，以及去哪里读父话题快照
    const coreOptions = () => ({
        model: currentModel,
        sideChat: {
            parentTopicId: currentDescriptor.parent?.topicId || null,
            contextMode: currentDescriptor.contextMode === 'parent-snapshot' ? 'parent-snapshot' : 'references-only',
        },
    });

    const onSubmit = async (event) => {
        event?.preventDefault?.();
        // 回复进行中也可以发：核心把它排在后面。只挡住上一次提交还没被收下的这一小段
        if (isDisposed || !isHistoryLoaded || isDeletingMessage || isSavingMessageEdit || isSubmitting) return;
        if (!currentModel) {
            updateStatus('请先选择模型', 'error');
            return;
        }

        const rawText = textarea.value.trim();
        if (!rawText && references.length === 0 && attachmentsOwner.count === 0) return;

        let effectiveText = rawText;
        let braceAttachments = [];
        if (rawText && rawText.includes('@{') && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions) {
            const expanded = await globalThis.VCPSourceLinkHelper.expandDraftBraceMentions({
                draftText: rawText,
                chatAPI: chatCapabilities?.electronAPI,
                agentId: descriptor.child.itemId,
                topicId: descriptor.child.topicId,
                itemType: 'agent',
                doc,
                toast: (msg, ty) => chatCapabilities?.uiHelper?.showToastNotification?.(msg, ty),
            });
            if (isDisposed || isSubmitting) return;
            if (expanded.aborted) return;
            effectiveText = expanded.cleanedText;
            braceAttachments = expanded.composerAttachments || [];
        }

        if (!effectiveText && references.length === 0 && attachmentsOwner.count === 0 && braceAttachments.length === 0) {
            chatCapabilities?.uiHelper?.showToastNotification?.('已跳过超限文件，当前没有可发送的内容', 'info');
            return;
        }

        const submittedText = rawText;
        const submittedReferenceIds = new Set(references.map(r => r.id));
        const submittedReferences = [...references];
        takingAttachments = true;
        let pickedAttachments;
        try { pickedAttachments = attachmentsOwner.take(); }
        finally { takingAttachments = false; }
        const submittedAttachments = [...pickedAttachments, ...braceAttachments];

        // Compose payload with references if present
        let payload = effectiveText;
        if (references.length > 0) {
            // 用户气泡按纯文本显示，用「」包住引用原文，不用 Markdown 引用块
            const refContent = references
                .map((r, i) => `${references.length > 1 ? `引用 ${i + 1}` : '引用'}：「${r.text}」`)
                .join('\n\n');
            payload = effectiveText ? `${refContent}\n\n${effectiveText}` : refContent;
        }

        // Clear composer draft and remove submitted references from composer view
        textarea.value = '';
        textarea.style.height = 'auto';
        for (let i = references.length - 1; i >= 0; i--) {
            if (submittedReferenceIds.has(references[i].id)) {
                references.splice(i, 1);
            }
        }
        renderReferences();
        scheduleInputSave();

        // 核心没收下（提交失败）时才把草稿和引用放回输入框；收下之后的停止、撤回由核心退回
        await sendToCore(payload, submittedAttachments, () => {
            // 提交期间输入框可用，用户可能已经写了下一句：放回的提问接在前面，两段都不丢
            if (submittedText) textarea.value = textarea.value ? `${submittedText}\n${textarea.value}` : submittedText;
            for (const ref of submittedReferences) {
                if (!references.some(r => r.id === ref.id)) references.unshift(ref);
            }
            attachmentsOwner.restore(pickedAttachments);
            renderReferences();
            scheduleInputSave();
        });
    };

    async function sendToCore(payload, files, restoreDraft) {
        isSubmitting = true;
        messageEditor.close();
        onCoreChange();
        // 和主聊一致：自己发出的消息总是滚到底部跟随
        scrollingOwner.resume();
        let message = null;
        try {
            if (needsSnapshotRefresh()) await refreshSnapshot();
            if (isDisposed) {
                restoreDraft();
                return;
            }
            message = createOutgoingUserMessage({
                content: payload, files, userName: chatCapabilities?.getUserName?.(),
            });
            // 上次提交没等到答复、草稿留在了输入框：原样重发时沿用那次的消息标识与回执，核心已经收下的不会多出一条。
            const coreTopic = coreSession.topic();
            const earlier = unconfirmedSubmits().take(coreTopic, message);
            if (earlier) message.id = earlier.id;
            // 话题空闲时先出气泡；回复进行中或有排队时由核心排在后面，显示在排队那一行
            if (!coreSession.isBusy()) {
                await coreSession.showOptimistic(message);
                updateEmptyState();
                pinToBottomIfSticky();
            }
            const accepted = await coreSession.submit({
                message, trigger: 'reply', options: coreOptions(), ...(earlier ? { receipt: earlier.receipt } : {}),
            });
            unconfirmedSubmits().note(coreTopic, message, accepted);
            if (!accepted?.success) throw new Error(accepted?.error || accepted?.code || '消息未能提交');
            if (accepted.messageId && accepted.messageId !== message.id) coreSession.retractOptimistic(message.id);
            updateStatus('就绪');
        } catch (error) {
            if (message) coreSession.retractOptimistic(message.id);
            restoreDraft();
            updateStatus(`发送失败：${error.message}`, 'error');
        } finally {
            isSubmitting = false;
            onCoreChange();
        }
    }

    // 重新回复：核心从这条回答起移除（连同其后的内容），再回应它前面的提问；用侧栏自己的模型和上下文
    async function regenerate(assistantId) {
        if (isDisposed || !isHistoryLoaded || isDeletingMessage || isSavingMessageEdit || isSubmitting || coreSession.isBusy()) return;
        if (!currentModel) {
            updateStatus('请先选择模型', 'error');
            return;
        }
        const history = conversation.historyRef.get() || [];
        const answerIndex = history.findIndex(m => m?.id === assistantId);
        if (answerIndex === -1 || !history.slice(0, answerIndex).some(m => m?.role === 'user')) {
            updateStatus('找不到这条回答对应的提问', 'error');
            return;
        }
        isSubmitting = true;
        messageEditor.close();
        onCoreChange();
        try {
            // 旧回答在请求真正发出时才从历史里移除；画面先按换掉后的样子显示，没发出的话收尾时按磁盘放回
            coreSession.hide(history.slice(answerIndex).map(m => m.id));
            updateEmptyState();
            // immediate：话题正在回复或有排队时核心直接拒绝，不把重新回复排进队里
            const accepted = await coreSession.submit({
                removeFrom: assistantId, trigger: 'reply', immediate: true, options: coreOptions(),
            });
            if (!accepted?.success) throw new Error(accepted?.error || accepted?.code || '占用中');
            updateStatus('就绪');
        } catch (error) {
            await coreSession.unhide().catch(() => {});
            updateStatus(`暂不可重新回复：${error.message}`, 'error');
        } finally {
            isSubmitting = false;
            onCoreChange();
        }
    }

    // 消息里的交互按钮：和主聊一样只发这段文本，不覆盖、也不带上输入框里还没发出去的草稿、引用和附件
    submitInteractiveContent = (text) => {
        if (isDisposed) return;
        const notify = (message) => chatCapabilities?.uiHelper?.showToastNotification?.(message, 'warning');
        if (isSubmitting || isDeletingMessage || isSavingMessageEdit || !isHistoryLoaded) {
            notify('辅助对话正在处理上一条消息，请稍后再点。');
            return;
        }
        if (textarea.value.trim() || references.length > 0 || attachmentsOwner.count > 0) {
            notify('输入框里还有没发出的内容，请先发送或清空后再点。');
            return;
        }
        textarea.value = String(text || '');
        form.requestSubmit();
    };

    // 停止交给核心：已收到的部分留在记录里，还没入场的提问退回输入框；刚发出就停的连同提问一起撤回
    const onStop = async () => {
        // 点停止后按钮会藏起来，焦点不能丢在 body 上
        if (doc.activeElement === stopBtn) textarea.focus();
        if (isStopping) return;
        isStopping = true;
        updateStatus('正在停止...');
        try {
            const retractWithinMs = chatCapabilities?.getStopRetractMs?.();
            const result = await coreSession.stopReply(Number.isFinite(retractWithinMs) ? { retractWithinMs } : {});
            if (!result?.success) throw new Error(result?.error || result?.code || '未知错误');
        } catch (error) {
            isStopping = false;
            updateStatus(`中止未确认：${error.message}`, 'error');
        }
    };

    form.addEventListener('submit', onSubmit);
    stopBtn.addEventListener('click', onStop);


    // ── 分形分支轨：历史加载后挂载，连接分叉 / 切换 / 结晶 ──
    let branchRailOwner = null;
    const branchApi = chatCapabilities?.branchApi || null;

    // 收集当前分支的完整上下文：父快照（递归含全部祖先）+ 本支稳定消息
    function collectAncestorContext() {
        const snap = Array.isArray(snapshotMessages) ? [...snapshotMessages] : [];
        const own = (liveConversation?.historyRef?.get?.() || [])
            .filter(m => m && !m.transient && !m.isStreaming && !m.pending && !m.isThinking && !m.isPendingStream
                && (m.role === 'user' || m.role === 'assistant'))
            .map(m => ({
                id: m.id || null,
                sourceMessageId: m.id || null,
                role: m.role,
                content: typeof m.content === 'object' && m.content !== null
                    ? JSON.parse(JSON.stringify(m.content))
                    : (m.content ?? null),
                timestamp: m.timestamp || null
            }));
        return [...snap, ...own];
    }

    async function mountBranchRail() {
        if (!branchApi || !branchRailSlot || branchRailOwner) return;
        if (!branchRailSlot.isConnected) return;
        if (typeof branchApi.listSiblingMeta !== 'function') return;
        branchRailOwner = createSideChatBranchRail({
            container: branchRailSlot,
            doc,
            descriptor: currentDescriptor,
            listSiblings: () => branchApi.listSiblingMeta(currentDescriptor),
            onSwitch: async (topicId) => {
                await branchApi.switchBranch(topicId, currentDescriptor);
            },
            onRename: async (childTopicId, newTitle) => {
                await branchApi.renameBranch({ childTopicId, newTitle, currentDescriptor });
                await branchRailOwner.refresh();
            },
            onDelete: async (childTopicId) => {
                try {
                    await branchApi.deleteBranch({ childTopicId, currentDescriptor });
                } catch (error) {
                    const failures = error?.failed;
                    const detail = Array.isArray(failures) && failures.length
                        ? `删除未完成：${failures.length} 个分支处理失败，已删除 ${error.cascaded || 0} 个后代。请刷新后检查保留的数据。`
                        : `删除未完成：${error?.message || '未知错误'}。请刷新后检查保留的数据。`;
                    chatCapabilities?.uiHelper?.showToastNotification?.(detail, 'error');
                } finally {
                    if (!isDisposed && branchRailOwner) {
                        try { await branchRailOwner.refresh(); }
                        catch (error) { console.warn('[SideChat] Failed to refresh branch rail:', error); }
                    }
                }
            },
            onFork: async (forkOptions = {}) => {
                if (isSubmitting || coreSession.isBusy()) {
                    chatCapabilities?.uiHelper?.showToastNotification?.('请等当前回复完成后再开分支', 'warning');
                    return;
                }
                const targetNode = forkOptions?.targetNode;
                const sourceDescriptor = targetNode?.meta || currentDescriptor;
                const targetBranchId = sourceDescriptor?.child?.topicId;
                const isCurrentBranch = !targetBranchId || targetBranchId === currentDescriptor?.child?.topicId;

                // 上下文与 descriptor 必须同源（P1#1）：从非当前节点分叉时，按目标分支身份收集
                // 它的祖先快照与本支历史，而不是拿当前视图的上下文张冠李戴。
                // 目标分支在其他标签里生成时同样拦截——busy 检查覆盖所有挂载实例，不只当前视图。
                // 点下直接按时间命名并创建，名称之后在分支行上修改
                let ctx;
                let finalDescriptor = sourceDescriptor;
                if (isCurrentBranch) {
                    if (handle.isBusy()) {
                        chatCapabilities?.uiHelper?.showToastNotification?.('来源分支正在处理消息，请稍后再开分支', 'warning');
                        return;
                    }
                    ctx = collectAncestorContext();
                    finalDescriptor = currentDescriptor;
                } else {
                    const latest = await branchApi.collectBranchContext({ childTopicId: targetBranchId, currentDescriptor });
                    if (isDisposed) return;
                    if (!latest || latest.busy) {
                        chatCapabilities?.uiHelper?.showToastNotification?.(latest ? '目标分支正在处理消息，请稍后再开分支' : '无法读取目标分支的上下文，请稍后再试', 'warning');
                        return;
                    }
                    ctx = latest.messages;
                    finalDescriptor = latest.descriptor || sourceDescriptor;
                }
                await branchApi.forkBranch({
                    descriptor: finalDescriptor,
                    ancestorMessages: ctx,
                    forkMessageId: null,
                    forkLabel: '',
                    branchTitle: ''
                });
            },
            onExportNote: async () => {
                const ownHistory = liveConversation?.historyRef?.get?.() || [];
                if (ownHistory.length === 0) {
                    chatCapabilities?.uiHelper?.showToastNotification?.('这条分支还没有可固化的探讨', 'warning');
                    return;
                }
                const markdown = buildBranchNote({ descriptor: currentDescriptor, ownHistory });
                const exportApi = chatCapabilities?.electronAPI;
                if (typeof exportApi?.exportSideChatNote !== 'function') {
                    chatCapabilities?.uiHelper?.showToastNotification?.('当前环境不支持保存笔记文件', 'error');
                    return;
                }
                const label = currentDescriptor.forkLabel || currentDescriptor.branchTitle || currentDescriptor.title || '知识结晶';
                const res = await exportApi.exportSideChatNote({ content: markdown, fileName: `${label}.md` });
                if (res?.success && !res.canceled) {
                    chatCapabilities?.uiHelper?.showToastNotification?.(`笔记已保存：${res.filePath}`, 'success');
                } else if (res && !res.success) {
                    throw new Error(res.error || '保存失败');
                }
            }
        });
    }

    // ── 溯源引桥（Pedigree Bridge）：子分支顶部显示「萌发自 [父分支]：盲点摘录」，点击返航 ──
    function mountPedigreeBridge() {
        if (!pedigreeBridgeSlot) return;
        const forkFrom = currentDescriptor?.forkFromTopicId;
        if (!forkFrom) { pedigreeBridgeSlot.hidden = true; return; }

        const list = branchApi && typeof branchApi.listSiblingMeta === 'function'
            ? branchApi.listSiblingMeta(currentDescriptor) : Promise.resolve([]);
        Promise.resolve(list).then(items => {
            if (isDisposed || !pedigreeBridgeSlot.isConnected) return;
            const parentMeta = (Array.isArray(items) ? items : []).find(m => m?.child?.topicId === forkFrom);
            const parentName = parentMeta?.branchTitle || parentMeta?.title || parentMeta?.forkLabel || '父分支';
            const excerpt = currentDescriptor?.forkLabel || '';

            pedigreeBridgeSlot.replaceChildren();
            const bridge = doc.createElement('button');
            bridge.type = 'button';
            bridge.className = 'pedigree-bridge-pill';
            bridge.title = '点击回到父分支现场';

            const arrow = doc.createElement('span');
            arrow.className = 'pedigree-bridge-arrow';
            arrow.textContent = '↳';

            const label = doc.createElement('span');
            label.className = 'pedigree-bridge-label';
            label.textContent = `萌发自 ${parentName}`;

            bridge.append(arrow, label);

            if (excerpt) {
                const excerptSpan = doc.createElement('span');
                excerptSpan.className = 'pedigree-bridge-excerpt';
                excerptSpan.textContent = excerpt.length > 24 ? `：“${excerpt.slice(0, 24)}…”` : `：“${excerpt}”`;
                bridge.appendChild(excerptSpan);
            }

            bridge.addEventListener('click', async () => {
                if (typeof branchApi?.switchBranch === 'function') {
                    try { await branchApi.switchBranch(forkFrom, currentDescriptor); } catch (err) {
                        console.warn('[PedigreeBridge] switch to parent failed:', err);
                    }
                }
            });

            pedigreeBridgeSlot.appendChild(bridge);
            pedigreeBridgeSlot.hidden = false;
        }).catch(err => console.warn('[PedigreeBridge] mount failed:', err));
    }

    // 历史加载成功后再挂轨（避免空历史分支也长轨；空分支照样能从别处切过来）
    loadPromise.then(() => {
        if (!isDisposed && isHistoryLoaded) {
            mountBranchRail();
            mountPedigreeBridge();
        }
    });

    const handle = Object.freeze({
        get descriptor() {
            return currentDescriptor;
        },
        surface,
        async collectBranchContext() {
            await loadPromise;
            if (isDisposed || !isHistoryLoaded) return null;
            if (handle.isBusy()) return { busy: true };
            return { busy: false, descriptor: currentDescriptor, messages: collectAncestorContext() };
        },
        // 提交中、回复或排队中、删除、带附件或正在编辑时为 true（侧聊按 keep 不休眠，这里只报告忙碌）
        isBusy() {
            return !isDisposed && (isSubmitting || coreSession.isBusy() || isDeletingMessage
                || attachmentsOwner.count > 0 || messageEditor.isEditing());
        },
        // 仅报告真正在途的提交、回复与写盘，排除纯草稿/附件/编辑框状态，供主窗口关闭守卫使用
        hasActiveOperation() {
            return !isDisposed && (isSubmitting || coreSession.isReplying() || isDeletingMessage
                || isSavingMessageEdit || pendingHistoryWrites.size > 0);
        },
        // 可见性由侧栏容器下发：不可见时断开核心的视图，重新可见时再订阅
        suspend() { if (!isDisposed) coreSession.suspend(); },
        resume() { if (!isDisposed) coreSession.resume(); },
        focus() {
            if (!isDisposed && isHistoryLoaded) {
                textarea.focus();
            }
        },
        addReference(ref) {
            if (!ref || !ref.text || isDisposed) return;
            const validation = validateReferenceList(references, ref);
            if (!validation.ok) {
                chatCapabilities?.uiHelper?.showToastNotification?.(validation.message, 'warning');
                return;
            }
            references.push(ref);
            renderReferences();
            updateComposerState();
            scheduleInputSave();
        },
        removeReference(refId) {
            const index = references.findIndex(r => r.id === refId);
            if (index !== -1) {
                references.splice(index, 1);
                forgetEmptyDraft();
                renderReferences();
                updateComposerState();
                scheduleInputSave();
            }
        },
        getReferences() {
            return [...references];
        },
        setModel(model) {
            updateModel(model);
        },
        getModel() {
            return currentModel;
        },
        getDraft() {
            return textarea.value;
        },
        setDraft(text) {
            if (isDisposed) return;
            textarea.value = String(text || '');
            forgetEmptyDraft();
            updateComposerState();
            scheduleInputSave();
        },
        insertText(text, { gap = 'line', focus = false } = {}) {
            if (isDisposed || typeof text !== 'string' || !text || !textarea?.isConnected || textarea.disabled) {
                return { inserted: false };
            }
            const current = textarea.value || '';
            if (gap === 'paragraph') {
                const trimmed = current.trim();
                textarea.value = trimmed ? `${trimmed}\n\n${text}` : text;
            } else {
                const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
                textarea.value = current + separator + text;
            }
            const EventClass = textarea.ownerDocument?.defaultView?.Event || globalThis.Event;
            textarea.dispatchEvent(new EventClass('input', { bubbles: true }));
            updateComposerState();
            scheduleInputSave();
            if (focus) textarea.focus();
            return { inserted: true };
        },
        attachStoredFiles(stored) {
            if (isDisposed) return { attached: 0, skipped: 0, total: 0 };
            return attachmentsOwner.acceptStored(stored);
        },
        getAttachmentFiles() {
            return attachmentsOwner.getFiles();
        },
        getChildTarget() {
            return {
                itemId: currentDescriptor?.child?.itemId || descriptor?.child?.itemId || null,
                topicId: currentDescriptor?.child?.topicId || descriptor?.child?.topicId || null,
                title: currentDescriptor?.title || descriptor?.title || '辅助对话',
            };
        },
        async retryLoadHistory() {
            return await loadHistoryFn();
        },
        async requestClose() {
            if (isSavingMessageEdit) {
                chatCapabilities?.uiHelper?.showToastNotification?.('正在保存编辑，请稍后关闭标签页。', 'warning');
                return { closed: false, reason: 'EDIT_SAVE_PENDING' };
            }
            if (isDeletingMessage) {
                chatCapabilities?.uiHelper?.showToastNotification?.('正在保存删除，请稍后关闭标签页。', 'warning');
                return { closed: false, reason: 'DELETE_PENDING' };
            }
            // 分形子分支关闭 Tab 时不删除子话题（随时可在脉络图中重开）；
            // 根侧聊（forkFromTopicId 为空）保留原关闭确认与删除语义
            const isBranch = Boolean(currentDescriptor?.forkFromTopicId);
            if (!isBranch) {
                const uiHelper = chatCapabilities?.uiHelper;
                const history = liveConversation?.historyRef?.get?.() || [];
                const hasInput = Boolean(textarea.value.trim()) || references.length > 0 || attachmentsOwner.count > 0;
                if (typeof uiHelper?.showConfirmDialog === 'function' && (history.length > 0 || hasInput)) {
                    const confirmed = await uiHelper.showConfirmDialog(
                        `关闭「${descriptor.title || '辅助对话'}」会删除这段辅助对话的全部记录，无法恢复。`,
                        '关闭辅助对话', '关闭并删除', '取消', true);
                    if (!confirmed) return { closed: false, reason: 'USER_CANCELED' };
                }
            }
            // 用户关掉标签：正在生成的回复先停下，已收到的部分由核心存好；排队中的提问退回，重开时回到输入框
            if (coreSession.isBusy()) {
                try { await coreSession.stopReply(); } catch {}
            }
            return { closed: true };
        },
        dispose: () => releaseSurface('side-chat-unmounted')
    });

    async function teardownSurface() {
        if (isDisposed) return;
        const draftFlush = flushInputSave();
        isDisposed = true;
        // 回复与排队属于核心，不随视图拆掉而停止；这里只断开视图
        coreSession.dispose();
        await draftFlush;
        await persistenceOwner.drain();
        await Promise.allSettled([...pendingHistoryWrites]);
        if (branchRailOwner) { try { branchRailOwner.dispose(); } catch (err) { void err; } branchRailOwner = null; }
        composerStateOwner.dispose();
        scrollingOwner.dispose();
        messageActionsOwner.dispose();
        messageEditor.dispose();
        referencesOwner.dispose();
        unregisterSideActiveTopic?.();
        unsubscribeSideAttachmentCommit?.();
        persistenceOwner.dispose();
        modelPickerOwner.dispose();
        attachmentsOwner.dispose();
        submitInteractiveContent = null;
        form.removeEventListener('submit', onSubmit);
        stopBtn.removeEventListener('click', onStop);
        await surface.dispose();
        container.replaceChildren();
    }
    const releaseSurface = ownTeardown(teardownSurface);

    if (visible) coreSession.resume();
    return handle;
}

/**
 * Creates a SideChatSurfaceOwner provider for SidePaneController.
 * @param {Object} options
 * @param {Object} options.chatCapabilities
 * @param {Object} [options.scope]
 * @returns {Object} { mountTab(descriptor, container, ctx) }
 */
export function createSideChatSurfaceOwner({
    chatCapabilities,
    scope = null,
    mountSurface = mountSideChatSurface,
    document: doc = globalThis.document
}) {
    const drafts = createSideChatDraftCache();
    let ownerDocument = doc;
    const draftStore = createSideChatDraftStore({ getStorage: () => ownerDocument?.defaultView?.localStorage });
    return Object.freeze({
        async mountTab(descriptor, container, { scope: viewScope = null, occurrence = null } = {}) {
            ownerDocument ||= container.ownerDocument;
            const storedInput = draftStore.read(descriptor).input;
            if (storedInput) descriptor = { ...descriptor, ...storedInput };
            // 控制器给了 view scope 就挂在它下面，否则退回 provider 自己的 scope
            const handle = await mountSurface(container, {
                descriptor, chatCapabilities, scope: viewScope || scope, draftStore,
                visible: occurrence?.isVisible?.() !== false,
            });
            return drafts.ownHandle(handle, descriptor);
        },
        readDraft: descriptor => draftStore.read(descriptor),
        forgetDraft(descriptor) {
            drafts.forget(descriptor);
            return draftStore.remove(descriptor);
        },
        dispose() { drafts.dispose(); }
    });
}
