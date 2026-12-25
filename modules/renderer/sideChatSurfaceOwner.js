/* sideChatSurfaceOwner.js
 * Surface owner for Workspace Side Chat, supporting independent conversation,
 * concurrent streaming, cancellation, selection references, and lifecycle disposal.
 */
'use strict';

import { isContextCheckpoint } from '../chat/contextCompactionState.js';
import { escapeHtmlValue as escapeHtml } from '../ui-system/text-escape.js';
import { observeChatRun } from './chatRunObserver.js';
import { applyChange, mergeOntoDisk, withMessages } from './side-chat/history-merge.js';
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
import { createReattachedReply } from './side-chat/reattached-reply.js';
import { createSideChatBranchRail } from './side-chat/branch-rail.js';
import { buildBranchNote } from './side-chat/note-exporter.js';
import { createChatSurface } from '../chat/chatSurface.js';
import { createChatOperations } from '../chat/chatOperation.js';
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
    draftStore = null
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
    const chatManager = chatCapabilities?.manager;
    // 挂在这次挂载的 view scope 下：view 被释放时，整个对话面板跟着拆（见下方 ownTeardown）
    const childScope = scope?.active !== false && typeof scope?.child === 'function'
        ? scope.child(`side-chat-${descriptor.id}`)
        : null;
    // 拆卸只跑一次：handle.dispose 和 scope 释放谁先到都走同一份
    function ownTeardown(teardown) {
        let pending = null;
        // 同步部分立刻执行（比如先存输入框），和原来直接调 dispose 的时序一致
        const run = reason => (pending ||= (async () => teardown(reason))());
        // 挂载途中 scope 已被释放时不再登记，控制器随后会直接调 handle.dispose
        if (childScope?.active) childScope.own(() => run(), 'side-chat-surface');
        return async (reason) => {
            await run(reason);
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
        // 标签描述符不带名字和头像，取助手配置；否则等首字的气泡上显示的是助手 ID。
        name: descriptor.parent.name || clonedConfig.name,
        avatarUrl: descriptor.parent.avatar || clonedConfig.avatarUrl,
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
    const { root, branchRailSlot, pedigreeBridge: pedigreeBridgeSlot, form, textarea, sendBtn, stopBtn, statusText, persistenceBadge, referenceList, modelPickerBtn, modelPopover, modelNameSpan, attachBtn, emoticonBtn, attachmentPreview } = shellOwner;
    textarea.value = descriptor.draft || '';

    let currentDescriptor = {
        ...descriptor,
        model: currentModel
    };

    // 父快照：来源话题的历史，首条消息发送前会重新截取
    let snapshotMessages = Array.isArray(descriptor.parentSnapshot) ? [...descriptor.parentSnapshot] : [];




    let pendingRun = null; // 刷新前那条还没存上的回复，由应用收着
    let reattached = null; // 它在画面上的气泡
    const unsavedReplies = new Set(); // 所有还没存上的回复 ID，含比 pendingRun 更早的
    const earlierRuns = new Set();
    let pendingWaiting = false; // 它还在生成或正在并入，先不能发送
    let isDisposed = false;
    let isHistoryLoaded = false;
    let isDeletingMessage = false;
    let isSavingMessageEdit = false;
    const pendingHistoryWrites = new Set();
    const replyScope = { itemType: 'agent', itemId: descriptor.child.itemId, topicId: descriptor.child.topicId };
    const childRef = [descriptor.child.itemId, 'agent', descriptor.child.topicId];
    // 回复是否归应用级宿主：终稿由主进程写入，窗口卸载只是不再看。
    let repliesHosted = false;
    const hostsKnown = Promise.resolve(chatCapabilities?.electronAPI?.getChatStreamHosts?.())
        .then(hosts => { repliesHosted = hosts?.side === true; }, () => {});
    // 归宿主时主进程随时可能写入终稿，内存里没有它或只有半截。整份保存只把这次的改动落到磁盘当前的历史上，途中变了就重来。
    // 逐个进行：同一条连改两次时，后改的后存。
    let lastSave = Promise.resolve();
    async function saveHistoryKeepingReply(history) {
        const before = liveConversation?.historyRef?.get?.() || [], unsaved = new Set(unsavedHere);
        await hostsKnown;
        if (!repliesHosted && !unsavedReplies.size) return repository.saveHistory(...childRef, history);
        // 删掉或改了宿主还在重试的那条：先接过来，免得它过后又按原样写回。
        const hosted = reattached?.unsavedId, pick = list => JSON.stringify(list.find(message => message?.id === hosted));
        if (hosted && pick(before) !== pick(history) && await takeOverUnsaved()) unsaved.add(hosted);
        const save = () => saveOntoDisk(history, before, unsaved);
        return lastSave = lastSave.then(save, save);
    }
    async function saveOntoDisk(history, before, unsaved) {
        for (let retries = 5; ; retries--) {
            const disk = await repository.getHistory(...childRef);
            if (!Array.isArray(disk)) throw new Error(disk?.error || '读取辅助对话历史失败');
            // 排队期间可能已经存上、放弃或被重新回复换掉
            const { merged, unseen } = mergeOntoDisk(history, before, disk, new Set([...unsaved].filter(id => unsavedHere.has(id))));
            let result;
            try {
                result = await repository.saveHistory(...childRef, merged, { expectedHistory: disk });
            } catch (error) {
                if (error?.code !== 'HISTORY_CONFLICT' || retries <= 0) throw error;
                continue;
            }
            for (const id of unsaved) if (before.some(message => message?.id === id)) unsavedHere.delete(id);
            // 界面还没有的，等手上的事做完再显示。
            if (!isDisposed) for (const id of unseen) if (!unsavedReplies.has(id)) void watchEarlierReply(chatCapabilities.electronAPI, id);
            return result;
        }
    }
    // 归宿主时窗口只取回执，不会在下一条存盘时顺带补上前一条，所以逐条记下界面自己没存上的回复。
    const unsavedHere = new Set();
    function clearUnsavedMark() {
        if (!repliesHosted || !hasUnsavedChanges || unsavedHere.size || isDisposed) return;
        discardUnsaved(activeSendController ? null : '就绪');
    }
    // 提问和没存上的回复一次写入：顺序正确，发给模型的上文也完整。
    function questionSaving() {
        let included = new Set();
        return {
            restoreUnsaved(persisted) {
                included = new Set(unsavedHere);
                return withMessages(persisted, liveConversation?.historyRef?.get?.() || [], included);
            },
            onQuestionSaved() {
                for (const id of included) unsavedHere.delete(id);
                clearUnsavedMark();
            },
        };
    }
    function saveOwnedHistory(history) {
        if (isDisposed) return Promise.reject(new Error('SIDE_CHAT_DISPOSED'));
        const pending = saveHistoryKeepingReply(history).then(result => { clearUnsavedMark(); return result; }); // 立即取改动前的内存历史作对照
        pendingHistoryWrites.add(pending);
        pending.then(() => pendingHistoryWrites.delete(pending), () => pendingHistoryWrites.delete(pending));
        return pending;
    }
    // 存的途中别的改动可能已经生效，存好后只换这次改的附件，不把旧快照放回内存。
    async function saveAttachments(nextHistory, ids) {
        const pick = history => new Map(history.filter(message => ids.has(message.id)).map(message => [message.id, message]));
        const was = pick(enhancedConversation.historyRef.get() || []), next = pick(nextHistory);
        await saveOwnedHistory(nextHistory);
        if (isDisposed) return;
        const history = (enhancedConversation.historyRef.get() || []).map(message => (next.has(message?.id)
            ? applyChange(was.get(message.id), next.get(message.id), message) : message));
        enhancedConversation.historyRef.set(history);
        for (const message of history) if (next.has(message?.id)) await renderer.updateMessageUI?.(message.id, message);
    }
    // 重新回复收尾时可能要把旧问答放回画面，这段时间不能另起一次发送
    let isRegenerating = false;
    let isComposing = false;
    let activeOperation = null;
    let activeSendController = null;
    let activeRound = null; // 正在进行的一轮，做完才兑现
    let submitInteractiveContent = null;
    let hasUnsavedChanges = false;
    let lastPersistenceError = null;
    let pendingSaveHistory = null;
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
        get references() { return references; },
        get hasUnsavedChanges() { return hasUnsavedChanges; },
        set hasUnsavedChanges(value) { hasUnsavedChanges = value; },
        get lastPersistenceError() { return lastPersistenceError; },
        set lastPersistenceError(value) { lastPersistenceError = value; },
        get pendingSaveHistory() { return pendingSaveHistory; },
        set pendingSaveHistory(value) { pendingSaveHistory = value; }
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

    const attachmentsOwner = createSideChatAttachments({
        chatCapabilities,
        descriptor,
        attachBtn,
        emoticonBtn,
        previewArea: attachmentPreview,
        textarea,
        dropTarget: root,
        getWindow: () => doc.defaultView,
        onChange: () => updateComposerState()
    });

    const scrollingOwner = createSideChatScrolling({
        store,
        doc,
        root
    });
    const { pinToBottomIfSticky } = scrollingOwner;

    const liveRegenerateProxy = (id) => liveRegenerate?.(id);
    const messageEditor = createSideChatMessageEditor({
        doc,
        getHistory: () => liveConversation?.historyRef?.get?.() || [],
        setHistory: (history) => liveConversation?.historyRef?.set?.(history),
        saveHistory: saveOwnedHistory,
        rerender: (messageId, text) => liveRenderer?.updateMessageContent?.(messageId, text),
        isBusy: () => isDisposed || isDeletingMessage || isSavingMessageEdit || form.hasAttribute('aria-busy'),
        onSavingChange: (pending) => { isSavingMessageEdit = pending; updateComposerState(); },
        toast: (message, type) => chatCapabilities?.uiHelper?.showToastNotification?.(message, type)
    });

    const forkDescriptor = {
        ...descriptor,
        onFork: async ({ forkLabel, forkMessageId }) => {
            if (activeSendController || isRegenerating || unsavedReplies.size) {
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

    const messageActionsOwner = createSideChatMessageActions({
        store,
        chatCapabilities,
        descriptor: forkDescriptor,
        doc,
        root,
        textarea,
        getHistory: () => liveConversation?.historyRef?.get?.() || [],
        saveHistory: saveOwnedHistory,
        removeMessage: (messageId) => liveRenderer?.removeMessageById?.(messageId, false),
        isBusy: () => isDisposed || isDeletingMessage || isSavingMessageEdit || form.hasAttribute('aria-busy'),
        onDeletingChange: (pending) => { isDeletingMessage = pending; updateComposerState(); },
        onComposerFilled: () => scheduleInputSave(),
        editMessage: (messageItem, message) => messageEditor.start(messageItem, message),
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
        persistenceBadge,
        repository: repository && { ...repository, saveHistory: (_itemId, _itemType, _topicId, history) => saveHistoryKeepingReply(history) },
        statusText,
        textarea,
        updateComposerState: (...args) => updateComposerState(...args),
        updateEmptyState: (...args) => updateEmptyState(...args),
        updateStatus: (...args) => updateStatus(...args),
        getConversation: () => enhancedConversation,
        getSurface: () => surface,
        saveDraft: (metadata, input) => composerDrafts.save(metadata, input)
    });
    const { needsSnapshotRefresh, refreshSnapshot, scheduleInputSave, flushInputSave, retryPersistence, discardUnsaved, loadHistoryFn } = persistenceOwner;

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




    if (!repository || typeof createRenderer !== 'function' || !chatManager) {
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
        handleSendMessage: (text) => submitInteractiveContent?.(text),
        shouldScrollToBottom: () => scrollingOwner.isSticky(),
    });

    const renderer = rendererOwner.renderer;
    liveRenderer = renderer;

    // Supply frozen parent snapshot context if present (P1 context inheritance)
    const enhancedConversation = Object.freeze({
        ...rendererOwner.conversation,
        getContextHistory: () => (currentDescriptor.contextMode === 'parent-snapshot' ? [...snapshotMessages] : [])
    });
    liveConversation = enhancedConversation;
    liveRegenerate = (id) => regenerate(id);

    const operations = createChatOperations({
        send: async (request) => {
            try {
                return await chatManager.sendMessage({
                    ...request,
                    conversation: enhancedConversation,
                    awaitTerminal: true,
                    onOperation(operation) {
                        activeOperation = operation;
                    },
                });
            } finally {
                activeOperation = null;
            }
        },
        cancel: async () => {
            activeSendController?.abort('side-chat-user-cancel');
            const operation = activeOperation;
            if (operation && typeof operation.cancel === 'function') {
                return await operation.cancel('side-chat-user-cancel');
            }
            return Boolean(activeSendController);
        }
    });

    const surface = createChatSurface({
        root,
        renderer,
        repository,
        focusTarget: textarea,
        mode: 'interactive',
        operations,
        disposeRenderer: () => rendererOwner.dispose(),
        conversation: enhancedConversation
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
                            const prevById = new Map((enhancedConversation.historyRef.get() || []).map(m => [m.id, m]));
                            enhancedConversation.historyRef.set(freshHistory);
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
                const historyNow = enhancedConversation.historyRef.get() || [];
                const touchedIds = new Set();
                const nextHistory = historyNow.map(msg => {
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
                    touchedIds.add(msg.id);
                    return { ...msg, attachments: nextAtts };
                });
                if (touchedIds.size > 0) {
                    await saveAttachments(nextHistory, touchedIds);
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
                    const historyNow = enhancedConversation.historyRef.get() || [];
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
                    if (hitMsgId) {
                        await saveAttachments(nextHistory, new Set([hitMsgId]));
                    }
                }
                return;
            }

            if (target.targetKind === 'message' && scopeMatchesSide && target.messageId) {
                const historyNow = enhancedConversation.historyRef.get() || [];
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
                if (hit) {
                    await saveAttachments(nextHistory, new Set([target.messageId]));
                    if (!isDisposed) {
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
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
        updateComposerState();
    });

    textarea.addEventListener('keydown', (e) => {
        // 生成中按 Esc 停止；只认输入框里的 Esc，不和侧栏里菜单、搜索的 Esc 抢
        if (e.key === 'Escape' && !isComposing && !e.defaultPrevented && (activeSendController || pendingWaiting)) {
            e.preventDefault();
            onStop();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !isComposing && e.keyCode !== 229) {
            e.preventDefault();
            form.requestSubmit();
        }
    });

    const onSubmit = async (event) => {
        event?.preventDefault?.();
        // 还在生成时不再起第二次发送：它失败后的清理会清掉正在进行的那次，停止按钮随之消失
        if (isDisposed || !isHistoryLoaded || isDeletingMessage || isSavingMessageEdit || isRegenerating || activeSendController || form.hasAttribute('aria-busy')) return;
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
            if (isDisposed || form.hasAttribute('aria-busy')) return;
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
        const pickedAttachments = attachmentsOwner.take();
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

        // 用户消息被撤回（未发出/发送失败）时才把草稿和引用放回输入框
        await trackRound(runSend(payload, submittedAttachments, () => {
            // 生成期间输入框可用，撤回时用户可能已经写了下一句：放回的提问接在前面，两段都不丢
            if (submittedText) textarea.value = textarea.value ? `${submittedText}\n${textarea.value}` : submittedText;
            for (const ref of submittedReferences) {
                if (!references.some(r => r.id === ref.id)) references.unshift(ref);
            }
            attachmentsOwner.restore(pickedAttachments);
            renderReferences();
            scheduleInputSave();
        }));
    };
    function trackRound(round) {
        activeRound = round;
        const done = () => { if (activeRound === round) activeRound = null; };
        round.then(done, done);
        return round;
    }

    async function runSend(payload, submittedAttachments, restoreDraft, replacedMessageIds = []) {
        // 停止按钮从准备阶段就可用：父快照、落盘和请求组装也属于这一轮。
        const sendController = new (doc.defaultView?.AbortController || AbortController)();
        activeSendController = sendController;
        messageEditor.close();
        // 输入框不禁用，和主聊一样：焦点留在原处，生成期间可以先写下一句（回车被上面的忙碌判断挡住），Esc 停止
        form.setAttribute('aria-busy', 'true');
        attachmentsOwner.setDisabled(true);
        sendBtn.hidden = true;
        stopBtn.hidden = false;
        updateStatus('生成中...');
        // 和主聊一致：自己发出的消息总是滚到底部跟随
        scrollingOwner.resume();
        pinToBottomIfSticky();

        // 已经进入历史的一轮（例如中途停止）不再回填，避免重复发送。只看这次新增的用户消息：
        // 以前发过同样的文字（比如「继续」）不代表这一轮还在，否则这次的草稿、附件和引用会一起丢掉
        const userMessagesBefore = new Set((enhancedConversation?.historyRef?.get?.() || [])
            .filter(msg => msg?.role === 'user').map(msg => msg.id ?? msg));
        const restoreDraftIfRetracted = () => {
            const history = enhancedConversation?.historyRef?.get?.() || [];
            if (history.some(msg => msg?.role === 'user' && !isContextCheckpoint(msg) && !userMessagesBefore.has(msg.id ?? msg))) return;
            restoreDraft();
        };

        const hostedUnsaved = reattached?.unsavedId;
        try {
            if (needsSnapshotRefresh()) await refreshSnapshot();
            if (sendController.signal.aborted) {
                restoreDraftIfRetracted();
                updateStatus('已取消', 'normal', 'cancelled');
                return;
            }
            const result = await surface.sendMessage({
                content: payload,
                attachments: submittedAttachments,
                input: textarea,
                domRenderer: surface.renderer,
                signal: sendController.signal,
                replacedMessageIds,
                ...(repliesHosted || unsavedReplies.size ? { keepConcurrentReply: true } : {}),
                ...(unsavedHere.size ? questionSaving() : {}),
                ...(hostedUnsaved ? { withUnsavedReply: saved => withMessages(saved,
                    enhancedConversation.historyRef.get() || [], new Set([hostedUnsaved])) } : {}),
                propagateError: true
            });

            const terminalType = result?.terminal?.event?.type;
            if (terminalType === 'cancelled' || terminalType === 'discarded') {
                restoreDraftIfRetracted();
                updateStatus('已取消', 'normal', 'cancelled');
            } else if (terminalType === 'failed') {
                const transportErr = result.terminal.event.outcome?.transport?.error;
                const persistenceErr = result.terminal.event.outcome?.persistence?.error;
                const err = transportErr || persistenceErr || '连接中断';
                if (!persistenceErr) {
                    restoreDraftIfRetracted();
                    updateStatus(`发送失败：${err?.message || err}`, 'error');
                } else {
                    hasUnsavedChanges = true;
                    const failed = result.messageId ?? enhancedConversation?.historyRef?.get?.()?.findLast?.(msg => msg?.role === 'assistant')?.id;
                    if (repliesHosted && failed) unsavedHere.add(failed);
                    lastPersistenceError = persistenceErr;
                    const inMem = enhancedConversation?.historyRef?.get?.();
                    if (Array.isArray(inMem) && inMem.length > 0) {
                        pendingSaveHistory = [...inMem];
                    }
                    persistenceBadge.hidden = false;
                    persistenceBadge.textContent = '保存失败 (点击重试)';
                    updateStatus('已生成但保存失败', 'error');
                }
            } else if (repliesHosted && unsavedHere.size) {
                updateStatus('已生成但保存失败', 'error'); // 更早那条还没存上，保留提示和重试
            } else {
                hasUnsavedChanges = false;
                pendingSaveHistory = null;
                lastPersistenceError = null;
                persistenceBadge.hidden = true;
                updateStatus('就绪');
            }
        } catch (error) {
            restoreDraftIfRetracted();
            updateStatus(`发送失败：${error.message}`, 'error');
        } finally {
            if (activeSendController === sendController) activeSendController = null;
            if (!isDisposed) {
                form.removeAttribute('aria-busy');
                sendBtn.hidden = false;
                stopBtn.hidden = true;
                updateComposerState();
                updateEmptyState();
                pinToBottomIfSticky();
                if (reattached?.unsavedId) void showUnsaved(); // 这一轮的结果不能盖掉它的提示
            }
        }
    }

    // 重新回复：截掉这条回答对应的提问及其后的所有消息，再用侧栏自己的模型和上下文把提问重新发出
    async function regenerate(assistantId) {
        if (isDisposed || !isHistoryLoaded || isDeletingMessage || isSavingMessageEdit || isRegenerating || activeSendController || form.hasAttribute('aria-busy')) return;
        isRegenerating = true;
        try {
            await trackRound(regenerateNow(assistantId));
        } finally {
            isRegenerating = false;
        }
    }

    async function regenerateNow(assistantId) {
        if (!currentModel) {
            updateStatus('请先选择模型', 'error');
            return;
        }
        const history = enhancedConversation.historyRef.get() || [];
        const answerIndex = history.findIndex(m => m?.id === assistantId);
        let questionIndex = answerIndex - 1;
        while (questionIndex >= 0 && history[questionIndex]?.role !== 'user') questionIndex--;
        if (answerIndex === -1 || questionIndex < 0) {
            updateStatus('找不到这条回答对应的提问', 'error');
            return;
        }
        const question = history[questionIndex];
        const text = typeof question.content === 'string' ? question.content : (question.content?.text || '');
        const attachments = (Array.isArray(question.attachments) ? question.attachments : [])
            .filter(att => att?.hiddenInContext !== true)
            .map(att => ({
                file: { name: att.name, type: att.type, size: att.size },
                localPath: att.src,
                originalName: att.name,
                isLiveReference: att.isLiveReference === true || att._fileManagerData?.isLiveReference === true,
                ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                _fileManagerData: att._fileManagerData || {}
            }));
        const removed = history.slice(questionIndex);
        if (removed.some(msg => msg.id === reattached?.unsavedId)) await takeOverUnsaved();
        if (isDisposed) return;
        const unsavedRemoved = removed.map(msg => msg.id).filter(id => unsavedHere.delete(id)); // 正在换掉的不能再被别的保存写回
        for (const msg of removed) renderer.removeMessageById(msg.id, false);
        enhancedConversation.historyRef.set(history.slice(0, questionIndex));
        updateEmptyState();
        // 这里不先保存截短的历史：旧问答由新提问落盘时一并换掉，在那之前失败或停止，磁盘保持原样。
        // 不能先删再写回，数据服务会把刚消失的消息 ID 记为已删除，写回后仍会被清掉。
        await runSend(text, attachments, () => {}, removed.map(msg => msg.id));
        if (isDisposed) return;
        const current = enhancedConversation.historyRef.get() || [];
        const keptIds = new Set(history.slice(0, questionIndex).map(msg => msg.id));
        if (current.some(msg => msg?.role === 'user' && !keptIds.has(msg.id) && !isContextCheckpoint(msg))) { clearUnsavedMark(); return; }
        // 新提问没有存下来，把原来的问答放回画面
        enhancedConversation.historyRef.set([...current, ...removed]);
        for (const msg of removed) await renderer.renderMessage(msg, true);
        if (unsavedRemoved.length) {
            for (const id of unsavedRemoved) unsavedHere.add(id);
            hasUnsavedChanges = true;
            persistenceBadge.hidden = false;
        }
        updateEmptyState();
    }

    // 消息里的交互按钮：和主聊一样只发这段文本，不覆盖、也不带上输入框里还没发出去的草稿、引用和附件
    submitInteractiveContent = (text) => {
        if (isDisposed) return;
        const notify = (message) => chatCapabilities?.uiHelper?.showToastNotification?.(message, 'warning');
        if (activeSendController || isRegenerating || isDeletingMessage || isSavingMessageEdit || !isHistoryLoaded || form.hasAttribute('aria-busy')) {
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

    const onStop = async () => {
        // 点停止后按钮会藏起来，焦点不能丢在 body 上
        if (doc.activeElement === stopBtn) textarea.focus();
        activeSendController?.abort('side-chat-user-cancel');
        updateStatus('正在停止...');
        if (pendingWaiting) await stopPendingRun();
        else await surface.cancelMessage();
    };

    // 窗口刷新后，归应用级宿主的上一条回复可能还在生成：用快照接回正文继续显示，存上后以磁盘上的终稿收尾。
    const stopPendingRun = () => Promise.resolve(chatCapabilities.electronAPI.interruptVcpRequest({
        messageId: pendingRun.messageId, closeLocal: true,
    })).catch(error => console.warn('[SideChat] stop failed', error));
    async function watchPendingRun() {
        const chatAPI = chatCapabilities?.electronAPI;
        if (typeof chatAPI?.subscribeChatStream !== 'function') return;
        let checked = false, held = false;
        const release = () => { if (held) { form.removeAttribute('aria-busy'); updateComposerState(); } };
        // 历史读完还没查清上一条是否在生成（请求刚登记就刷新）：先拦住发送。
        void Promise.resolve().then(() => loadPromise).then(() => {
            if (checked || isDisposed) return;
            held = true;
            form.setAttribute('aria-busy', 'true');
            updateComposerState();
        });
        let run, failed = false;
        const reply = createReattachedReply({ store, surface, renderer, conversation: enhancedConversation, selectedItem, topicId: descriptor.child.topicId, loaded: () => loadPromise });
        try {
            run = await observeChatRun({ chatAPI, level: 3, onFacts: reply.project, target: {
                itemType: 'agent', itemId: descriptor.child.itemId, topicId: descriptor.child.topicId,
            }, onEvent: event => { if (event.type === 'persist_failed') { failed = true; void showUnsaved(); } } });
        } catch (error) { release(); throw error; } finally { checked = true; }
        if (!run) {
            if (held && !isDisposed) await loadHistoryFn().catch(() => {});
            release();
            return;
        }
        if (isDisposed) { run.dispose(); return; }
        pendingRun = run;
        reattached = reply;
        reply.attach(run);
        unsavedReplies.add(run.messageId);
        for (const id of run.earlier) void watchEarlierReply(chatAPI, id);
        setPendingWaiting(true);
        if (run.failed || failed) void showUnsaved();
        const event = await run.done;
        await loadPromise;
        // 没存上时已放开输入，可能正在发送或编辑：等这一步做完再并入。
        while (!isDisposed && !pendingWaiting && isOccupied()) await new Promise(resolve => setTimeout(resolve, 100));
        if (isDisposed) return;
        // 先并入再放开：重读会换掉整份历史，不能冲掉这期间提交的提问。
        setPendingWaiting(true);
        const takenOver = reattached !== reply;
        if (event?.type === 'committed') await showSavedReply(run.messageId, reply);
        else if (!takenOver) await reply.withdraw();
        if (isDisposed) return;
        pendingRun = reattached = null;
        unsavedReplies.delete(run.messageId);
        setPendingWaiting(false);
        updateEmptyState();
        if (event?.type === 'withdrawn' && event.error && !takenOver) updateStatus(`上一条回复没有生成：${event.error}`, 'error');
        updateComposerState();
    }

    const isOccupied = () => Boolean(activeSendController) || isRegenerating || isDeletingMessage
        || isSavingMessageEdit || messageEditor.isEditing() || form.hasAttribute('aria-busy');
    // 比 pendingRun 更早、也没存上的回复：不拦发送，存上后并入。
    async function watchEarlierReply(chatAPI, messageId) {
        unsavedReplies.add(messageId);
        const run = await observeChatRun({ chatAPI, target: messageId }).catch(() => null);
        if (run) {
            earlierRuns.add(run);
            if (isDisposed) run.dispose();
            await run.done;
            earlierRuns.delete(run);
        }
        await loadPromise;
        while (!isDisposed && isOccupied()) await new Promise(resolve => setTimeout(resolve, 100));
        if (isDisposed) return;
        form.setAttribute('aria-busy', 'true');
        updateComposerState();
        await showSavedReply(messageId);
        if (isDisposed) return;
        unsavedReplies.delete(messageId);
        form.removeAttribute('aria-busy');
        updateComposerState();
    }

    function setPendingWaiting(waiting) {
        pendingWaiting = waiting;
        if (waiting) form.setAttribute('aria-busy', 'true');
        else form.removeAttribute('aria-busy');
        sendBtn.hidden = waiting;
        stopBtn.hidden = !waiting;
        updateComposerState();
    }
    // 没存上：放开输入，继续等应用补存。
    async function showUnsaved() {
        const run = pendingRun, reply = reattached;
        await loadPromise;
        const shown = await reply?.settleUnsaved();
        if (isDisposed || !run || pendingRun !== run || reattached !== reply || activeSendController) return;
        if (pendingWaiting) setPendingWaiting(false);
        if (shown && !reply.unsavedId) return; // 等待期间已经存上
        if (shown) {
            persistenceBadge.hidden = false;
            persistenceBadge.textContent = '保存失败 (点击重试)';
        }
        updateStatus(`上一条回复还没存上，应用会每分钟重试${shown ? '' : '，存上后显示在这里'}`, 'error');
    }
    // 催宿主再存一次。keepRetrying：仍没存上时由它接着每分钟重试，否则从此归窗口。
    const saveHosted = (id, keepRetrying) => Promise.resolve(chatCapabilities.electronAPI.topicAdmissionPersistAssistant(
        { itemType: 'agent', itemId: descriptor.child.itemId, topicId: descriptor.child.topicId },
        { ...(enhancedConversation.historyRef.get() || []).find(message => message?.id === id), id, role: 'assistant', keepRetrying },
    )).catch(error => ({ success: false, error: error.message }));
    /** 用户要动宿主还没存上的那条：宿主最后存一次，仍不成就归窗口，与刷新前的保存失败相同。返回是否归了窗口。 */
    async function takeOverUnsaved() {
        const reply = reattached, id = reply?.unsavedId;
        if (!id) return false;
        reattached = null; // 宿主随后发来的“不再负责”不能撤掉气泡
        const result = await saveHosted(id, false);
        if (isDisposed) return false;
        if (result?.success) { reattached ??= reply; return false; }
        reply.release();
        unsavedHere.add(id);
        hasUnsavedChanges = true;
        lastPersistenceError = new Error(result?.error || '保存失败');
        pendingSaveHistory = [...(enhancedConversation.historyRef.get() || [])];
        persistenceBadge.hidden = false;
        persistenceBadge.textContent = '保存失败 (点击重试)';
        updateStatus('已生成但保存失败', 'error');
        return true;
    }
    async function retryHosted() {
        updateStatus('正在重试保存...');
        const result = await saveHosted(reattached.unsavedId, true);
        if (!isDisposed && !result?.success) void showUnsaved();
    }
    /** 接回的气泡就地收尾，不重画整份历史。画面与磁盘的消息对不上时返回 false。 */
    async function settleReattached(messageId, reply) {
        let disk = null;
        const settled = await reply.settleSaved(async id => {
            disk = await repository.getHistory(...childRef).catch(() => null);
            return Array.isArray(disk) ? disk.find(message => message?.id === id) : null;
        }).catch(error => { console.warn('[SideChat] reattached reply could not settle', error); return false; });
        if (!settled) return false;
        if (isDisposed) return true;
        const live = enhancedConversation.historyRef.get() || [];
        const next = hasUnsavedChanges ? withMessages(live.filter(message => message?.id !== messageId), disk, new Set([messageId])) : disk;
        if (next.map(message => message?.id).join() !== live.map(message => message?.id).join()) return false;
        enhancedConversation.historyRef.set(next);
        if (!hasUnsavedChanges) {
            persistenceBadge.hidden = true;
            updateStatus('就绪');
        }
        return true;
    }
    async function showSavedReply(messageId, reply = null) {
        if (reply && await settleReattached(messageId, reply)) return;
        if (isDisposed) return;
        const waiting = reattached !== reply && reattached?.unsavedId;
        // 这一轮的内容还没存下来时，磁盘不是最新的，只并入那一条。
        if (!hasUnsavedChanges && !waiting) {
            persistenceBadge.hidden = true;
            return loadHistoryFn().catch(() => {});
        }
        try {
            const disk = await repository.getHistory(...childRef);
            const live = enhancedConversation.historyRef.get() || [];
            const merged = withMessages(live, disk, new Set([messageId]));
            if (isDisposed || merged === live) return;
            enhancedConversation.historyRef.set(merged);
            await renderer.renderHistory(merged);
            if (waiting) void showUnsaved();
        } catch (error) { console.warn('[SideChat] saved reply could not be shown', error); }
    }

    form.addEventListener('submit', onSubmit);
    stopBtn.addEventListener('click', onStop);

    if (persistenceBadge) {
        persistenceBadge.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (reattached?.unsavedId) await retryHosted();
            if (hasUnsavedChanges) await retryPersistence();
        });
        let confirmingDiscard = false;
        persistenceBadge.addEventListener('contextmenu', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (confirmingDiscard) return;
            confirmingDiscard = true;
            const uiHelper = chatCapabilities?.uiHelper;
            const discarding = pendingSaveHistory;
            try {
                const confirmed = await uiHelper?.showConfirmDialog?.(
                    '这些消息还没有保存，关闭标签页后将丢失。', '放弃未保存的消息？', '放弃', '取消', true
                );
                // 确认期间可能又有新回复保存失败，那一份不在这次确认范围内
                if (!confirmed || isDisposed) return;
                if (reattached?.unsavedId) { if (!await takeOverUnsaved()) return; }
                else if (!hasUnsavedChanges || discarding !== pendingSaveHistory) return;
                chatCapabilities?.electronAPI?.leaveChatStream?.(replyScope, [...unsavedHere]);
                unsavedHere.clear();
                discardUnsaved();
                uiHelper.showToastNotification?.('已放弃未保存的历史更改', 'info');
            } finally {
                confirmingDiscard = false;
            }
        });
    }

    // 先登记观察再读历史：读到的历史里没有这条回复时，一定等得到它存上的通知。
    const watchingPendingRun = watchPendingRun();
    const loadPromise = loadHistoryFn().catch(() => {});
    watchingPendingRun.catch(error => console.warn('[SideChat] pending reply watch failed', error));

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
                if (activeSendController || isRegenerating) {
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
                        chatCapabilities?.uiHelper?.showToastNotification?.('来源分支正在处理消息或有未保存记录，请稍后再开分支', 'warning');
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
        // 发送、重新回复、删除、未保存、带附件或正在编辑时为 true（侧聊按 keep 不休眠，这里只报告忙碌）
        isBusy() {
            return !isDisposed && (Boolean(activeSendController) || unsavedReplies.size > 0 || isRegenerating || isDeletingMessage
                || hasUnsavedChanges || attachmentsOwner.count > 0 || messageEditor.isEditing()
                || form.hasAttribute('aria-busy'));
        },
        // 仅报告真正在途的请求/重生成/持久化写盘和没存上的回复，排除纯草稿/附件/编辑框状态，供主窗口关闭守卫使用
        hasActiveOperation() {
            return !isDisposed && (Boolean(activeSendController) || unsavedReplies.size > 0 || isRegenerating || isDeletingMessage
                || isSavingMessageEdit || pendingHistoryWrites.size > 0 || hasUnsavedChanges
                || form.hasAttribute('aria-busy'));
        },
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
        getUnsavedStatus() {
            return { hasUnsavedChanges, error: lastPersistenceError };
        },
        async retryPersistence() {
            return await retryPersistence();
        },
        discardUnsaved() {
            unsavedHere.clear();
            discardUnsaved();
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
            if (hasUnsavedChanges) {
                return refuseUnsaved();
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
            if (pendingWaiting) await stopPendingRun();
            // Cancel active operation and wait for settlement
            if (activeSendController) {
                activeSendController.abort('side-chat-closed');
                try {
                    await surface.cancelMessage();
                } catch {}
            }
            // 分支关掉还能重开：这一轮可能正在保存，等它有了结果再看有没有没存上的。根侧聊的记录随后删除，不必等。
            if (isBranch) {
                await activeRound?.catch(() => {});
                if (hasUnsavedChanges) return refuseUnsaved();
            }
            return { closed: true };
        },
        dispose: (reason = 'side-chat-unmounted') => releaseSurface(reason)
    });

    function refuseUnsaved() {
        chatCapabilities?.uiHelper?.showToastNotification?.('无法关闭标签页：存在未保存的历史记录。请点击保存徽标重试，或右键点击徽标放弃更改。', 'warning');
        return { closed: false, reason: 'UNSAVED_CHANGES' };
    }

    async function teardownSurface(reason) {
        if (isDisposed) return;
        const keepReply = reason === 'window-unload' && repliesHosted && activeOperation?.streaming === true;
        const draftFlush = flushInputSave();
        isDisposed = true;
        if (reason !== 'window-unload') chatCapabilities?.electronAPI?.leaveChatStream?.(replyScope);
        reattached?.release();
        pendingRun?.dispose();
        for (const run of earlierRuns) run.dispose();
        let cancelPromise = Promise.resolve();
        if (activeSendController && !keepReply) {
            activeSendController.abort('side-chat-unmounted');
            cancelPromise = Promise.resolve(surface.cancelMessage()).catch(() => {});
        }
        await cancelPromise;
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
        // surface.dispose 会停止在途的发送；页面即将消失，留着不拆。
        if (keepReply) return;
        await surface.dispose();
        container.replaceChildren();
    }
    const releaseSurface = ownTeardown(teardownSurface);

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
        async mountTab(descriptor, container, { scope: viewScope = null } = {}) {
            ownerDocument ||= container.ownerDocument;
            const storedInput = draftStore.read(descriptor).input;
            if (storedInput) descriptor = { ...descriptor, ...storedInput };
            // 控制器给了 view scope 就挂在它下面，否则退回 provider 自己的 scope
            const handle = await mountSurface(container, { descriptor, chatCapabilities, scope: viewScope || scope, draftStore });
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
