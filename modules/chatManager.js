// modules/chatManager.js
import {
    buildDefaultMessageContent,
    createSingleChatRequestOrchestrator,
    updateFirstTextPart,
} from './chat/singleChatRequestOrchestrator.js';
import { equalHistoryJson } from './chat/historyJsonEquality.js';
import { publishConversationSelection } from './ui-system/sources/conversation-current.js';
import { createContextCompactionService, shouldCompactContext, contextExceedsCompactableBudget, preflightContextSend, assertContextWithinLimit, providerUsageAnchor } from './chat/contextCompactionService.js';
import { effectiveContextHistory, isContextCheckpoint, summarizeCompactionInput } from './chat/contextCompactionState.js';
import {
    ensureAttachmentClientEditUid,
    getAttachmentIdentityKey,
    reconcileAttachmentsOrder,
    seedAndReconcileMessageAttachments,
    toMessageAttachment,
    toComposerAttachment,
    cloneAttachmentForCopy,
} from './renderer/attachmentSortable.js';

// 上游接受中止后等它自己收尾的上限；过了仍没有终态就在本地停止，保留已收到的部分
const INTERRUPT_SETTLE_MS = 3000;
const settlesWithin = (promise, ms) => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
});
function joinAgentTopicHistoryPath(agentDataPath, topicId) {
    const base = String(agentDataPath || '').replace(/[\\/]+$/, '');
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    return `${base}${sep}topics${sep}${topicId}${sep}history.json`;
}

export const chatManager = (() => {
    // --- Private Variables ---
    let electronAPI;
    let uiHelper;
    let messageRenderer;
    let chatDomRenderer;
    let itemListManager;
    let topicListManager;
    let groupRenderer;
    let streamProjection;
    let interruptCapability;

    // References to state in renderer.js
    let currentSelectedItemRef;
    let currentTopicIdRef;
    let currentChatHistoryRef;
    let attachedFilesRef;
    let globalSettingsRef;
    let chatContext;
    let chatRepository;
    let historyMutationAuthority;
    let streamConsumerRegistry;
    let singleChatRequestOrchestrator;
    const inFlightTopicSummaries = new Set();
    const topicSummaryRetryState = new Map();
    let contextCompactionService;
    let compactionFlowlock;
    const streamCompactionRequests = new Map();
    const streamBoundaryChecks = new Map();

    function releaseFlowlockLease(intent) {
        if (!intent || intent.flowlockLeaseReleased) return;
        intent.flowlockLeaseReleased = true;
        compactionFlowlock?.resumeAfterContextCompaction?.(intent.flowlockLease);
    }

    function signalRelayCancellation(intent) {
        if (!intent) return;
        intent.cancelled = true;
        if (!intent.relay || !intent.handoffStarted || intent.cancelSignal) return;
        const scope = { itemType: 'agent', itemId: intent.itemId, topicId: intent.topicId };
        try {
            if (typeof electronAPI.topicAdmissionCancelRelay !== 'function') {
                throw new Error('宿主缺少进行中中继取消能力');
            }
            intent.cancelSignal = Promise.resolve(
                electronAPI.topicAdmissionCancelRelay(scope, intent.admissionToken)
            ).then(receipt => {
                if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '中继取消未确认');
                // accepted is a signal receipt, not a durable-pause acknowledgement.
                return receipt;
            }).catch(error => {
                console.error('[AdmissionRelay] cancellation signal failed', error);
                uiHelper?.showToastNotification?.(`中继取消未确认：${error.message}，请核对话题状态。`, 'error');
            });
        } catch (error) {
            console.error('[AdmissionRelay] cancellation signal failed', error);
            uiHelper?.showToastNotification?.(`中继取消未确认：${error.message}，请核对话题状态。`, 'error');
        }
    }

    // 发出去的草稿留一份（原样的文字和附件对象），按停止撤回时放回输入框。
    // 只留最近几条：撤回只针对刚发出的、或还在排队没入场的消息。
    const SENT_DRAFT_LIMIT = 20;
    const sentDrafts = new Map();
    const inFlightAttachmentMutationsByMessage = new Map();
    function rememberSentDraft(messageId, draft) {
        if (!messageId) return;
        sentDrafts.delete(messageId);
        sentDrafts.set(messageId, { ...draft, sentAt: Date.now() });
        while (sentDrafts.size > SENT_DRAFT_LIMIT) sentDrafts.delete(sentDrafts.keys().next().value);
    }
    function getSentDraft(messageId) {
        return sentDrafts.get(messageId) || null;
    }
    // 按下发送先放出用户气泡，检查和存盘在后面做。存盘确认或撤回之前，这里记着它属于哪个话题。
    const optimisticSends = new Map(); // messageId -> { itemId, itemType, topicId }
    function isScopeVisible(scope) {
        const item = currentSelectedItemRef.get();
        return item?.id === scope?.itemId && item?.type === scope?.itemType && currentTopicIdRef.get() === scope?.topicId;
    }
    function retractOptimisticSend(messageId) {
        const scope = optimisticSends.get(messageId);
        if (!scope) return false;
        optimisticSends.delete(messageId);
        if (isScopeVisible(scope)) {
            messageRenderer?.removeMessageById?.(messageId, false);
            currentChatHistoryRef.set(currentChatHistoryRef.get().filter(message => message.id !== messageId));
        }
        return true;
    }
    // 主进程带回已存盘的那一条：同一个气泡直接转正，不必为它重读整份历史。返回 false 时由调用方照常同步。
    function confirmOptimisticSend(scope, message) {
        if (!message?.id || !optimisticSends.delete(message.id) || !isScopeVisible(scope)) return false;
        const history = currentChatHistoryRef.get();
        if (!history.some(entry => entry.id === message.id)) return false;
        currentChatHistoryRef.set(history.map(entry => (entry.id === message.id ? message : entry)));
        return true;
    }
    // 没能马上入场的消息（话题正忙、已暂停）由暂挂队列显示，撤掉气泡，避免同一条出现两次。
    function reconcileOptimisticSends(entries) {
        for (const entry of entries || []) {
            if (!entry?.committed && optimisticSends.has(entry?.message?.id)
                && (['recovered', 'failed', 'uncertain'].includes(entry.state)
                    || (entry.state === 'queued' && entry.deferred !== false))) retractOptimisticSend(entry.message.id);
        }
    }
    // 等气泡画出来再做后面的检查；窗口在后台时没有帧，由定时器放行。
    function waitForNextPaint() {
        return new Promise(resolve => {
            const timer = setTimeout(resolve, 60);
            globalThis.requestAnimationFrame?.(() => setTimeout(() => { clearTimeout(timer); resolve(); }, 0));
        });
    }

    // 消息里的附件换回输入框的形状
    const toDraftAttachment = ({ src, name, type, size, isLiveReference, _fileManagerData = {} }) => ({
        originalName: name, localPath: src, file: { name, type, size }, _fileManagerData,
        ...(isLiveReference ? { isLiveReference } : {}),
    });
    // 把撤回的消息放回输入框：没有草稿留底的（刷新过窗口），用消息里的文字和附件。输入框里已经写了新的，放回的接在前面，两段都不丢。
    // 给出 scope 且该话题已不在前台时，放回它自己的草稿，不动当前输入框。
    function restoreSentDrafts(messages, scope = null) {
        const { messageInput } = elements;
        if (!messageInput || !Array.isArray(messages) || messages.length === 0) return false;
        const texts = [];
        const files = [];
        for (const message of messages) {
            retractOptimisticSend(message?.id);
            const draft = sentDrafts.get(message?.id);
            sentDrafts.delete(message?.id);
            const text = draft ? draft.content : (typeof message?.content === 'string' ? message.content : '');
            if (text) texts.push(text);
            files.push(...(draft?.attachedFiles ?? message?.attachments?.map(toDraftAttachment) ?? []));
        }
        if (!texts.length && !files.length) return false;
        const mergeText = current => {
            const keepTrailingCurrent = Boolean(
                current
                && !(current.trim() === CANVAS_PLACEHOLDER && texts.some(text => text.includes(CANVAS_PLACEHOLDER)))
            );
            return [...texts, ...(keepTrailingCurrent ? [current] : [])].join('\n\n');
        };
        if (scope && mainRendererFunctions.updateInactiveDraft?.(scope, draft => ({
            text: mergeText(draft.text),
            attachments: [...files, ...draft.attachments],
        }))) return true;
        messageInput.value = mergeText(messageInput.value);
        if (files.length) attachedFilesRef.set([...files, ...(attachedFilesRef.get() || [])]);
        mainRendererFunctions.updateAttachmentPreview?.();
        notifyMessageInputChanged(messageInput);
        messageInput.focus?.();
        return true;
    }

    function cancelStreamAdmissionRelay(messageId) {
        const checking = streamBoundaryChecks.get(messageId);
        const intent = streamCompactionRequests.get(messageId);
        if (!messageId) return false;
        if (checking) checking.cancelled = true;
        else streamBoundaryChecks.set(messageId, { cancelled: true });
        signalRelayCancellation(intent);
        return true;
    }

    async function prepareStreamCompressionReady({ messageId, context, text, tool_calls, isActive = () => true }) {
        const isStreamActive = () => !disposed && isActive()
            && streamProjection?.isMessageActive?.(messageId) !== false;
        if (!isStreamActive() || !context?.admissionToken
            || context.isGroupMessage || context.groupId || !context.agentId || !context.topicId
            || /^sidechat_[0-9]+_[0-9a-f]+$/.test(context.topicId)
            || typeof electronAPI.setToolLoopCompressionReady !== 'function') return;
        let needed = false;
        if (globalSettingsRef.get().enableContextCompaction === true) {
            const selected = currentSelectedItemRef.get();
            const visible = selected?.id === context.agentId && selected.type === 'agent'
                && currentTopicIdRef.get() === context.topicId;
            const config = visible ? (selected.config || selected) : await electronAPI.getAgentConfig(context.agentId);
            if (!isStreamActive()) return;
            const history = visible ? currentChatHistoryRef.get()
                : await getHistory(context.agentId, 'agent', context.topicId);
            if (!isStreamActive()) return;
            const limit = Number(config?.contextTokenLimit);
            if (Array.isArray(history) && Number.isFinite(limit) && limit > 0) {
                const effective = effectiveContextHistory(history.filter(message => message.id !== messageId));
                needed = contextExceedsCompactableBudget([...effective, { role: 'assistant', content: text, tool_calls }], config.systemPrompt || '', limit);
            }
        }
        if (isStreamActive() && !streamCompactionRequests.has(messageId)) {
            await electronAPI.setToolLoopCompressionReady(messageId, needed);
        }
    }

    async function checkStreamContextBudget({ messageId, context, text, tool_calls, decision, cancelStream, isActive = () => true, hasNewText = () => false }) {
        const isStreamActive = () => !disposed && isActive()
            && streamProjection?.isMessageActive?.(messageId) !== false;
        if (!isStreamActive() || context?.isGroupMessage || context?.groupId
            || !context?.agentId || !context?.topicId
            || /^sidechat_[0-9]+_[0-9a-f]+$/.test(context.topicId)
            || streamCompactionRequests.has(messageId) || streamBoundaryChecks.has(messageId)) return;
        const canRelay = Boolean(context.admissionToken
            && typeof electronAPI.topicAdmissionRelay === 'function'
            && typeof electronAPI.topicAdmissionList === 'function');
        const compressionEnabled = decision ? decision.needsCompression === true
            : globalSettingsRef.get().enableContextCompaction === true;
        if (!canRelay && !compressionEnabled) return;
        const boundaryCheck = { cancelled: false };
        streamBoundaryChecks.set(messageId, boundaryCheck);
        try {
            const scope = { itemId: context.agentId, itemType: 'agent', topicId: context.topicId };
            let hasPending = canRelay && decision?.hasPending === true;
            if (canRelay && !decision) {
                const receipt = await electronAPI.topicAdmissionList(scope);
                if (boundaryCheck.cancelled || !isStreamActive()) return;
                if (!receipt?.success || !Array.isArray(receipt.entries)) {
                    throw new Error(receipt?.error || '无法核对工具返回处暂挂消息');
                }
                const entries = receipt.entries.filter(entry => entry.scope?.itemType === 'agent'
                    && entry.scope.itemId === scope.itemId && entry.scope.topicId === scope.topicId);
                hasPending = !entries.some(entry => ['recovered', 'failed', 'uncertain'].includes(entry.state))
                    && entries.some(entry => entry.state === 'queued' && !entry.kind && !entry.committed);
            }
            let needsCompression = compressionEnabled && decision?.needsCompression === true;
            if (compressionEnabled && !decision) {
                const selected = currentSelectedItemRef.get();
                const visible = selected?.id === scope.itemId && selected.type === 'agent'
                    && currentTopicIdRef.get() === scope.topicId;
                const config = visible ? (selected.config || selected) : await electronAPI.getAgentConfig(scope.itemId);
                if (boundaryCheck.cancelled || !isStreamActive()) return;
                const history = visible ? currentChatHistoryRef.get() : await getHistory(scope.itemId, 'agent', scope.topicId);
                if (boundaryCheck.cancelled || !isStreamActive()) return;
                if (Array.isArray(history)) {
                    const effective = effectiveContextHistory(history.filter(message => message.id !== messageId));
                    const limit = Number(config?.contextTokenLimit);
                    needsCompression = Number.isFinite(limit) && limit > 0
                        && contextExceedsCompactableBudget([...effective, { role: 'assistant', content: text, tool_calls }], config.systemPrompt || '', limit);
                }
            }
            if (!isStreamActive() || boundaryCheck.cancelled || streamCompactionRequests.has(messageId)
                || (!hasPending && !needsCompression)) return;
            // 核对期间模型已经接着写了，插话就留在队列里，等下一次工具返回或回复结束，不在正文中间打断。
            if (!decision && !needsCompression && hasNewText()) return;
            // The adapter installs the durable handover before exposing this capability.
            const relay = canRelay && typeof finishStreamAdmissionRelay === 'function';
            streamCompactionRequests.set(messageId, {
                ...scope, admissionToken: context.admissionToken,
                relay, needsCompression, hasPending,
            });
            const flowlockLease = compactionFlowlock?.suspendForContextCompaction?.(scope.itemId, scope.topicId);
            streamCompactionRequests.get(messageId).flowlockLease = flowlockLease || null;
            if (relay && flowlockLease) {
                compactionFlowlock?.markRelaySuspension?.(flowlockLease, context.admissionToken);
            }
            notifySendStateChanged();
            // Main already owns the interrupt, deadline and reader. Keep only the
            // local Flowlock/commit continuation until the durable writer moves.
            if (decision) return;
            let stopTimer;
            const intent = streamCompactionRequests.get(messageId);
            const settled = new Promise(resolve => {
                intent.resolveSettled = () => resolve({ settled: true });
            });
            const stillOwned = () => isStreamActive()
                && streamCompactionRequests.get(messageId) === intent;
            try {
                // Bound both the Stop acknowledgement and the remaining transport.
                // The timer never grants admission: local cancellation still persists first.
                const deadline = new Promise(resolve => {
                    stopTimer = setTimeout(() => resolve({ success: false, timedOut: true }), INTERRUPT_SETTLE_MS);
                });
                const result = await Promise.race([
                    Promise.resolve(interruptCapability?.interrupt?.(messageId)),
                    deadline,
                ]);
                if (!result?.success) {
                    if (stillOwned()) await cancelStream?.(messageId, 'tool-return-relay');
                } else {
                    if (!stillOwned()) return;
                    const outcome = await Promise.race([settled, deadline]);
                    if (outcome?.timedOut && stillOwned()) await cancelStream?.(messageId, 'tool-return-relay-settle-timeout');
                }
            } catch (error) {
                if (stillOwned()) await cancelStream?.(messageId, 'tool-return-relay');
            } finally {
                clearTimeout(stopTimer);
                delete intent.resolveSettled;
            }
        } finally {
            if (!boundaryCheck.cancelled && streamBoundaryChecks.get(messageId) === boundaryCheck) {
                streamBoundaryChecks.delete(messageId);
            }
        }
    }

    function abandonStreamContextCompaction({ messageId, event }) {
        streamCompactionRequests.get(messageId)?.resolveSettled?.();
        const checking = streamBoundaryChecks.get(messageId);
        if (checking) checking.cancelled = true;
        streamBoundaryChecks.delete(messageId);
        const intent = streamCompactionRequests.get(messageId);
        if (!intent || intent.finishing) return;
        releaseFlowlockLease(intent);
        streamCompactionRequests.delete(messageId);
        notifySendStateChanged();
        if (event?.outcome?.persistence?.error) {
            uiHelper?.showToastNotification?.('中止内容尚未保存，已取消自动压缩，请先处理保存失败。', 'error');
        }
    }

    async function finishStreamAdmissionRelay({ messageId, context }) {
        const intent = streamCompactionRequests.get(messageId);
        if (!intent?.relay) return false;
        intent.finishing = true;
        let handedOff = false;
        if (intent.admissionToken !== context?.admissionToken
            || intent.itemId !== context?.agentId || intent.topicId !== context?.topicId) {
            releaseFlowlockLease(intent);
            streamCompactionRequests.delete(messageId);
            notifySendStateChanged();
            throw new Error('中继归属与已保存终稿不匹配');
        }
        intent.resolveSettled?.();
        const scope = { itemType: 'agent', itemId: intent.itemId, topicId: intent.topicId };
        try {
            if (disposed || intent.cancelled) {
                // Do not regenerate after an explicit user cancellation.
                const receipt = await electronAPI.topicAdmissionRelease(scope, intent.admissionToken, { saved: true });
                if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '取消中继失败');
                return true;
            }
            if (intent.needsCompression) {
                const history = await getHistory(scope.itemId, 'agent', scope.topicId);
                if (disposed || intent.cancelled) {
                    const receipt = await electronAPI.topicAdmissionRelease(scope, intent.admissionToken, { saved: true });
                    if (!receipt?.success) throw new Error(receipt?.error || '取消中继失败');
                    return true;
                }
                await contextCompactionService.compact({
                    scope, history, settings: globalSettingsRef.get(),
                    onCommitted: () => syncHistoryFromFile(scope.itemId, 'agent', scope.topicId),
                });
            }
            if (disposed || intent.cancelled) {
                const receipt = await electronAPI.topicAdmissionRelease(scope, intent.admissionToken, { saved: true });
                if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '取消中继失败');
                return true;
            }
            intent.handoffStarted = true;
            const receipt = await electronAPI.topicAdmissionRelay(scope, intent.admissionToken, { saved: true });
            if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '工具返回中继交接失败');
            handedOff = true;
            return true;
        } catch (error) {
            try {
                await electronAPI.topicAdmissionUncertain(scope, intent.admissionToken, error.message || String(error));
            } catch (diagnosticError) {
                console.error('[AdmissionRelay] diagnostic failed', diagnosticError);
            }
            throw error;
        } finally {
            if (!handedOff) releaseFlowlockLease(intent);
            streamCompactionRequests.delete(messageId);
            notifySendStateChanged();
        }
    }

    function hasStreamAdmissionRelay(messageId) {
        return streamCompactionRequests.get(messageId)?.relay === true;
    }

    async function finishStreamContextCompaction({ messageId }) {
        const scope = streamCompactionRequests.get(messageId);
        if (!scope) return;
        scope.finishing = true;
        scope.resolveSettled?.();
        if (scope.cancelled) {
            releaseFlowlockLease(scope);
            streamCompactionRequests.delete(messageId);
            notifySendStateChanged();
            return;
        }
        let result;
        try {
            const history = await getHistory(scope.itemId, 'agent', scope.topicId);
            if (disposed || scope.cancelled) return;
            result = await contextCompactionService.compact({
                scope, history, settings: globalSettingsRef.get(),
                onCommitted: async () => {
                    await syncHistoryFromFile(scope.itemId, 'agent', scope.topicId);
                },
            });
        } catch (error) {
            uiHelper?.showToastNotification?.(`流式中止内容已保留，压缩失败：${error.message}`, 'error');
        } finally {
            releaseFlowlockLease(scope);
            streamCompactionRequests.delete(messageId);
            notifySendStateChanged();
        }
        if (!result || scope.cancelled || compactionFlowlock?.isAgentLocked?.(scope.itemId)) return;
        const selected = currentSelectedItemRef.get();
        if (disposed || selected?.id !== scope.itemId || selected.type !== 'agent'
            || currentTopicIdRef.get() !== scope.topicId) return;
        try {
            await handleSendMessage({
                content: result.message.content,
                attachments: [],
                checkpointMessageId: result.message.id,
                propagateError: true,
            });
        } catch (error) {
            uiHelper?.showToastNotification?.(`压缩快照已保存，自动接续失败：${error.message}`, 'error');
        }
    }

    async function prepareFlowlockContext({ agentId, topicId, history, agentConfig, prompt = '' }) {
        const scope = { itemId: agentId, itemType: 'agent', topicId };
        if (isContextCompacting(scope)) throw new Error('上下文正在压缩，心流心跳已挂起');
        if (globalSettingsRef.get().enableContextCompaction === true
            && shouldCompactContext(history, agentConfig, prompt)) {
            const result = await contextCompactionService.compact({
                scope, history, settings: globalSettingsRef.get(),
                onCommitted: async () => {
                    const item = currentSelectedItemRef.get();
                    if (item?.id === agentId && item.type === 'agent' && currentTopicIdRef.get() === topicId) {
                        await syncHistoryFromFile(agentId, 'agent', topicId);
                    }
                },
            });
            assertContextWithinLimit(result.history, agentConfig, prompt);
            return effectiveContextHistory(result.history);
        }
        if (globalSettingsRef.get().enableContextCompaction === true) assertContextWithinLimit(history, agentConfig, prompt);
        return effectiveContextHistory(history);
    }

    function currentCompactionScope() {
        const item = currentSelectedItemRef?.get?.();
        return { itemId: item?.id, itemType: item?.type, topicId: currentTopicIdRef?.get?.() };
    }

    function isContextCompacting(scope = currentCompactionScope()) {
        return contextCompactionService?.isBusy(scope) === true
            || [...streamCompactionRequests.values()].some(value => !value.cancelled && value.itemId === scope?.itemId
                && value.itemType === scope?.itemType && value.topicId === scope?.topicId);
    }

    function hasActiveWork() {
        if (contextCompactionService?.hasAnyBusy?.() === true) return true;
        if ([...streamCompactionRequests.values()].some(value => !value?.cancelled)) return true;
        if (pendingSendContexts.size > 0) return true;
        return false;
    }

    function cancelContextCompaction(scope = currentCompactionScope()) {
        let cancelled = contextCompactionService?.cancel?.(scope) === true;
        for (const value of streamCompactionRequests.values()) {
            if (value.itemId === scope?.itemId && value.itemType === scope?.itemType
                && value.topicId === scope?.topicId && !value.cancelled) {
                signalRelayCancellation(value);
                cancelled = true;
            }
        }
        notifySendStateChanged();
        return cancelled;
    }

    // Durable array order, not creation timestamps, owns floor positions.
    // Reuse mounted nodes so inserting a checkpoint does not rebuild old bubbles.
    function orderRenderedHistory(root, history) {
        const nodes = new Map(Array.from(root?.querySelectorAll?.('.message-item[data-message-id]') || [])
            .filter(node => node.parentNode === root)
            .map(node => [node.dataset.messageId, node]));
        let next = null;
        for (let index = history.length - 1; index >= 0; index--) {
            const node = nodes.get(history[index]?.id);
            if (!node) continue;
            if (node.nextSibling !== next) root.insertBefore(node, next);
            next = node;
        }
    }

    function getContextCompactionBlockReason(scope = currentCompactionScope(), { allowPendingSend = false } = {}) {
        if (scope.itemType !== 'agent' || !scope.topicId) return '请先打开一个单聊话题';
        if (!allowPendingSend && pendingSendContexts.has(`${scope.itemId}:${scope.topicId}`)) {
            return '该话题正在发送消息，请稍后压缩';
        }
        if (streamProjection?.snapshotConversation?.(scope)?.length) return '请等待当前回复结束后再压缩';
        return '';
    }

    async function compactContext(options = {}) {
        const scope = options.scope || currentCompactionScope();
        const blocked = getContextCompactionBlockReason(scope, options);
        if (blocked) throw new Error(blocked);
        const historyRef = options.historyRef || currentChatHistoryRef;
        const selectedRef = options.selectedRef || currentSelectedItemRef;
        const topicRef = options.topicRef || currentTopicIdRef;
        const target = options.renderTarget || messageRenderer;
        const isCurrent = () => selectedRef.get()?.id === scope.itemId
            && selectedRef.get()?.type === scope.itemType && topicRef.get() === scope.topicId;
        if (!isCurrent()) throw new Error('当前话题已切换，请重新选择压缩楼层');
        const result = await contextCompactionService.compact({
            scope,
            history: historyRef.get(),
            settings: globalSettingsRef.get(),
            throughMessageId: options.throughMessageId ?? null,
            onCommitted: async (history, message) => {
                if (!isCurrent()) return;
                historyRef.set([...history]);
                const node = await target?.renderMessage?.(message, options.throughMessageId != null);
                if (isCurrent()) {
                    orderRenderedHistory(node?.parentNode || elements.chatMessagesDiv, options.renderedHistoryRef?.get() || history);
                    const fidelity = message?.contextCompaction?.fidelity;
                    const continuity = message?.contextCompaction?.continuity;
                    const missing = Number.isFinite(fidelity?.total) ? fidelity.total - fidelity.preserved : 0;
                    const openDropped = Boolean(continuity?.applicable && continuity.windows > 0 && continuity.openIssuesDropped);
                    if (missing > 0 || openDropped) {
                        const detail = [
                            missing > 0 ? `快照缺失 ${missing} 个历史标识符` : null,
                            openDropped ? `旧快照 ${continuity.windows} 个未决项未再出现` : null,
                        ].filter(Boolean).join('；');
                        uiHelper?.showToastNotification?.(`上下文压缩完成，${detail}，展开压缩卡片查看明细`, 'warning');
                    } else {
                        uiHelper?.showToastNotification?.('上下文压缩完成', 'success');
                    }
                }
            },
        });
        // 手动压缩只提交快照；发送前压缩由原发送流程继续。
        return result;
    }

    function requireHistoryRepository() {
        if (!chatRepository) throw new Error('ChatRepository is required for chat history operations');
        return chatRepository;
    }

    function getHistory(itemId, itemType, topicId) {
        const repository = requireHistoryRepository();
        return repository.getHistory(itemId, itemType, topicId);
    }

    function saveHistory(itemId, itemType, topicId, history) {
        if (Array.isArray(history) && topicId) {
            const manager = topicListManager || window.topicListManager;
            manager?.updateTopicMessageCount?.(topicId, history.length, {
                itemId,
                itemType,
                isCurrent: String(topicId) === String(currentTopicIdRef?.get?.())
            });
        }
        if (historyMutationAuthority) {
            return historyMutationAuthority.replace({
                itemId,
                itemType,
                topicId,
                category: 'chat-manager',
            }, history).then(commit => commit.result || { success: true });
        }
        const repository = requireHistoryRepository();
        return repository.saveHistory(itemId, itemType, topicId, history);
    }

    // DOM Elements from renderer.js
    let elements = {};

    // Functions from main renderer
    let mainRendererFunctions = {};
    // Narrow capability supplied by the owning Surface. ChatManager must not
    // discover the main-window send button through the ambient window object.
    let notifySendStateChanged = () => {};
    let shouldAutoFillCanvasPlaceholder = false;
    let lastAssistantSuspendAt = 0;
    let activeHistoryLoadToken = 0;
    let historySyncGeneration = 0;
    let itemSelectionGeneration = 0;
    let topicSelectionGeneration = 0;
    let topicCreationGeneration = 0;
    let pendingTopicCreation = null; // 已清成空白页、新话题还没建好
    let pendingItemSelectionToken = null;
    let emptyStateObserver = null;
    let canvasContentDisposer = null;
    let canvasClosedDisposer = null;
    const outgoingPersistenceQueues = new Map();
    const selectionListeners = new Set();
    const selectionIntentListeners = new Set();

    function notifySelectionCommitted() {
        const item = currentSelectedItemRef?.get?.();
        const topicId = currentTopicIdRef?.get?.();
        publishConversationSelection({ itemId: item?.id, itemType: item?.type, topicId });
        selectionListeners.forEach(listener => {
            try { listener({ item, topicId }); }
            catch (e) { console.error('[ChatManager] selection listener failed:', e); }
        });
    }
    // 选中话题的那一刻就通知（历史还在分批渲染）。侧栏要立刻跟上：
    // 等 notifySelectionCommitted 的话，几百条消息的话题要好几秒，期间还停在上一个话题的辅助对话上
    function notifySelectionIntent() {
        const item = currentSelectedItemRef?.get?.();
        const topicId = currentTopicIdRef?.get?.();
        selectionIntentListeners.forEach(listener => {
            try { listener({ item, topicId }); }
            catch (e) { console.error('[ChatManager] selection intent listener failed:', e); }
        });
    }
    const pendingSendContexts = new Set();
    const deferredHistorySyncs = new Map();
    const projectingHistoryLoads = new Set();
    const historySyncKey = (itemId, itemType, topicId) => JSON.stringify([itemType, itemId, topicId]);
    function deferHistorySync(itemId, itemType, topicId, syncOptions = {}) {
        const key = historySyncKey(itemId, itemType, topicId);
        const existing = deferredHistorySyncs.get(key);
        const autoRepairMessageIds = existing?.autoRepairMessageIds ? new Set(existing.autoRepairMessageIds) : new Set();
        if (syncOptions?.autoRepairMessageId) autoRepairMessageIds.add(syncOptions.autoRepairMessageId);
        if (syncOptions?.autoRepairMessageIds) {
            for (const id of syncOptions.autoRepairMessageIds) autoRepairMessageIds.add(id);
        }
        deferredHistorySyncs.set(key, {
            itemId,
            itemType,
            topicId,
            ...(autoRepairMessageIds.size > 0 ? { autoRepairMessageIds } : {}),
        });
    }
    async function flushDeferredHistorySync(itemId, itemType, topicId) {
        const key = historySyncKey(itemId, itemType, topicId);
        const entry = deferredHistorySyncs.get(key);
        if (!deferredHistorySyncs.delete(key) || disposed) return;
        await syncHistoryFromFile(
            itemId,
            itemType,
            topicId,
            entry?.autoRepairMessageIds ? { autoRepairMessageIds: entry.autoRepairMessageIds } : {}
        );
    }
    let lastOpenSaveQueue = Promise.resolve();
    let initialized = false;
    let disposed = false;

    function insertAfterMessage(history, ownerMessageId, message) {
        const next = Array.isArray(history) ? [...history] : [];
        if (next.some(entry => entry?.id === message.id)) return next;
        const ownerIndex = ownerMessageId
            ? next.findIndex(entry => entry?.id === ownerMessageId)
            : -1;
        next.splice(ownerIndex >= 0 ? ownerIndex + 1 : next.length, 0, message);
        return next;
    }

    // replacedIds：重新回复要换掉的旧问答，与新提问在同一次保存里替换
    function persistOutgoingUserMessage(sendContext, userMessage, replacedIds = []) {
        const signature = `${sendContext.agentId}:${sendContext.topicId}`;
        const previous = outgoingPersistenceQueues.get(signature) || Promise.resolve();
        const operation = previous.catch(() => {}).then(async () => {
            const persisted = await getHistory(sendContext.agentId, sendContext.itemType || 'agent', sendContext.topicId);
            if (!Array.isArray(persisted)) {
                throw new Error(persisted?.error || '读取聊天记录失败');
            }
            const kept = replacedIds.length ? persisted.filter(message => !replacedIds.includes(message?.id)) : persisted;
            const nextHistory = kept.some(message => message?.id === userMessage.id)
                ? kept
                : [...kept, userMessage];
            const saveResult = await saveHistory(
                sendContext.agentId,
                sendContext.itemType || 'agent',
                sendContext.topicId,
                nextHistory
            );
            if (saveResult?.success === false) {
                throw new Error(saveResult.error || '保存聊天记录失败');
            }
            return nextHistory;
        });
        outgoingPersistenceQueues.set(signature, operation);
        operation.finally(() => {
            if (outgoingPersistenceQueues.get(signature) === operation) {
                outgoingPersistenceQueues.delete(signature);
            }
        }).catch(() => {});
        return operation;
    }

    function setCurrentItemActionButtonText(button, text) {
        if (!button) return;
        const label = button.querySelector('.button-label');
        if (label) {
            label.textContent = text;
            return;
        }
        button.textContent = text;
    }

    async function beginHistoryWatcherOperation() {
        try {
            const result = electronAPI.watcherBegin
                ? await electronAPI.watcherBegin()
                : electronAPI.watcherStop
                    ? await electronAPI.watcherStop()
                    : { success: true, token: null };
            if (result?.stale) return result;
            if (result?.success === false) {
                console.warn('[ChatManager] History watcher unavailable; continuing without file watching:', result.error || result);
                return { success: true, degraded: true, token: null, error: result.error };
            }
            return result || { success: true, token: null };
        } catch (error) {
            console.warn('[ChatManager] History watcher unavailable; continuing without file watching:', error);
            return { success: true, degraded: true, token: null, error: error?.message };
        }
    }

    async function startOwnedHistoryWatcher(leaseToken, filePath, itemId, topicId) {
        if (!electronAPI.watcherStart) return { success: true };
        try {
            const result = await electronAPI.watcherStart(filePath, itemId, topicId, leaseToken);
            if (result?.stale) return result;
            if (result?.success === false) {
                console.warn('[ChatManager] Failed to start history watcher; continuing with loaded history:', result.error || result);
                return { success: true, degraded: true, error: result.error };
            }
            return result || { success: true };
        } catch (error) {
            console.warn('[ChatManager] Failed to start history watcher; continuing with loaded history:', error);
            return { success: true, degraded: true, error: error?.message };
        }
    }



    function buildTurnDepthMap(history = []) {
        const turns = [];
        for (let i = history.length - 1; i >= 0; i--) {
            if (history[i].role === 'assistant') {
                const turn = { assistant: history[i], user: null };
                if (i > 0 && history[i - 1].role === 'user') {
                    turn.user = history[i - 1];
                    i--;
                }
                turns.push(turn);
            } else if (history[i].role === 'user') {
                turns.push({ assistant: null, user: history[i] });
            }
        }
        turns.reverse();

        const depthMap = new Map();
        turns.forEach((turn, turnIndex) => {
            const depth = turns.length - 1 - turnIndex;
            if (turn.assistant?.id) {
                depthMap.set(turn.assistant.id, depth);
            }
            if (turn.user?.id) {
                depthMap.set(turn.user.id, depth);
            }
        });
        return depthMap;
    }

    function getCompiledRegex(rule) {
        if (!rule?.findPattern) {
            return null;
        }

        if (window.uiHelperFunctions?.getCompiledRegex) {
            const compiled = window.uiHelperFunctions.getCompiledRegex(rule.findPattern);
            return compiled?.regex || null;
        }

        if (window.uiHelperFunctions?.regexFromString) {
            return window.uiHelperFunctions.regexFromString(rule.findPattern);
        }

        const regexMatch = rule.findPattern.match(/^\/(.+?)\/([gimuy]*)$/);
        if (regexMatch) {
            return new RegExp(regexMatch[1], regexMatch[2]);
        }
        return new RegExp(rule.findPattern, 'g');
    }

    /**
     * 应用单个正则规则到文本
     * @param {string} text - 输入文本
     * @param {Object} rule - 正则规则对象
     * @returns {string} 处理后的文本
     */
    function applyRegexRule(text, rule) {
        if (!rule || !rule.findPattern || typeof text !== 'string') {
            return text;
        }

        try {
            const regex = getCompiledRegex(rule);

            if (!regex) {
                console.error('无法解析正则表达式', rule.findPattern);
                return text;
            }

            regex.lastIndex = 0;

            // 应用替换（如果没有替换内容，则默认替换为空字符串）
            return text.replace(regex, rule.replaceWith || '');
        } catch (error) {
            console.error('应用正则规则时出错', rule.findPattern, error);
            return text;
        }
    }

    function getActiveRegexRules(rules, scope, role, depth = 0) {
        if (!rules || !Array.isArray(rules)) {
            return [];
        }

        return rules.filter(rule => {
            if (!rule || rule.enabled === false || !rule.findPattern) return false;

            const shouldApplyToScope =
                (scope === 'context' && rule.applyToContext) ||
                (scope === 'frontend' && rule.applyToFrontend);
            if (!shouldApplyToScope) return false;

            const shouldApplyToRole = rule.applyToRoles && rule.applyToRoles.includes(role);
            if (!shouldApplyToRole) return false;

            const minDepthOk = rule.minDepth === undefined || rule.minDepth === -1 || depth >= rule.minDepth;
            const maxDepthOk = rule.maxDepth === undefined || rule.maxDepth === -1 || depth <= rule.maxDepth;
            return minDepthOk && maxDepthOk;
        });
    }

    /**
     * 应用所有匹配的正则规则到文本
     * @param {string} text - 输入文本
     * @param {Array} rules - 正则规则数组
     * @param {string} scope - 作用域 ('frontend' 或 'context')
     * @param {string} role - 消息角色 ('user' 或 'assistant')
     * @param {number} depth - 消息深度（0 = 最新消息）
     * @returns {string} 处理后的文本
     */
    function applyRegexRules(text, rules, scope, role, depth = 0) {
        if (!rules || !Array.isArray(rules) || typeof text !== 'string') {
            return text;
        }

        const activeRules = getActiveRegexRules(rules, scope, role, depth);
        if (activeRules.length === 0) {
            return text;
        }

        let processedText = text;

        activeRules.forEach(rule => {
            processedText = applyRegexRule(processedText, rule);
        });

        return processedText;
    }

    /**
     * Initializes the ChatManager module.
     * @param {object} config - The configuration object.
     */
    function init(config) {
        if (disposed) throw new Error('ChatManager has been disposed');
        initialized = false;
        shouldAutoFillCanvasPlaceholder = false;
        chatContext = config.chatContext || null;
        chatRepository = config.chatRepository || null;
        historyMutationAuthority = config.historyMutationAuthority || null;
        streamConsumerRegistry = config.streamConsumerRegistry || null;
        if (!chatRepository) throw new Error('ChatManager requires ChatRepository');
        chatDomRenderer = config.chatDomRenderer || null;
        electronAPI = config.electronAPI;
        singleChatRequestOrchestrator = config.singleChatRequestOrchestrator
            || createSingleChatRequestOrchestrator({
                electronAPI,
                tavernEngine: window.TavernRulesEngine,
            });
        uiHelper = config.uiHelper;

        // Modules
        messageRenderer = config.modules.messageRenderer;
        itemListManager = config.modules.itemListManager;
        topicListManager = config.modules.topicListManager;
        groupRenderer = config.modules.groupRenderer;
        streamProjection = config.modules.streamManager || null;
        interruptCapability = config.modules.interruptHandler || null;

        // State References
        currentSelectedItemRef = config.refs.currentSelectedItemRef;
        currentTopicIdRef = config.refs.currentTopicIdRef;
        currentChatHistoryRef = config.refs.currentChatHistoryRef;
        attachedFilesRef = config.refs.attachedFilesRef;
        globalSettingsRef = config.refs.globalSettingsRef;

        // DOM Elements
        elements = config.elements;

        // The empty-state visual is a projection of the chat DOM.  History
        // loads and file-watcher updates can complete out of order, so keep a
        // final DOM-level guard against showing it over a real message.
        if (emptyStateObserver) {
            emptyStateObserver.disconnect();
            emptyStateObserver = null;
        }
        if (elements.chatMessagesDiv && typeof MutationObserver !== 'undefined') {
            emptyStateObserver = new MutationObserver(() => {
                syncNextUiEmptyStateWithMessages();
            });
            emptyStateObserver.observe(elements.chatMessagesDiv, { childList: true });
        }

        // Main Renderer Functions
        mainRendererFunctions = config.mainRendererFunctions;
        notifySendStateChanged = typeof config.notifySendStateChanged === 'function'
            ? config.notifySendStateChanged
            : (typeof mainRendererFunctions?.updateSendButtonState === 'function'
                ? mainRendererFunctions.updateSendButtonState
                : () => {});

        contextCompactionService?.dispose();
        compactionFlowlock = config.flowlockManager || null;
        contextCompactionService = createContextCompactionService({
            historyMutationAuthority,
            flowlock: {
                suspendForContextCompaction: (...args) => compactionFlowlock?.suspendForContextCompaction?.(...args),
                resumeAfterContextCompaction: lease => {
                    const relaying = [...streamCompactionRequests.values()].some(intent =>
                        intent.relay && intent.flowlockLease === lease);
                    if (!relaying) return compactionFlowlock?.resumeAfterContextCompaction?.(lease);
                    return false;
                },
            },
            interruptRequest: requestId => interruptCapability?.interrupt?.(requestId),
            onBusyChanged: () => notifySendStateChanged(),
        });

        // Listen for Canvas events
        if (electronAPI) {
            canvasContentDisposer?.();
            canvasClosedDisposer?.();
            canvasContentDisposer = null;
            canvasClosedDisposer = null;
            try {
                canvasContentDisposer = electronAPI.onCanvasContentUpdate?.(handleCanvasContentUpdate) || null;
                canvasClosedDisposer = electronAPI.onCanvasWindowClosed?.(handleCanvasWindowClosed) || null;
            } catch (error) {
                canvasContentDisposer?.();
                canvasClosedDisposer?.();
                canvasContentDisposer = null;
                canvasClosedDisposer = null;
                emptyStateObserver?.disconnect();
                emptyStateObserver = null;
                throw error;
            }
        }
        initialized = true;
        console.log('[ChatManager] Initialized successfully.');
    }

    /**
     * Saves the last opened item and topic IDs to the settings file.
     * This is a private helper function.
     */
    function _saveLastOpenState() {
        const currentSelectedItem = currentSelectedItemRef.get();
        const currentTopicId = currentTopicIdRef.get();
        if (currentSelectedItem && currentSelectedItem.id) {
            const operation = lastOpenSaveQueue
                .catch(() => {})
                .then(() => electronAPI.saveSettings({ __vcpSessionOnly: true, __vcpSettingsOps: [
                    { op: 'set', path: ['lastOpenItemId'], value: currentSelectedItem.id },
                    { op: 'set', path: ['lastOpenItemType'], value: currentSelectedItem.type },
                    { op: 'set', path: ['lastOpenTopicId'], value: currentTopicId },
                ] }));
            lastOpenSaveQueue = operation;
            return operation.catch(err => {
                console.error('[ChatManager] Failed to save last open state:', err);
                return { success: false, error: err?.message || String(err) };
            });
        }
        return Promise.resolve({ success: false, skipped: true });
    }

    function suspendAssistantListenerForTopicLoad(topicId) {
        if (!topicId || !electronAPI || typeof electronAPI.suspendAssistantListener !== 'function') {
            return;
        }

        const now = Date.now();
        if (now - lastAssistantSuspendAt < 200) {
            return;
        }

        const globalSettings = globalSettingsRef && typeof globalSettingsRef.get === 'function'
            ? globalSettingsRef.get()
            : null;

        if (!globalSettings || globalSettings.assistantEnabled !== true) {
            return;
        }

        lastAssistantSuspendAt = now;
        const durationMs = 800 + Math.floor(Math.random() * 701);
        Promise.resolve(electronAPI.suspendAssistantListener(durationMs)).catch((error) => {
            console.warn('[ChatManager] Failed to suspend assistant listener before topic load:', error);
        });
    }

    function normalizeTopicTitle(topicTitle) {
        if (typeof topicTitle !== 'string') return topicTitle;

        const trimmedTitle = topicTitle.trim();
        if (!trimmedTitle) return trimmedTitle;
        if (trimmedTitle.includes('新话题')) return trimmedTitle;

        const timeMatch = trimmedTitle.match(/(\d{1,2}:\d{2}:\d{2})/);
        if (trimmedTitle.includes('新话') && timeMatch) {
            return `新话题 ${timeMatch[1]}`;
        }

        return trimmedTitle;
    }

    // --- Functions moved from renderer.js ---

    function setNextUiEmptyStateActive(isActive, reason = null) {
        if (isActive && hasRenderableChatMessages()) {
            isActive = false;
            reason = null;
        }

        const mainContent = document.querySelector('.main-content');
        const emptyState = document.getElementById('nextUiEmptyState');

        mainContent?.classList.toggle('next-ui-empty-state-active', isActive);
        if (mainContent) {
            mainContent.dataset.chatEmpty = String(isActive);
            if (isActive && reason) {
                mainContent.dataset.chatEmptyReason = reason;
            } else {
                delete mainContent.dataset.chatEmptyReason;
            }
        }
        emptyState?.setAttribute('aria-hidden', String(!isActive));
    }

    function hasRenderableChatMessages() {
        const chatMessagesDiv = elements.chatMessagesDiv;
        if (!chatMessagesDiv) return false;
        return Boolean(chatMessagesDiv.querySelector(
            '.message-item:not(.welcome-bubble):not(.topic-timestamp-bubble)'
        ));
    }

    function syncNextUiEmptyStateWithMessages() {
        if (hasRenderableChatMessages()) {
            setNextUiEmptyStateActive(false);
        }
    }

    function displayNoItemSelected() {
        const selectedItem = currentSelectedItemRef?.get?.();
        if (pendingItemSelectionToken !== null || selectedItem?.id) {
            setNextUiEmptyStateActive(false);
            return false;
        }

        ++itemSelectionGeneration;
        ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        void beginHistoryWatcherOperation().catch(error => {
            console.warn('[ChatManager] Failed to stop history watcher for empty selection:', error);
        });

        const { currentChatNameH3, chatMessagesDiv, currentItemActionBtn, messageInput, sendMessageBtn, attachFileBtn } = elements;
        const voiceChatBtn = document.getElementById('voiceChatBtn');
        if (window.vcpChatHeader) window.vcpChatHeader.clear('选择一个 Agent 或群组开始聊天');
        else currentChatNameH3.textContent = '选择一个 Agent 或群组开始聊天';
        messageRenderer?.clearChat();
        const chatAgentAvatar = document.getElementById('chatAgentAvatar');
        if (chatAgentAvatar) {
            chatAgentAvatar.src = 'assets/icon.png';
            chatAgentAvatar.alt = '';
        }
        chatMessagesDiv.innerHTML = `<div class="message-item system welcome-bubble"><p>欢迎，请从左侧选择 AI 助手或群组，或创建新的对话。</p></div>`;
        currentItemActionBtn.style.display = 'none';
        if (voiceChatBtn) voiceChatBtn.style.display = 'none';
        messageInput.disabled = true;
        sendMessageBtn.disabled = true;
        attachFileBtn.disabled = true;
        setNextUiEmptyStateActive(true, 'no-selection');
        if (mainRendererFunctions.displaySettingsForItem) {
            mainRendererFunctions.displaySettingsForItem();
        }
        if (topicListManager) topicListManager.loadTopicList();
        // 当前助手被删掉时走到这里：跟着主聊天的侧栏、状态面板、调用轨迹都要知道现在没有会话了
        notifySelectionCommitted();
        return true;
    }

    async function selectItem(itemId, itemType, itemName, itemAvatarUrl, itemFullConfig, options = {}) {
        const selectionToken = ++itemSelectionGeneration;
        ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        pendingItemSelectionToken = selectionToken;
        const isSelectionCurrent = () => selectionToken === itemSelectionGeneration;
        const finishSelection = () => {
            if (pendingItemSelectionToken === selectionToken) {
                pendingItemSelectionToken = null;
            }
        };
        let watcherLeaseToken = null;
        const loadOwnedHistory = (topicId) => loadChatHistory(
            itemId,
            itemType,
            topicId,
            isSelectionCurrent,
            watcherLeaseToken
        );
        setNextUiEmptyStateActive(false);

        const activeBeforeSelection = currentSelectedItemRef.get();
        if (
            activeBeforeSelection?.id === itemId
            && activeBeforeSelection?.type === itemType
            && currentTopicIdRef.get()
        ) {
            finishSelection();
            await _saveLastOpenState();
            return;
        }

        // Stop old media immediately, before asynchronous watcher/topic loading.
        messageRenderer?.clearChat();

        // Flowlock 只绑定目标 Agent 的 Topic，不再阻止用户切换到其他 Agent。
        // 当重新进入已锁 Agent 时，下面会优先恢复它的锁定 Topic。
        try {
            const lease = await beginHistoryWatcherOperation();
            if (lease?.stale || lease?.success === false) return;
            watcherLeaseToken = lease.token || null;
        } catch (error) {
            console.warn('[ChatManager] Failed to claim history watcher ownership:', error);
        }

        if (!isSelectionCurrent()) return;

        const { currentChatNameH3, currentItemActionBtn, messageInput, sendMessageBtn, attachFileBtn } = elements;
        let currentSelectedItem = currentSelectedItemRef.get();

        currentSelectedItem = { id: itemId, type: itemType, name: itemName, avatarUrl: itemAvatarUrl, config: itemFullConfig };
        currentSelectedItemRef.set(currentSelectedItem);
        chatContext?.setSelectedItem(currentSelectedItem);
        // From this point displayNoItemSelected can rely on the selected item
        // itself. Keep generation ownership for the async transaction, but do
        // not retain a separate pending marker that an unrelated renderer
        // exception could strand forever.
        finishSelection();
        currentTopicIdRef.set(null); // Reset topic
        currentChatHistoryRef.set([]);
        chatContext?.setHistory([]);
        notifySendStateChanged();
        notifySelectionCommitted();

        document.querySelectorAll('.topic-list .topic-item.active-topic-glowing').forEach(item => {
            item.classList.remove('active-topic-glowing');
        });

        if (messageRenderer) {
            messageRenderer.setCurrentSelectedItem(currentSelectedItem);
            messageRenderer.setCurrentTopicId(null);
            messageRenderer.setCurrentItemAvatar(itemAvatarUrl);
            messageRenderer.setCurrentItemAvatarColor(itemFullConfig?.avatarCalculatedColor || null);
        }

        if (itemType === 'group' && groupRenderer && typeof groupRenderer.handleSelectGroup === 'function') {
            await groupRenderer.handleSelectGroup(itemId, itemName, itemAvatarUrl, itemFullConfig, {
                managedByChatManager: true
            });
            if (!isSelectionCurrent()) return;
        } else if (itemType === 'agent') {
            if (groupRenderer && typeof groupRenderer.clearInviteAgentButtons === 'function') {
                groupRenderer.clearInviteAgentButtons();
            }
        }

        const voiceChatBtn = document.getElementById('voiceChatBtn');

        const itemTypeLabel = itemType === 'group' ? ' (群组)' : '';
        const classicTitle = `与 ${itemName}${itemTypeLabel} 聊天中`;
        if (window.vcpChatHeader) window.vcpChatHeader.setTitle({ classic: classicTitle, capsule: `${itemName}${itemTypeLabel}` });
        else currentChatNameH3.textContent = classicTitle;
        const chatAgentAvatar = document.getElementById('chatAgentAvatar');
        if (chatAgentAvatar) {
            chatAgentAvatar.src = itemAvatarUrl || 'assets/icon.png';
            chatAgentAvatar.alt = itemName || '';
        }
        window.flowlockManager?.syncCurrentHeaderIndicator?.();
        setCurrentItemActionButtonText(currentItemActionBtn, itemType === 'group' ? '新建群聊话题' : '新建聊天话题');
        currentItemActionBtn.title = `为 ${itemName} 新建${itemType === 'group' ? '群聊话题' : '聊天话题'}`;
        currentItemActionBtn.style.display = 'inline-flex';

        if (voiceChatBtn) {
            voiceChatBtn.style.display = itemType === 'agent' ? 'inline-flex' : 'none';
        }

        itemListManager.highlightActiveItem(itemId, itemType);
        if(mainRendererFunctions.displaySettingsForItem) mainRendererFunctions.displaySettingsForItem();

        try {
            let topics;
            if (itemType === 'agent') {
                topics = await electronAPI.getAgentTopics(itemId);
            } else if (itemType === 'group') {
                topics = await electronAPI.getGroupTopics(itemId);
            }
            if (!isSelectionCurrent()) return;

            if (topics && !topics.error && topics.length > 0) {
                const existingItemConfig = currentSelectedItem.config;
                if (existingItemConfig && typeof existingItemConfig === 'object') {
                    currentSelectedItem = {
                        ...currentSelectedItem,
                        config: { ...existingItemConfig, topics },
                    };
                    currentSelectedItemRef.set(currentSelectedItem);
                    chatContext?.setSelectedItem(currentSelectedItem);
                }
                itemListManager?.updateLoadedItemConfig?.(itemId, itemType, { topics });
                let topicToLoadId = topics[0].id;
                const lockedTopicId = itemType === 'agent'
                    ? window.flowlockManager?.getLockedTopicId?.(itemId)
                    : null;
                const preferredTopicId = typeof options.preferredTopicId === 'string'
                    ? options.preferredTopicId
                    : null;
                const rememberedTopicId = localStorage.getItem(`lastActiveTopic_${itemId}_${itemType}`);

                if (lockedTopicId && topics.some(t => t.id === lockedTopicId)) {
                    topicToLoadId = lockedTopicId;
                } else if (preferredTopicId && topics.some(t => t.id === preferredTopicId)) {
                    topicToLoadId = preferredTopicId;
                } else if (rememberedTopicId && topics.some(t => t.id === rememberedTopicId)) {
                    topicToLoadId = rememberedTopicId;
                }
                if (!isSelectionCurrent()) return;
                currentTopicIdRef.set(topicToLoadId);
                if (messageRenderer) messageRenderer.setCurrentTopicId(topicToLoadId);
                notifySelectionIntent();
                await loadOwnedHistory(topicToLoadId);
                if (itemType === 'group' && isSelectionCurrent()) {
                    await groupRenderer?.refreshGroupInviteButtonsForSelection?.(itemId, topicToLoadId, itemFullConfig);
                }
            } else if (topics && topics.error) {
                if (!isSelectionCurrent()) return;
                console.error(`加载 ${itemType} ${itemId} 的话题列表失败`, topics.error);
                if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题列表失败: ${topics.error}`, timestamp: Date.now() });
                await loadOwnedHistory(null);
            } else if (itemFullConfig?.topicLibraryIntentionalEmpty === true) {
                await loadOwnedHistory(null);
            } else {
                if (itemType === 'agent') {
                    const agentConfig = await electronAPI.getAgentConfig(itemId);
                    if (!isSelectionCurrent()) return;
                    // ⚠️ 检查是否返回错误对象
                    if (agentConfig && agentConfig.error) {
                        console.error(`[ChatManager] Failed to get agent config for ${itemId}:`, agentConfig.error);
                        if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载助手配置失败: ${agentConfig.error}`, timestamp: Date.now() });
                        await loadOwnedHistory(null);
                    } else if (agentConfig && (!agentConfig.topics || agentConfig.topics.length === 0)) {
                        const defaultTopicResult = await electronAPI.createNewTopicForAgent(itemId, "主要对话");
                        if (!isSelectionCurrent()) return;
                        if (defaultTopicResult.success) {
                            currentTopicIdRef.set(defaultTopicResult.topicId);
                            if (messageRenderer) messageRenderer.setCurrentTopicId(defaultTopicResult.topicId);
                            notifySelectionIntent();
                            await loadOwnedHistory(defaultTopicResult.topicId);
                        } else {
                            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `创建默认话题失败: ${defaultTopicResult.error}`, timestamp: Date.now() });
                            await loadOwnedHistory(null);
                        }
                    } else {
                         await loadOwnedHistory(null);
                    }
                } else if (itemType === 'group') {
                    const defaultTopicResult = await electronAPI.createNewTopicForGroup(itemId, "主要群聊");
                    if (!isSelectionCurrent()) return;
                    if (defaultTopicResult.success) {
                        currentTopicIdRef.set(defaultTopicResult.topicId);
                        if (messageRenderer) messageRenderer.setCurrentTopicId(defaultTopicResult.topicId);
                        notifySelectionIntent();
                        await loadOwnedHistory(defaultTopicResult.topicId);
                    } else {
                        if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `创建默认群聊话题失败: ${defaultTopicResult.error}`, timestamp: Date.now() });
                        await loadOwnedHistory(null);
                    }
                }
            }
        } catch (e) {
            if (!isSelectionCurrent()) return;
            console.error(`选择 ${itemType} ${itemId} 时发生错误: `, e);
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `选择${itemType === 'group' ? '群组' : '助手'}时出错: ${e.message}`, timestamp: Date.now() });
        }

        if (!isSelectionCurrent()) return;
        messageInput.disabled = false;
        sendMessageBtn.disabled = false;
        attachFileBtn.disabled = false;
        // messageInput.focus();
        if (topicListManager) await Promise.resolve(topicListManager.loadTopicList());
        if (!isSelectionCurrent()) return;
        await _saveLastOpenState(); // Commit before startup/reload can observe the selection.
        finishSelection();
        notifySelectionCommitted();
    }

    /**
     * Restores the last durable chat selection through the same transaction as
     * an explicit user selection. A concurrent click increments the shared
     * selection generation and therefore always supersedes this restoration.
     */
    async function restoreLastOpenState(settings = {}) {
        const itemId = typeof settings.lastOpenItemId === 'string'
            ? settings.lastOpenItemId
            : null;
        const itemType = settings.lastOpenItemType === 'agent' || settings.lastOpenItemType === 'group'
            ? settings.lastOpenItemType
            : null;
        if (!itemId || !itemType || !itemListManager?.findItemById) return false;

        const item = itemListManager.findItemById(itemId, itemType);
        if (!item) return false;

        await selectItem(
            item.id,
            item.type,
            item.name,
            item.avatarUrl,
            item.config || item,
            { preferredTopicId: settings.lastOpenTopicId }
        );

        const selectedItem = currentSelectedItemRef.get();
        return selectedItem?.id === item.id && selectedItem?.type === item.type;
    }

    async function selectTopic(topicId) {
        setNextUiEmptyStateActive(false);
        const selectedItemForLock = currentSelectedItemRef.get();
        const lockedTopicId = selectedItemForLock?.type === 'agent'
            ? window.flowlockManager?.getLockedTopicId?.(selectedItemForLock.id)
            : null;

        if (lockedTopicId && topicId !== lockedTopicId) {
            if (uiHelper?.showToastNotification) {
                uiHelper.showToastNotification('该 Agent 正在锁定话题中运行，请先停止心流锁再切换话题。', 'warning');
            }
            console.log(`[ChatManager] Blocked topic switch for locked Agent ${selectedItemForLock.id}: ${lockedTopicId} -> ${topicId}`);
            return;
        }

        let currentTopicId = currentTopicIdRef.get();
        if (currentTopicId === topicId) {
            await _saveLastOpenState();
            return;
        }

        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentSelectedItem || !currentSelectedItem.id || !currentSelectedItem.type) {
            console.warn('[ChatManager] Ignored selectTopic: no active item selected yet.');
            return;
        }

        const topicToken = ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        const selectedItemId = currentSelectedItem.id;
        const selectedItemType = currentSelectedItem.type;
        const isTopicOperationCurrent = () => {
            const activeItem = currentSelectedItemRef.get();
            return topicToken === topicSelectionGeneration
                && activeItem?.id === selectedItemId
                && activeItem?.type === selectedItemType;
        };
        const isTopicSelectionCurrent = () => {
            return isTopicOperationCurrent()
                && currentTopicIdRef.get() === topicId;
        };
        let watcherLeaseToken = null;

        try {
            currentTopicIdRef.set(topicId);
            if (messageRenderer) {
                messageRenderer.setCurrentTopicId(topicId);
                // Navigation intent ends the old media lease before any IPC await.
                messageRenderer.clearChat();
            }
            notifySelectionIntent();
            // Persist the selection intent before watcher/history work. A
            // renderer reload or crash during that work must restore the
            // topic the user actually selected, not the previous durable one.
            // 历史只读，与上面两步并行；监听启动后仍会补读一次，不会漏掉其间的改动。
            const historyReady = Promise.resolve(getHistory(selectedItemId, selectedItemType, topicId));
            historyReady.catch(() => {}); // 中途切走就没有人等它了
            const [, lease] = await Promise.all([
                _saveLastOpenState(),
                beginHistoryWatcherOperation(),
            ]);
            if (!isTopicSelectionCurrent() || lease?.stale || lease?.success === false) return;
            watcherLeaseToken = lease.token || null;
            // Persist the user's selection intent at the same point as the
            // visible state commit. History/watcher work is cancellable; if
            // the user immediately switches away, waiting until that work
            // finishes would silently forget the topic they just selected.
            localStorage.setItem(`lastActiveTopic_${currentSelectedItem.id}_${currentSelectedItem.type}`, topicId);

            document.querySelectorAll('#topicList .topic-item').forEach(item => {
                const isClickedItem = item.dataset.topicId === topicId && item.dataset.itemId === currentSelectedItem.id;
                item.classList.toggle('active', isClickedItem);
                item.classList.toggle('active-topic-glowing', isClickedItem);
            });

            await loadChatHistory(
                currentSelectedItem.id,
                currentSelectedItem.type,
                topicId,
                isTopicSelectionCurrent,
                watcherLeaseToken,
                historyReady
            );
            if (!isTopicSelectionCurrent()) return;
            if (currentSelectedItem.type === 'group') {
                await groupRenderer?.refreshGroupInviteButtonsForSelection?.(
                    currentSelectedItem.id,
                    topicId,
                    currentSelectedItem.config || currentSelectedItem
                );
                if (!isTopicSelectionCurrent()) return;
            }
            if (currentSelectedItem.type === 'agent' && window.flowlockManager?.claimPendingTopicForSelection) {
                Promise.resolve(window.flowlockManager.claimPendingTopicForSelection(currentSelectedItem.id, topicId)).catch(err => {
                    console.warn('[ChatManager] Lazy flowlock claim on selectTopic failed:', err);
                });
            }
            await _saveLastOpenState();
            notifySelectionCommitted();
        } catch (error) {
            if (!isTopicSelectionCurrent()) return;
            console.error('[ChatManager] Failed to select topic:', error);
            if (messageRenderer) {
                messageRenderer.renderMessage({
                    role: 'system',
                    content: `打开话题失败: ${error.message}`,
                    timestamp: Date.now()
                });
            }
        }
    }

    async function handleTopicDeletion(remainingTopics, deletionContext = null) {
        let currentSelectedItem = currentSelectedItemRef.get();
        if (
            deletionContext
            && (
                currentSelectedItem?.id !== deletionContext.id
                || currentSelectedItem?.type !== deletionContext.type
            )
        ) {
            console.debug('[ChatManager] Ignoring stale topic deletion completion', deletionContext);
            return false;
        }
        const deletedTopicIds = new Set([
            ...(Array.isArray(deletionContext?.deletedTopicIds) ? deletionContext.deletedTopicIds : []),
            ...(deletionContext?.topicId ? [deletionContext.topicId] : []),
        ].filter(Boolean).map(String));
        const sanitizedRemainingTopics = (Array.isArray(remainingTopics) ? remainingTopics : [])
            .filter(topic => !deletedTopicIds.has(String(topic?.id)));
        const currentConfig = currentSelectedItem.config || currentSelectedItem;
        const nextConfig = { ...currentConfig, topics: sanitizedRemainingTopics };
        currentSelectedItem = currentSelectedItem.config
            ? { ...currentSelectedItem, config: nextConfig }
            : { ...currentSelectedItem, ...nextConfig };
        currentSelectedItemRef.set(currentSelectedItem);

        if (sanitizedRemainingTopics.length > 0) {
            const fallbackTopic = deletionContext?.fallbackTopicId
                ? sanitizedRemainingTopics.find(topic => String(topic?.id) === String(deletionContext.fallbackTopicId))
                : null;
            const newSelectedTopic = fallbackTopic || [...sanitizedRemainingTopics]
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
            await selectTopic(newSelectedTopic.id);
        } else {
            ++topicSelectionGeneration;
            ++activeHistoryLoadToken;
            currentTopicIdRef.set(null);
            currentChatHistoryRef.set([]);
            if (deletionContext?.archived) {
                chatContext?.setHistory([]);
                notifySendStateChanged();
                void beginHistoryWatcherOperation().catch(error => console.warn('[ChatManager] Failed to stop archived topic watcher:', error));
            }
            notifySelectionCommitted();
            if (messageRenderer) {
                messageRenderer.setCurrentTopicId(null);
                messageRenderer.clearChat();
                messageRenderer.renderMessage({ role: 'system', content: deletionContext?.archived
                    ? '没有活跃话题。可新建话题，或从话题库恢复。'
                    : '所有话题均已删除。请创建一个新话题。', timestamp: Date.now() });
            }
            await displayTopicTimestampBubble(currentSelectedItem.id, currentSelectedItem.type, null);
            if (deletionContext?.archived) await _saveLastOpenState();
        }
        return true;
    }

    function replaceSelectedAgentTopicUnread(targetRef, agentId, targetTopicId, unread, unreadSource = null) {
        const snapshot = targetRef?.get?.();
        if (!snapshot || snapshot.type !== 'agent' || snapshot.id !== agentId) return null;
        const baseConfig = snapshot.config && typeof snapshot.config === 'object' ? snapshot.config : null;
        const existingTopics = Array.isArray(baseConfig?.topics)
            ? baseConfig.topics
            : (Array.isArray(snapshot.topics) ? snapshot.topics : null);
        if (!Array.isArray(existingTopics)) return null;
        let changed = false;
        const nextTopics = existingTopics.map(entry => {
            if (String(entry?.id) !== String(targetTopicId)) return entry;
            changed = true;
            const updated = { ...entry, unread };
            if (unread && unreadSource) updated.unreadSource = unreadSource;
            else delete updated.unreadSource;
            return updated;
        });
        if (!changed) return null;
        const nextSelected = baseConfig
            ? { ...snapshot, config: { ...baseConfig, topics: nextTopics } }
            : { ...snapshot, topics: nextTopics };
        targetRef.set(nextSelected);
        if (targetRef === currentSelectedItemRef) {
            chatContext?.setSelectedItem(nextSelected);
        }
        itemListManager?.updateLoadedItemConfig?.(agentId, 'agent', { topics: nextTopics });
        return nextTopics;
    }

    async function loadChatHistory(itemId, itemType, topicId, ownershipGuard = null, watcherLeaseToken = null, historyReady = null) {
        const loadToken = ++activeHistoryLoadToken;
        setNextUiEmptyStateActive(false);
        projectingHistoryLoads.add(loadToken);
        try {

        const isLoadStillActive = () => loadToken === activeHistoryLoadToken
            && (!ownershipGuard || ownershipGuard());
        const abortIfStale = () => {
            if (!isLoadStillActive()) {
                console.debug(`[ChatManager] Ignoring stale history load for ${itemType}:${itemId}:${topicId}`);
                return true;
            }
            return false;
        };

        suspendAssistantListenerForTopicLoad(topicId);

        if (messageRenderer) messageRenderer.clearChat();
        currentChatHistoryRef.set([]);
        notifySendStateChanged();


        document.querySelectorAll('.topic-list .topic-item').forEach(item => {
            const isCurrent = item.dataset.topicId === topicId && item.dataset.itemId === itemId && item.dataset.itemType === itemType;
            item.classList.toggle('active', isCurrent);
            item.classList.toggle('active-topic-glowing', isCurrent);
        });

        if (messageRenderer) messageRenderer.setCurrentTopicId(topicId);
        if (abortIfStale()) return;

        if (!itemId) {
            const errorMsg = `错误：无法加载聊天记录，${itemType === 'group' ? '群组' : '助手'}ID (${itemId}) 缺失。`;
            console.error(errorMsg);
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: errorMsg, timestamp: Date.now() });
            await displayTopicTimestampBubble(null, null, null);
            return;
        }

        if (!topicId) {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', content: '请选择或创建一个话题以开始聊天。', timestamp: Date.now() });
            await displayTopicTimestampBubble(itemId, itemType, null);
            return;
        }

        if (watcherLeaseToken === null && electronAPI.watcherBegin) {
            const lease = await beginHistoryWatcherOperation();
            if (abortIfStale() || lease?.stale || lease?.success === false) return;
            watcherLeaseToken = lease.token || null;
        }

        let loadingBubbleTimer = null;
        if (messageRenderer) {
            loadingBubbleTimer = setTimeout(() => {
                loadingBubbleTimer = null;
                if (!isLoadStillActive()) return;
                void messageRenderer.renderMessage({ role: 'system', name: '系统', content: '加载聊天记录中...', timestamp: Date.now(), isThinking: true, id: 'loading_history' });
            }, 80);
        }

        let historyResult;
        try {
            historyResult = await (historyReady ?? getHistory(itemId, itemType, topicId));
        } finally {
            if (loadingBubbleTimer) {
                clearTimeout(loadingBubbleTimer);
                loadingBubbleTimer = null;
            }
        }

        if (abortIfStale()) {
            if (messageRenderer) messageRenderer.removeMessageById('loading_history');
            return;
        }

        const resolveTopicUnreadSnapshot = () => {
            const manager = topicListManager || window.topicListManager;
            const activeSelected = currentSelectedItemRef.get();
            const ownerTopics = (activeSelected?.id === itemId && activeSelected?.type === itemType)
                ? (activeSelected?.config || activeSelected)?.topics
                : null;
            const ownerTopic = Array.isArray(ownerTopics)
                ? ownerTopics.find(t => String(t?.id) === String(topicId))
                : null;
            const topicMeta = manager?.getTopicMeta?.(itemId, itemType, topicId) || ownerTopic;
            const isManualUnread = topicMeta?.unread === true && topicMeta?.unreadSource === 'manual';
            const shouldAutoClearUnread = itemType === 'agent'
                && !String(topicId || '').startsWith('sidechat_')
                && topicMeta?.unread === true
                && !isManualUnread;
            return { manager, ownerTopics, ownerTopic, topicMeta, isManualUnread, shouldAutoClearUnread };
        };

        let pendingAutoUnreadClear = false;
        if (Array.isArray(historyResult)) {
            const { manager, topicMeta, isManualUnread, shouldAutoClearUnread } = resolveTopicUnreadSnapshot();
            pendingAutoUnreadClear = shouldAutoClearUnread;
            const initialUnreadCount = isManualUnread
                ? -1
                : (shouldAutoClearUnread
                    ? (globalThis.topicUnread?.calculateTopicUnreadCount?.(topicMeta, historyResult) ?? -1)
                    : 0);
            manager?.updateTopicMessageCount?.(topicId, historyResult.length, {
                itemId,
                itemType,
                isCurrent: true,
                unreadCount: initialUnreadCount
            });
        }

        const currentSelectedItem = currentSelectedItemRef.get();
        const agentConfigForHistory = currentSelectedItem.config || currentSelectedItem;

        if (abortIfStale()) {
            if (messageRenderer) messageRenderer.removeMessageById('loading_history');
            return;
        }

        if (messageRenderer) messageRenderer.removeMessageById('loading_history');

        await displayTopicTimestampBubble(itemId, itemType, topicId);
        if (abortIfStale()) return;

        // 渐进历史渲染从“最新批次”开始，再把旧批次插到顶部。活动流如果等到
        // 全部旧批次结束后才 reconcile，长历史加载期间会暂时没有呼吸框；若由
        // 其他流式帧抢先补建 DOM，还可能与批次插入交错，视觉上像被排到旧楼层中。
        // 在批处理开始前把 renderer-local 活动流快照合并到投影历史尾部，使它从
        // 第一批起就拥有确定的最后楼层。这里只修改内存/DOM 投影，不写 durable history。
        const activeStreamSnapshots = streamProjection?.snapshotConversation?.({
            itemType,
            itemId,
            topicId,
        }) || [];
        const historyForProjection = Array.isArray(historyResult)
            ? [...historyResult]
            : historyResult;
        if (Array.isArray(historyForProjection)) {
            for (const snapshot of activeStreamSnapshots) {
                if (!snapshot?.messageId || historyForProjection.some(message => message?.id === snapshot.messageId)) {
                    continue;
                }
                const accumulatedText = typeof snapshot.accumulatedText === 'string'
                    ? snapshot.accumulatedText
                    : '';
                historyForProjection.push({
                    ...(snapshot.message || {}),
                    ...(snapshot.context || {}),
                    id: snapshot.messageId,
                    role: snapshot.message?.role || 'assistant',
                    content: accumulatedText || snapshot.message?.content || '',
                    isThinking: accumulatedText.trim() === '',
                    isPendingStream: true,
                    timestamp: snapshot.message?.timestamp || Date.now(),
                    streamOperationId: snapshot.streamOperationId || null,
                });
            }
        }

        if (historyResult && historyResult.error) {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题 "${topicId}" 的聊天记录失败: ${historyResult.error}`, timestamp: Date.now() });
        } else if (Array.isArray(historyForProjection) && historyForProjection.length > 0) {
            currentChatHistoryRef.set(historyForProjection);
            notifySendStateChanged();
            if (messageRenderer) {
                // 使用优化的分批渲染策略
                const renderOptions = {
                    initialBatch: 5,    // 首先显示最新的5条消息
                    batchSize: 10,      // 后续每批10条消息
                    batchDelay: 80      // 批次间延迟 80ms，平衡性能和用户体验
                };

                console.log(`[ChatManager] 开始加载话题历史，共 ${historyForProjection.length} 条消息`);
                await (chatDomRenderer || messageRenderer).renderHistory(historyForProjection, renderOptions);
                if (abortIfStale()) return;
                console.log(`[ChatManager] 话题历史加载完成`);
            }

        } else if (historyResult) { // History is empty
            currentChatHistoryRef.set([]);
            notifySendStateChanged();
            const activeItem = currentSelectedItemRef.get();
            if (
                activeItem?.id === itemId
                && activeItem?.type === itemType
                && currentTopicIdRef.get() === topicId
            ) {
                setNextUiEmptyStateActive(true, 'empty-topic');
            }
        } else {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题 "${topicId}" 的聊天记录时返回了无效数据。`, timestamp: Date.now() });
        }

        if (abortIfStale()) return;

        // Re-project renderer-local active streams after history/DOM replacement.
        // This never persists partial output; terminal persistence remains coordinator-owned.
        await streamProjection?.reconcileConversation?.({ itemType, itemId, topicId });
        if (abortIfStale()) return;

        // 仅在历史与活动流完整投影至界面且当前会话未被抢占取消后，才将非手动自动未读话题持久化标为已读。
        // 被快速切换/启动恢复覆盖的加载绝不吞掉未读；写盘失败时亦不污染内存状态。
        if (pendingAutoUnreadClear && Array.isArray(historyResult) && typeof electronAPI?.setTopicUnread === 'function') {
            const { manager, shouldAutoClearUnread } = resolveTopicUnreadSnapshot();
            if (shouldAutoClearUnread) {
                try {
                    const readResult = await electronAPI.setTopicUnread(itemId, topicId, false);
                    if (readResult?.success) {
                        replaceSelectedAgentTopicUnread(currentSelectedItemRef, itemId, topicId, false);
                        manager?.markTopicReadInMemory?.(itemId, itemType, topicId);
                        if (!abortIfStale()) {
                            manager?.updateTopicMessageCount?.(topicId, historyResult.length, {
                                itemId,
                                itemType,
                                isCurrent: true,
                                unreadCount: 0
                            });
                        }
                        if (itemListManager && typeof itemListManager.refreshUnreadCounts === 'function') {
                            itemListManager.refreshUnreadCounts();
                        } else if (itemListManager) {
                            itemListManager.loadItems();
                        }
                    } else {
                        console.warn('[ChatManager] Failed to auto-clear topic unread on open:', readResult?.error);
                    }
                } catch (error) {
                    console.warn('[ChatManager] Failed to auto-clear topic unread state:', error);
                }
                if (abortIfStale()) return;
            }
        }

        if (electronAPI.watcherStart && agentConfigForHistory?.agentDataPath) {
            const historyFilePath = joinAgentTopicHistoryPath(agentConfigForHistory.agentDataPath, topicId);
            const watcherResult = await startOwnedHistoryWatcher(watcherLeaseToken, historyFilePath, itemId, topicId);
            if (abortIfStale() || watcherResult?.stale || watcherResult?.success === false) return;
            // watcher 启动前的文件变更没有通知可重放，启动后补读覆盖整个投影空窗。
            deferHistorySync(itemId, itemType, topicId);
        }

        if (itemId && topicId && !(historyResult && historyResult.error)) {
            localStorage.setItem(`lastActiveTopic_${itemId}_${itemType}`, topicId);
        }
        } finally {
            projectingHistoryLoads.delete(loadToken);
            if (loadToken === activeHistoryLoadToken) {
                await flushDeferredHistorySync(itemId, itemType, topicId);
            }
        }
    }

    async function runHistoryMutationWithConflictRetry(descriptor, pureTransform, maxRetries = 2) {
        if (!historyMutationAuthority?.mutate) throw new Error('附件修改缺少历史写入权限');
        let attempt = 0;
        while (true) {
            try {
                return await historyMutationAuthority.mutate(descriptor, pureTransform);
            } catch (error) {
                const isConflict = error?.code === 'HISTORY_CONFLICT'
                    || /HISTORY_CONFLICT|版本冲突|已被外部修改/i.test(String(error?.message || ''));
                if (!isConflict || attempt >= maxRetries) throw error;
                attempt += 1;
            }
        }
    }

    async function mutateMessageAttachments(item, topicId, messageId, transform, { skipUiRefresh = false } = {}) {
        if (!historyMutationAuthority?.mutate) throw new Error('附件修改缺少历史写入权限');
        inFlightAttachmentMutationsByMessage.set(
            messageId,
            (inFlightAttachmentMutationsByMessage.get(messageId) || 0) + 1
        );
        try {
            const commit = await runHistoryMutationWithConflictRetry({
                itemId: item.id, itemType: item.type, topicId, category: 'message-attachments',
            }, latest => latest.map(message => message.id === messageId ? transform(message) : message));
            if (disposed || currentSelectedItemRef.get()?.id !== item.id
                || currentSelectedItemRef.get()?.type !== item.type || currentTopicIdRef.get() !== topicId) return null;
            const updated = commit.history.find(message => message.id === messageId);
            if (!updated) return null;
            currentChatHistoryRef.set(currentChatHistoryRef.get().map(message =>
                message.id === messageId ? { ...message, attachments: updated.attachments, content: updated.content } : message));
            const mountedBubble = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);
            if (mountedBubble) {
                mountedBubble._vcpMessageModel = updated;
            }
            if (!skipUiRefresh) {
                await messageRenderer?.updateMessageUI?.(messageId, updated);
            }
            return updated;
        } finally {
            const remaining = (inFlightAttachmentMutationsByMessage.get(messageId) || 1) - 1;
            if (remaining <= 0) inFlightAttachmentMutationsByMessage.delete(messageId);
            else inFlightAttachmentMutationsByMessage.set(messageId, remaining);
        }
    }

    function syncSentDraftForMessage(messageId, updatedAttachments) {
        if (!messageId || !sentDrafts.has(messageId)) return;
        const draft = sentDrafts.get(messageId);
        if (!draft || typeof draft !== 'object') return;
        const list = Array.isArray(updatedAttachments) ? updatedAttachments : [];
        draft.attachedFiles = list
            .map(att => toComposerAttachment(att, { preserveUid: true }))
            .filter(Boolean);
    }

    function notifyIfBeforeCompactionCheckpoint(historyList, messageId) {
        if (!Array.isArray(historyList) || !messageId) return;
        const activeSlice = effectiveContextHistory(historyList);
        const inFull = historyList.some(m => m?.id === messageId);
        const inActive = activeSlice.some(m => m?.id === messageId);
        if (inFull && !inActive) {
            uiHelper?.showToastNotification?.(
                '附件已更新至该历史楼层（注：该楼层位于上下文压缩点之前，需重新压缩后方对后续回复生效）',
                'info'
            );
        }
    }

    function isMessageAttachmentLocked(messageId) {
        if (!messageId) return { locked: true, reason: '缺少消息标识' };
        if (optimisticSends.has(messageId)) {
            return { locked: true, reason: '该消息正在发送入列，请稍候再调整附件' };
        }
        const currentHistory = currentChatHistoryRef.get() || [];
        const msg = currentHistory.find(m => m?.id === messageId);
        if (msg && isContextCheckpoint(msg)) {
            return { locked: true, reason: '上下文压缩快照为只读状态，不可修改附件' };
        }
        return { locked: false, reason: '' };
    }

    function resolveTargetAttachmentSlot(list, targetAtt, attachmentIndex, explicitUid = null) {
        if (!Array.isArray(list) || list.length === 0 || !targetAtt) return -1;
        const uid = explicitUid || getAttachmentIdentityKey(targetAtt);
        if (uid) {
            const byUid = list.findIndex(att => getAttachmentIdentityKey(att) === uid);
            if (byUid >= 0) return byUid;
        }
        const fallbackKeyOf = att => att?.src || att?.internalPath || att?.path || att?.id || att?.name || '';
        const targetKey = fallbackKeyOf(targetAtt);
        if (Number.isInteger(attachmentIndex) && attachmentIndex >= 0 && attachmentIndex < list.length) {
            if (!targetKey || fallbackKeyOf(list[attachmentIndex]) === targetKey) {
                return attachmentIndex;
            }
        }
        return targetKey ? list.findIndex(att => fallbackKeyOf(att) === targetKey) : -1;
    }

    function buildNormalizedMessageAttachment(existingAttachment, updatedFileData) {
        const prev = existingAttachment && typeof existingAttachment === 'object' ? existingAttachment : {};
        const fm = updatedFileData && typeof updatedFileData === 'object' ? updatedFileData : {};
        const nextSrc = fm.internalPath || fm.src || prev.src;
        const nextName = fm.name || prev.name;
        const nextType = fm.type || prev.type;
        const nextSize = typeof fm.size === 'number' ? fm.size : prev.size;
        const nextIsLive = fm.isLiveReference === true;
        return {
            ...prev,
            id: fm.id || prev.id,
            name: nextName,
            type: nextType,
            size: nextSize,
            src: nextSrc,
            internalPath: fm.internalPath || nextSrc,
            hash: nextIsLive ? null : (fm.hash ?? prev.hash ?? null),
            isLiveReference: nextIsLive,
            ...(nextIsLive ? {
                liveSource: fm.liveSource || prev.liveSource,
                sourcePath: fm.sourcePath || prev.sourcePath,
            } : {
                liveSource: undefined,
                sourcePath: undefined,
                workspaceRef: undefined,
                binarySkipped: undefined,
                oversizePathOnly: undefined,
            }),
            extractedText: fm.extractedText ?? null,
            imageFrames: fm.imageFrames ?? null,
            pdfMeta: fm.pdfMeta ?? null,
            ...(prev.hiddenInContext === true ? { hiddenInContext: true } : {}),
            ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
            _fileManagerData: {
                ...fm,
                ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
            },
        };
    }

    async function toggleAttachmentVisibilityInMessage(messageId, attachmentIndex, targetHidden = null, clientEditUid = null) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const message = currentChatHistory.find(m => m.id === messageId);
        if (!message || !Array.isArray(message.attachments)) {
            return { success: false, error: '未找到目标附件' };
        }
        const memIdx = resolveTargetAttachmentSlot(
            message.attachments,
            message.attachments[attachmentIndex] || (clientEditUid ? { _clientEditUid: clientEditUid } : null),
            attachmentIndex,
            clientEditUid
        );
        const targetAtt = message.attachments[memIdx];
        if (!targetAtt) {
            return { success: false, error: '未找到目标附件' };
        }
        const nextHidden = typeof targetHidden === 'boolean' ? targetHidden : targetAtt.hiddenInContext !== true;
        const resolvedUid = clientEditUid || getAttachmentIdentityKey(targetAtt);

        try {
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                const list = Array.isArray(latest.attachments) ? [...latest.attachments] : [];
                const idx = resolveTargetAttachmentSlot(list, targetAtt, memIdx, resolvedUid);
                if (idx < 0) return latest;
                const current = list[idx];
                const nextAtt = { ...current };
                if (nextHidden) {
                    nextAtt.hiddenInContext = true;
                } else {
                    delete nextAtt.hiddenInContext;
                }
                list[idx] = nextAtt;
                return { ...latest, attachments: list };
            }, { skipUiRefresh: true });

            if (!updated) return { success: false, error: '会话已切换或消息不存在' };
            uiHelper?.showToastNotification?.(
                nextHidden ? '附件已从上下文隐藏（再次点击小眼睛可恢复）' : '附件已恢复注入上下文',
                'info'
            );
            return { success: true, hiddenInContext: nextHidden, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to toggle attachment visibility:', error);
            uiHelper?.showToastNotification?.(`切换附件显隐失败: ${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    async function replaceAttachmentInMessage(messageId, matcherOrIndex, updatedFileData) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem || !updatedFileData) {
            return { success: false, error: '缺少替换附件所需会话信息' };
        }
        const matchesTarget = (att, idx) => {
            if (typeof matcherOrIndex === 'number') return idx === matcherOrIndex;
            if (!matcherOrIndex || typeof matcherOrIndex !== 'object') return false;
            if (matcherOrIndex.clientEditUid && (att._clientEditUid === matcherOrIndex.clientEditUid || att._fileManagerData?._clientEditUid === matcherOrIndex.clientEditUid)) return true;
            if (matcherOrIndex.targetKind === 'message' && Number.isInteger(matcherOrIndex.attachmentIndex)) {
                return idx === matcherOrIndex.attachmentIndex;
            }
            if (matcherOrIndex.attachmentId && (att.id === matcherOrIndex.attachmentId || att._fileManagerData?.id === matcherOrIndex.attachmentId)) return true;
            if (matcherOrIndex.src && (att.src === matcherOrIndex.src || att.internalPath === matcherOrIndex.src || att._fileManagerData?.internalPath === matcherOrIndex.src)) return true;
            if (Number.isInteger(matcherOrIndex.attachmentIndex) && idx === matcherOrIndex.attachmentIndex) return true;
            return false;
        };
        let targetMsgId = messageId;
        if (!targetMsgId && matcherOrIndex?.clientEditUid) {
            const matchedMsg = currentChatHistory.find(m => Array.isArray(m.attachments) && m.attachments.some(matchesTarget));
            if (matchedMsg) targetMsgId = matchedMsg.id;
        }
        if (!targetMsgId) return { success: false, error: '未定位到目标消息' };

        try {
            let replacedCount = 0;
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, targetMsgId, latest => {
                const list = Array.isArray(latest.attachments) ? [...latest.attachments] : [];
                let changed = false;
                const nextList = list.map((att, idx) => {
                    if (!changed && matchesTarget(att, idx)) {
                        changed = true;
                        replacedCount += 1;
                        return buildNormalizedMessageAttachment(att, updatedFileData);
                    }
                    return att;
                });
                return changed ? { ...latest, attachments: nextList } : latest;
            });
            return { success: replacedCount > 0 && Boolean(updated), replacedCount, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to replace attachment in message:', error);
            return { success: false, error: error.message };
        }
    }

    async function cascadeRebindHashInCurrentHistory(oldHash, updatedFileData) {
        if (!oldHash || !updatedFileData || !historyMutationAuthority?.mutate) {
            return { success: false, updatedMessages: 0, updatedAttachments: 0 };
        }
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentTopicId || !currentSelectedItem) {
            return { success: false, updatedMessages: 0, updatedAttachments: 0 };
        }
        const normalizedOldHash = String(oldHash).toLowerCase();
        const touchedMessageIds = new Set();
        let updatedAttachments = 0;
        const commit = await historyMutationAuthority.mutate({
            itemId: currentSelectedItem.id,
            itemType: currentSelectedItem.type,
            topicId: currentTopicId,
            category: 'message-attachments-cascade',
        }, latest => latest.map(message => {
            if (!Array.isArray(message?.attachments) || message.attachments.length === 0) return message;
            let msgChanged = false;
            const nextAttachments = message.attachments.map(att => {
                const isLive = att?.isLiveReference === true || att?._fileManagerData?.isLiveReference === true;
                if (isLive) return att;
                const attHash = String(att?.hash || att?._fileManagerData?.hash || '').toLowerCase();
                if (attHash !== normalizedOldHash) return att;
                msgChanged = true;
                updatedAttachments += 1;
                return buildNormalizedMessageAttachment(att, updatedFileData);
            });
            if (!msgChanged) return message;
            touchedMessageIds.add(message.id);
            return { ...message, attachments: nextAttachments };
        }));

        if (disposed || currentSelectedItemRef.get()?.id !== currentSelectedItem.id
            || currentSelectedItemRef.get()?.type !== currentSelectedItem.type
            || currentTopicIdRef.get() !== currentTopicId) {
            return { success: true, updatedMessages: touchedMessageIds.size, updatedAttachments };
        }

        if (touchedMessageIds.size > 0) {
            const byId = new Map(commit.history.map(m => [m.id, m]));
            currentChatHistoryRef.set(currentChatHistoryRef.get().map(msg => {
                if (!touchedMessageIds.has(msg.id)) return msg;
                const fresh = byId.get(msg.id);
                return fresh ? { ...msg, attachments: fresh.attachments, content: fresh.content } : msg;
            }));
            for (const msgId of touchedMessageIds) {
                const fresh = byId.get(msgId);
                if (fresh) await messageRenderer?.updateMessageUI?.(msgId, fresh);
            }
        }
        return { success: true, updatedMessages: touchedMessageIds.size, updatedAttachments };
    }

    async function reorderAttachmentsInMessage(messageId, { fromIndex = -1, toIndex = -1, orderedUids = [] } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem || !messageId) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const message = currentChatHistory.find(m => m.id === messageId);
        if (!message || !Array.isArray(message.attachments) || message.attachments.length < 2) {
            return { success: false, error: '无可调序附件' };
        }

        message.attachments.forEach(att => ensureAttachmentClientEditUid(att));
        const memoryBefore = [...message.attachments];

        try {
            let didChange = false;
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                const list = Array.isArray(latest.attachments) ? latest.attachments : [];
                const reconciled = seedAndReconcileMessageAttachments(
                    list,
                    memoryBefore,
                    { orderedUids, fromIndex, toIndex }
                );
                if (!reconciled.changed) return latest;
                didChange = true;
                return { ...latest, attachments: reconciled.attachments };
            }, { skipUiRefresh: true });

            if (!updated) {
                return { success: false, error: '会话已切换或消息不存在' };
            }

            if (didChange && sentDrafts.has(messageId)) {
                const draft = sentDrafts.get(messageId);
                if (Array.isArray(draft?.attachedFiles) && draft.attachedFiles.length >= 2) {
                    const effectiveUids = (Array.isArray(updated.attachments) ? updated.attachments : [])
                        .map(att => getAttachmentIdentityKey(att))
                        .filter(Boolean);
                    draft.attachedFiles = reconcileAttachmentsOrder(
                        draft.attachedFiles,
                        effectiveUids.length >= 2 ? effectiveUids : orderedUids,
                        { fromIndex, toIndex }
                    );
                }
            }

            return { success: true, changed: didChange, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to reorder attachments in message:', error);
            return { success: false, error: error.message };
        }
    }

    async function removeAttachmentFromMessage(messageId, attachmentIndex, clientEditUid = null) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();

        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            console.error('[ChatManager] Cannot remove attachment: missing state.');
            return { success: false, error: '当前会话状态不可用' };
        }

        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return { success: false, error: lockState.reason };
        }

        const messageIndex = currentChatHistory.findIndex(m => m.id === messageId);
        if (messageIndex === -1) {
            console.error('[ChatManager] Message not found in history:', messageId);
            return { success: false, error: '未找到目标消息' };
        }

        const message = currentChatHistory[messageIndex];
        if (!Array.isArray(message.attachments) || message.attachments.length === 0) {
            return { success: false, error: '无可移除附件' };
        }

        const memSlot = resolveTargetAttachmentSlot(
            message.attachments,
            message.attachments[attachmentIndex] || (clientEditUid ? { _clientEditUid: clientEditUid } : null),
            attachmentIndex,
            clientEditUid
        );
        const attachmentToRemove = message.attachments[memSlot];
        if (attachmentToRemove) {
            const fileName = attachmentToRemove.name;
            const resolvedUid = clientEditUid || getAttachmentIdentityKey(attachmentToRemove);
            try {
                await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                    const updatedMessage = { ...latest, attachments: [...(latest.attachments || [])] };
                    const targetIndex = resolveTargetAttachmentSlot(
                        updatedMessage.attachments,
                        attachmentToRemove,
                        memSlot,
                        resolvedUid
                    );
                    if (targetIndex < 0) return latest;
                    updatedMessage.attachments.splice(targetIndex, 1);

                    const hasRemainingSameName = fileName
                        && updatedMessage.attachments.some(att => att?.name === fileName);
                    if (!hasRemainingSameName && typeof updatedMessage.content === 'string' && fileName) {
                        const escapedFileName = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        const genericRegex = new RegExp(`\\n*\\s*\\[附加文件: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');
                        const imageRegex = new RegExp(`\\n*\\s*\\[附加图片: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');
                        const fullBlockRegex = new RegExp(`\\n*\\s*\\[附加文件: [^\\]]*${escapedFileName}[^\\]]*\\][\\s\\S]*?\\[/附加文件结束: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');

                        updatedMessage.content = updatedMessage.content
                            .replace(fullBlockRegex, '')
                            .replace(genericRegex, '')
                            .replace(imageRegex, '')
                            .trim();
                    }

                    return updatedMessage;
                });

                if (sentDrafts.has(messageId)) {
                    const draft = sentDrafts.get(messageId);
                    if (Array.isArray(draft?.attachedFiles) && draft.attachedFiles.length > 0) {
                        const draftIdx = resolveTargetAttachmentSlot(
                            draft.attachedFiles,
                            attachmentToRemove,
                            memSlot,
                            resolvedUid
                        );
                        if (draftIdx >= 0) {
                            draft.attachedFiles = draft.attachedFiles.filter((_, i) => i !== draftIdx);
                        }
                    }
                }

                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification('附件已移除', 'success');
                }
                return { success: true };
            } catch (error) {
                console.error('[ChatManager] Failed to remove attachment:', error);
                return { success: false, error: error.message };
            }
        }
        return { success: false, error: '未找到目标附件' };
    }

    async function processFilesData(files) {
        if (!files || files.length === 0) return [];

        console.log(`[ChatManager] Processing ${files.length} files...`);
        const filesToProcess = [];

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            filesToProcess.push(new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = (e) => {
                    const arrayBuffer = e.target.result;
                    if (!arrayBuffer) {
                        console.warn(`[ChatManager] FileReader received null ArrayBuffer for ${file.name}`);
                        resolve({ name: file.name, error: '无法读取文件内容' });
                        return;
                    }

                    const fileBuffer = new Uint8Array(arrayBuffer);
                    resolve({
                        name: file.name,
                        type: file.type || 'application/octet-stream',
                        data: fileBuffer,
                        size: file.size,
                        path: file.path,
                    });
                };
                reader.onerror = (err) => {
                    console.error(`[ChatManager] FileReader error for ${file.name}:`, err);
                    resolve({ name: file.name, error: `无法读取文件: ${err.message}` });
                };
                reader.readAsArrayBuffer(file);
            }));
        }

        return await Promise.all(filesToProcess);
    }

    async function insertAttachmentsToMessage(messageId, incomingAttachments, {
        insertIndex = null,
        preserveUid = false,
        preserveHidden = false,
        toastMessage = null,
        allowAnyRole = false,
    } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return { success: false, error: lockState.reason };
        }
        const targetMsg = currentChatHistory.find(m => m?.id === messageId);
        if (!targetMsg) {
            return { success: false, error: '未找到目标消息' };
        }
        if (!allowAnyRole && targetMsg.role !== 'user') {
            return { success: false, error: '仅用户消息支持添加附件' };
        }

        const normalizedList = (Array.isArray(incomingAttachments) ? incomingAttachments : [incomingAttachments])
            .map(item => toMessageAttachment(item, { preserveUid, preserveHidden }))
            .filter(Boolean);
        if (normalizedList.length === 0) {
            return { success: false, error: '没有可添加的有效附件' };
        }

        try {
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, (message) => {
                const existing = Array.isArray(message.attachments) ? [...message.attachments] : [];
                const clamped = Number.isInteger(insertIndex)
                    ? Math.max(0, Math.min(existing.length, insertIndex))
                    : existing.length;
                existing.splice(clamped, 0, ...normalizedList);
                return { ...message, attachments: existing };
            });
            if (!updated) {
                return { success: false, error: '会话已切换或消息不存在' };
            }
            syncSentDraftForMessage(messageId, updated.attachments);
            notifyIfBeforeCompactionCheckpoint(currentChatHistoryRef.get(), messageId);
            if (toastMessage !== false) {
                const msgText = typeof toastMessage === 'string'
                    ? toastMessage
                    : `成功添加 ${normalizedList.length} 个附件`;
                uiHelper?.showToastNotification?.(msgText, 'success');
            }
            return { success: true, addedCount: normalizedList.length, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to insert attachments into message:', error);
            uiHelper?.showToastNotification?.(`附件添加出错: ${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    async function transferAttachmentBetweenMessages({
        sourceMessageId,
        targetMessageId,
        sourceIndex = -1,
        sourceUid = null,
        attachment,
        insertIndex = null,
        mode = 'move',
    } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        if (!sourceMessageId || !targetMessageId || sourceMessageId === targetMessageId || !attachment) {
            return { success: false, error: '跨楼层转移参数无效' };
        }
        const targetLock = isMessageAttachmentLocked(targetMessageId);
        if (targetLock.locked) {
            uiHelper?.showToastNotification?.(targetLock.reason, 'warning');
            return { success: false, error: targetLock.reason };
        }
        if (mode === 'move') {
            const sourceLock = isMessageAttachmentLocked(sourceMessageId);
            if (sourceLock.locked) {
                uiHelper?.showToastNotification?.(sourceLock.reason, 'warning');
                return { success: false, error: sourceLock.reason };
            }
        }

        const preparedIncoming = mode === 'copy'
            ? cloneAttachmentForCopy(attachment, { targetShape: 'message', preserveHidden: false })
            : toMessageAttachment(attachment, { preserveUid: true, preserveHidden: true });
        if (!preparedIncoming) {
            return { success: false, error: '无法解析待转移的附件数据' };
        }

        inFlightAttachmentMutationsByMessage.set(sourceMessageId, (inFlightAttachmentMutationsByMessage.get(sourceMessageId) || 0) + 1);
        inFlightAttachmentMutationsByMessage.set(targetMessageId, (inFlightAttachmentMutationsByMessage.get(targetMessageId) || 0) + 1);
        try {
            let sourceChanged = false;
            let targetChanged = false;
            const commit = await runHistoryMutationWithConflictRetry({
                itemId: currentSelectedItem.id,
                itemType: currentSelectedItem.type,
                topicId: currentTopicId,
                category: 'message-attachments-transfer',
            }, (latest) => {
                sourceChanged = false;
                targetChanged = false;
                const hasSource = latest.some(m => m?.id === sourceMessageId);
                const targetEntry = latest.find(m => m?.id === targetMessageId);
                if (!targetEntry || targetEntry.role !== 'user' || isContextCheckpoint(targetEntry)) return latest;
                if (mode === 'move' && !hasSource) return latest;

                let removedSourceAtt = null;
                const afterRemove = mode === 'move'
                    ? latest.map((msg) => {
                        if (msg?.id !== sourceMessageId || !Array.isArray(msg.attachments)) return msg;
                        const slot = resolveTargetAttachmentSlot(msg.attachments, attachment, sourceIndex, sourceUid);
                        if (slot < 0) return msg;
                        const nextAtts = [...msg.attachments];
                        [removedSourceAtt] = nextAtts.splice(slot, 1);
                        sourceChanged = true;
                        return { ...msg, attachments: nextAtts };
                    })
                    : latest;

                if (mode === 'move' && !sourceChanged) return latest;

                const finalIncoming = (mode === 'move' && removedSourceAtt)
                    ? toMessageAttachment(removedSourceAtt, { preserveUid: true, preserveHidden: true })
                    : preparedIncoming;

                return afterRemove.map((msg) => {
                    if (msg?.id !== targetMessageId) return msg;
                    const existing = Array.isArray(msg.attachments) ? [...msg.attachments] : [];
                    const clamped = Number.isInteger(insertIndex)
                        ? Math.max(0, Math.min(existing.length, insertIndex))
                        : existing.length;
                    existing.splice(clamped, 0, finalIncoming);
                    targetChanged = true;
                    return { ...msg, attachments: existing };
                });
            });

            if (disposed || currentSelectedItemRef.get()?.id !== currentSelectedItem.id
                || currentSelectedItemRef.get()?.type !== currentSelectedItem.type
                || currentTopicIdRef.get() !== currentTopicId) {
                return { success: false, error: '会话已切换' };
            }
            if (!targetChanged) {
                return { success: false, error: '目标或源附件不存在，未执行变更' };
            }

            const updatedSource = commit.history.find(m => m?.id === sourceMessageId) || null;
            const updatedTarget = commit.history.find(m => m?.id === targetMessageId) || null;
            currentChatHistoryRef.set(currentChatHistoryRef.get().map((m) => {
                if (updatedSource && m?.id === sourceMessageId) {
                    return { ...m, attachments: updatedSource.attachments, content: updatedSource.content };
                }
                if (updatedTarget && m?.id === targetMessageId) {
                    return { ...m, attachments: updatedTarget.attachments, content: updatedTarget.content };
                }
                return m;
            }));

            if (updatedSource && mode === 'move') {
                const srcEl = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${sourceMessageId}"]`);
                if (srcEl) srcEl._vcpMessageModel = updatedSource;
                syncSentDraftForMessage(sourceMessageId, updatedSource.attachments);
                await messageRenderer?.updateMessageUI?.(sourceMessageId, updatedSource);
            }
            if (updatedTarget) {
                const dstEl = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${targetMessageId}"]`);
                if (dstEl) dstEl._vcpMessageModel = updatedTarget;
                syncSentDraftForMessage(targetMessageId, updatedTarget.attachments);
                await messageRenderer?.updateMessageUI?.(targetMessageId, updatedTarget);
            }
            notifyIfBeforeCompactionCheckpoint(currentChatHistoryRef.get(), targetMessageId);
            return { success: true, mode, sourceMessage: updatedSource, targetMessage: updatedTarget };
        } catch (error) {
            console.error('[ChatManager] Failed to transfer attachment between messages:', error);
            uiHelper?.showToastNotification?.(`转移附件失败: ${error.message}`, 'error');
            return { success: false, error: error.message };
        } finally {
            for (const id of [sourceMessageId, targetMessageId]) {
                const rem = (inFlightAttachmentMutationsByMessage.get(id) || 1) - 1;
                if (rem <= 0) inFlightAttachmentMutationsByMessage.delete(id);
                else inFlightAttachmentMutationsByMessage.set(id, rem);
            }
        }
    }

    async function addAttachmentsToMessage(messageId, droppedFilesData) {
        console.log(`[ChatManager] addAttachmentsToMessage triggered for messageId: ${messageId}`, droppedFilesData);

        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();

        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            console.error('[ChatManager] Context missing:', {
                hasHistory: !!currentChatHistory,
                currentTopicId,
                selectedItem: currentSelectedItem?.id,
            });
            return;
        }

        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return;
        }

        const messageIndex = currentChatHistory.findIndex(m => m.id === messageId);
        if (messageIndex === -1) {
            console.error(`[ChatManager] Message with ID ${messageId} not found in current history.`);
            return;
        }

        try {
            const results = await electronAPI.handleFileDrop(currentSelectedItem.id, currentTopicId, droppedFilesData);

            const successfulAttachments = (Array.isArray(results) ? results : [])
                .filter(r => r?.success && r.attachment)
                .map(r => toMessageAttachment({
                    ...r.attachment,
                    name: r.name || r.attachment.name,
                }, { preserveUid: false }))
                .filter(Boolean);

            if (successfulAttachments.length === 0) {
                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification('附件添加失败：无法处理文件', 'error');
                }
                return;
            }

            await insertAttachmentsToMessage(messageId, successfulAttachments, {
                preserveUid: true,
                allowAnyRole: true,
            });
        } catch (error) {
            console.error('[ChatManager] Failed to add attachments:', error);
            if (uiHelper && uiHelper.showToastNotification) {
                uiHelper.showToastNotification(`附件添加出错: ${error.message}`, 'error');
            }
        }
    }

    async function displayTopicTimestampBubble(itemId, itemType, topicId) {
        const { chatMessagesDiv } = elements;
        const chatMessagesContainer = document.querySelector('.chat-messages-container');

        if (!chatMessagesDiv || !chatMessagesContainer) {
            console.warn('[displayTopicTimestampBubble] Missing chatMessagesDiv or chatMessagesContainer.');
            const existingBubble = document.getElementById('topicTimestampBubble');
            if (existingBubble) existingBubble.style.display = 'none';
            return;
        }

        let timestampBubble = document.getElementById('topicTimestampBubble');
        if (!timestampBubble) {
            timestampBubble = document.createElement('div');
            timestampBubble.id = 'topicTimestampBubble';
            timestampBubble.className = 'topic-timestamp-bubble';
            if (chatMessagesDiv.firstChild) {
                chatMessagesDiv.insertBefore(timestampBubble, chatMessagesDiv.firstChild);
            } else {
                chatMessagesDiv.appendChild(timestampBubble);
            }
        } else {
            if (chatMessagesDiv.firstChild !== timestampBubble) {
                chatMessagesDiv.insertBefore(timestampBubble, chatMessagesDiv.firstChild);
            }
        }

        if (!itemId || !topicId) {
            timestampBubble.style.display = 'none';
            return;
        }

        try {
            const currentSelectedItem = currentSelectedItemRef?.get?.();
            let itemConfigFull = (currentSelectedItem?.id === itemId && currentSelectedItem?.type === itemType)
                ? (currentSelectedItem.config || currentSelectedItem)
                : null;
            let currentTopicObj = itemConfigFull?.topics?.find?.(t => t.id === topicId);

            if (!currentTopicObj?.createdAt) {
                if (itemType === 'agent') {
                    itemConfigFull = await electronAPI.getAgentConfig(itemId);
                } else if (itemType === 'group') {
                    itemConfigFull = await electronAPI.getAgentGroupConfig(itemId);
                }
                currentTopicObj = itemConfigFull && !itemConfigFull.error && itemConfigFull.topics
                    ? itemConfigFull.topics.find(t => t.id === topicId)
                    : null;
            }

            if (itemConfigFull && !itemConfigFull.error && itemConfigFull.topics) {
                if (currentTopicObj && currentTopicObj.createdAt) {
                    const date = new Date(currentTopicObj.createdAt);
                    const formattedDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                    timestampBubble.textContent = `话题创建于 ${formattedDate}`;
                    timestampBubble.style.display = 'block';
                } else {
                    console.warn(`[displayTopicTimestampBubble] Topic ${topicId} not found or has no createdAt for ${itemType} ${itemId}.`);
                    timestampBubble.style.display = 'none';
                }
            } else {
                console.error('[displayTopicTimestampBubble] Could not load config or topics for', itemType, itemId, 'Error:', itemConfigFull?.error);
                timestampBubble.style.display = 'none';
            }
        } catch (error) {
            console.error('[displayTopicTimestampBubble] Error fetching topic creation time for', itemType, itemId, 'topic', topicId, ':', error);
            timestampBubble.style.display = 'none';
        }
    }

    async function attemptTopicSummarizationIfNeeded(target = null) {
        const currentSelectedItem = currentSelectedItemRef?.get?.();
        const activeTopicId = currentTopicIdRef?.get?.();
        const hasExplicitTarget = target !== null && target !== undefined;
        const targetAgentId = hasExplicitTarget
            ? target?.agentId
            : (currentSelectedItem?.type === 'agent' ? currentSelectedItem.id : null);
        const targetTopicId = hasExplicitTarget
            ? target?.topicId
            : activeTopicId;

        if (!targetAgentId || !targetTopicId || /^sidechat_/.test(String(targetTopicId))) return;

        const isWindowsPlatform = typeof navigator !== 'undefined'
            && /Win/i.test(navigator.platform || navigator.userAgent || '');
        const normalizedAgentKey = isWindowsPlatform ? String(targetAgentId).toLowerCase() : String(targetAgentId);
        const summaryKey = `${normalizedAgentKey}:${targetTopicId}`;
        if (inFlightTopicSummaries.has(summaryKey)) return;
        inFlightTopicSummaries.add(summaryKey);

        const retryMap = typeof topicSummaryRetryState !== 'undefined' ? topicSummaryRetryState : null;
        const recordRetryFailure = (messageCount) => {
            if (!retryMap) return;
            const prev = retryMap.get(summaryKey);
            retryMap.set(summaryKey, {
                failures: (prev?.failures || 0) + 1,
                lastCount: messageCount,
                lastAt: Date.now(),
            });
        };

        let observedEffectiveCount = 0;
        try {
            // 流式收尾不传 history：先用话题列表排除已起名的话题，避免每轮都跨进程复制整份历史。
            // 前台副本只用于省略预检；需要起名时仍在读完历史后按最新配置复核。
            if (!Array.isArray(target?.history) && !retryMap?.has(summaryKey)
                && typeof electronAPI.getAgentTopics === 'function') {
                const localTopics = currentSelectedItem?.id === targetAgentId
                    ? currentSelectedItem.config?.topics ?? currentSelectedItem.topics : null;
                const localTopic = localTopics?.find?.(topic => topic?.id === targetTopicId);
                if (!localTopic || !globalThis.topicTitleInput.isUntitled(localTopic.name, 'agent')) {
                    let list;
                    try {
                        list = await electronAPI.getAgentTopics(targetAgentId);
                    } catch { /* 预检失败时沿用原有读取流程 */ }
                    const topic = Array.isArray(list) && list.find(t => t?.id === targetTopicId);
                    if (topic && !globalThis.topicTitleInput.isUntitled(topic.name, 'agent')) return;
                }
            }
            // afterPersist 已完成落盘；未显式传入 history 时统一从权威历史存储读取，避免前台内存引用滞后漏判
            const targetHistory = Array.isArray(target?.history)
                ? target.history
                : await getHistory(targetAgentId, 'agent', targetTopicId);

            if (!Array.isArray(targetHistory)) return;
            const checkpointPredicate = typeof isContextCheckpoint === 'function' ? isContextCheckpoint : () => false;
            const effectiveMessages = targetHistory.filter(m =>
                m && !m.isThinking && (m.role === 'user' || m.role === 'assistant') && !checkpointPredicate(m)
            );
            observedEffectiveCount = effectiveMessages.length;
            if (observedEffectiveCount < 4) return;

            const retryEntry = retryMap?.get(summaryKey);
            if (retryEntry) {
                if (retryEntry.failures >= 3) return;
                const hasNewTurn = observedEffectiveCount >= retryEntry.lastCount + 2;
                const cooldownElapsed = Date.now() - retryEntry.lastAt >= 60000;
                if (!hasNewTurn && !cooldownElapsed) return;
            }

            // 强制从文件系统重新加载最新的配置，确保标题检查的准确性，且不提前写回内存状态以免切换串台
            const agentConfigForSummary = await electronAPI.getAgentConfig(targetAgentId);
            if (!agentConfigForSummary || agentConfigForSummary.error) {
                console.error('[TopicSummary] Failed to get fresh agent config for summarization:', agentConfigForSummary?.error);
                recordRetryFailure(observedEffectiveCount);
                return;
            }

            const topics = Array.isArray(agentConfigForSummary.topics) ? agentConfigForSummary.topics : [];
            const currentTopicObject = topics.find(t => t.id === targetTopicId);
            if (!currentTopicObject) {
                retryMap?.delete(summaryKey);
                return;
            }

            const currentAgentName = agentConfigForSummary.name || 'AI';
            if (!globalThis.topicTitleInput.isUntitled(currentTopicObject.name, 'agent')) {
                retryMap?.delete(summaryKey);
                return;
            }

            if (messageRenderer && typeof messageRenderer.summarizeTopicFromMessages === 'function') {
                const summarizedTitle = await messageRenderer.summarizeTopicFromMessages(effectiveMessages, currentAgentName);
                if (summarizedTitle && !globalThis.topicTitleInput.isUntitled(summarizedTitle, 'agent')) {
                    const saveResult = await electronAPI.saveAgentTopicTitle(
                        targetAgentId,
                        targetTopicId,
                        summarizedTitle,
                        { onlyIfDefault: true }
                    );
                    if (saveResult?.skipped) {
                        retryMap?.delete(summaryKey);
                        return;
                    }
                    if (saveResult?.success) {
                        retryMap?.delete(summaryKey);
                        const latestSelected = currentSelectedItemRef?.get?.();
                        const sameSelectedAgent = latestSelected?.type === 'agent'
                            && typeof latestSelected.id === 'string'
                            && (latestSelected.id === targetAgentId
                                || (isWindowsPlatform && latestSelected.id.toLowerCase() === normalizedAgentKey));
                        if (sameSelectedAgent && Array.isArray(saveResult.topics)) {
                            const refreshedSelected = latestSelected.config
                                ? { ...latestSelected, config: { ...latestSelected.config, topics: saveResult.topics } }
                                : { ...latestSelected, topics: saveResult.topics };
                            currentSelectedItemRef.set(refreshedSelected);
                            // 真实 Electron 运行态由 agent-topics-changed 安全刷新（带拖拽与内联编辑避让）
                            if (typeof electronAPI?.onAgentTopicsChanged !== 'function'
                                && document.getElementById('tabContentTopics')?.classList.contains('active')) {
                                if (topicListManager) topicListManager.loadTopicList();
                            }
                        }
                    } else {
                        recordRetryFailure(observedEffectiveCount);
                        console.error(`[TopicSummary] Failed to save new topic title "${summarizedTitle}":`, saveResult?.error);
                    }
                } else {
                    recordRetryFailure(observedEffectiveCount);
                }
            } else {
                console.error('[TopicSummary] summarizeTopicFromMessages function is not defined or not accessible via messageRenderer.');
            }
        } catch (error) {
            if (observedEffectiveCount >= 4) recordRetryFailure(observedEffectiveCount);
            console.error('[TopicSummary] Error during attemptTopicSummarizationIfNeeded:', error);
        } finally {
            inFlightTopicSummaries.delete(summaryKey);
        }
    }

    function createRequestTextOptions(agentConfig, history, currentUserMessageId) {
        const rules = Array.isArray(agentConfig?.stripRegexes) ? agentConfig.stripRegexes : [];
        const depths = buildTurnDepthMap(history);
        return {
            transformMessageText: ({ text, message }) => {
                if (message.id === currentUserMessageId || !depths.has(message.id)) return text;
                return applyRegexRules(text, rules, 'context', message.role, depths.get(message.id));
            },
            postProcessMessageContent: async ({ content: parts, message }) => {
                if (message.id !== currentUserMessageId
                    || !parts.some(part => part?.type === 'text' && part.text.includes(CANVAS_PLACEHOLDER))) return parts;
                let replacement;
                try {
                    const canvas = await electronAPI.getLatestCanvasContent();
                    replacement = canvas && !canvas.error
                        ? `\n[Canvas Content]\n${canvas.content || ''}\n[Canvas Path]\n${canvas.path || 'No file path'}\n[Canvas Errors]\n${canvas.errors || 'No errors'}\n`
                        : '\n[Canvas content could not be loaded]\n';
                } catch (error) {
                    console.error('Error fetching canvas content:', error);
                    replacement = '\n[Error loading canvas content]\n';
                }
                return updateFirstTextPart(parts, text => text.replaceAll(CANVAS_PLACEHOLDER, replacement));
            },
        };
    }
    // 新话题还没建好或附件还在处理时按发送：等好了再发这一条，期间再按不会多发。
    const heldSends = new Set();
    function getSendHold() {
        if (pendingTopicCreation?.isCurrent()) return pendingTopicCreation;
        const scope = { itemId: currentSelectedItemRef.get()?.id, itemType: currentSelectedItemRef.get()?.type, topicId: currentTopicIdRef.get() };
        return scope.topicId && attachedFilesRef?.processingIn?.(scope)?.length ? scope : null;
    }
    async function waitForSendHold(hold) {
        const key = hold === pendingTopicCreation ? 'creating' : JSON.stringify(hold);
        if (heldSends.has(key)) return false;
        heldSends.add(key);
        try {
            if (key === 'creating') return await hold.opened;
            const text = elements.messageInput.value;
            const refuse = reason => {
                uiHelper.showToastNotification(`${reason}，消息未发送，草稿已保留`, 'warning');
                return false;
            };
            let processing;
            while ((processing = attachedFilesRef.processingIn(hold)).length) {
                const results = await Promise.all(processing);
                if (disposed) return false;
                if (results.includes(false)) return refuse('有附件处理失败');
            }
            if (!isScopeVisible(hold)) return refuse('附件处理期间切换了话题');
            if (elements.messageInput.value !== text) return refuse('附件处理期间草稿有改动');
            return true;
        } finally {
            heldSends.delete(key);
        }
    }

    async function handleSendMessage(request = null) {
        // 快捷消息不带输入框里的草稿和附件，不用等
        const hold = request ? null : getSendHold();
        if (hold && !await waitForSendHold(hold)) return;
        // 兼容渲染 Surface 的文本发送能力。AI 消息快捷按钮等调用方只提交
        // 一段独立文本；将其规范化为请求对象，避免错误回退到主输入框草稿，
        // 同时禁止把输入框中尚未发送的附件混入快捷消息。
        if (typeof request === 'string') {
            request = {
                content: request,
                attachments: [],
                propagateError: true,
            };
        }

        const { messageInput } = elements;
        const renderTarget = request?.domRenderer || messageRenderer;
        const input = request?.input || messageInput;
        const rawInputSnapshot = typeof request?.content === 'string' ? request.content : input.value;
        let content = rawInputSnapshot; // Use let as it might be modified
        const attachedFiles = Array.isArray(request?.attachments) ? request.attachments : attachedFilesRef.get();
        const sendSelectedItemRef = request?.conversation?.selectedItemRef || currentSelectedItemRef;
        const sendTopicIdRef = request?.conversation?.topicIdRef || currentTopicIdRef;
        const sendHistoryRef = request?.conversation?.historyRef || currentChatHistoryRef;
        const currentSelectedItem = sendSelectedItemRef.get();
        const currentTopicId = sendTopicIdRef.get();
        const globalSettings = globalSettingsRef.get();
        const notifySendState = request?.conversation ? () => {} : notifySendStateChanged;
        const sendContext = {
            agentId: currentSelectedItem.id,
            itemType: currentSelectedItem.type || 'agent',
            agentName: currentSelectedItem.name || currentSelectedItem.id,
            topicId: currentTopicId,
            isGroupMessage: currentSelectedItem.type === 'group',
            avatarUrl: currentSelectedItem.avatarUrl,
            avatarColor: (currentSelectedItem.config || currentSelectedItem)?.avatarCalculatedColor
        };
        const isSendContextCurrent = () => {
            if (request?.conversation && request.conversation.isActive?.() === false) return false;
            const activeItem = sendSelectedItemRef.get();
            return activeItem?.id === sendContext.agentId
                && activeItem?.type === sendContext.itemType
                && sendTopicIdRef.get() === sendContext.topicId;
        };

        if (!content && attachedFiles.length === 0) return;
        if (!currentSelectedItem.id || !currentTopicId) {
            const error = new Error('请先选择一个项目和话题。');
            if (!request?.conversation) uiHelper.showToastNotification(error.message, 'error');
            if (request?.propagateError) throw error;
            return;
        }
        if (!globalSettings.vcpServerUrl) {
            const error = new Error('请先在全局设置中配置 VCP 服务器 URL。');
            if (!request?.conversation) {
                uiHelper.showToastNotification(error.message, 'error');
                uiHelper.openModal('globalSettingsModal');
            }
            if (request?.propagateError) throw error;
            return;
        }

        if (!request?.conversation) setNextUiEmptyStateActive(false);

        if (currentSelectedItem.type === 'group') {
            if (request?.conversation) {
                const error = new Error('独立群聊尚未接入 Surface-owned 群组 operation');
                if (request.propagateError) throw error;
                return;
            }
            // 刚编辑的内容先存完再发，主进程读到的才是新内容
            if (await historyMutationAuthority?.settled?.({ itemId: currentSelectedItem.id, itemType: 'group', topicId: currentTopicId }) === false) {
                uiHelper.showToastNotification('刚才的编辑没有保存成功，消息未发送', 'error');
                return;
            }
            let groupResult;
            if (groupRenderer && typeof groupRenderer.handleSendGroupMessage === 'function') {
                groupResult = await groupRenderer.handleSendGroupMessage(
                    currentSelectedItem.id,
                    currentTopicId,
                    { text: content, attachments: attachedFiles.map(af => ({ type: af.file.type, src: af.localPath, name: af.originalName, size: af.file.size })) },
                    globalSettings.userName || '用户'
                );
            } else {
                uiHelper.showToastNotification("群聊功能模块未加载，无法发送消息。", 'error');
                return;
            }
            if (!request && groupResult?.success !== false && isSendContextCurrent()) {
                const clearedByGroupRenderer = messageInput.value === '' && attachedFilesRef.get().length === 0;
                const untouchedLegacyDraft = groupResult === undefined
                    && messageInput.value === rawInputSnapshot
                    && attachedFilesRef.get() === attachedFiles;
                if (clearedByGroupRenderer || untouchedLegacyDraft) {
                    if (untouchedLegacyDraft) {
                        attachedFilesRef.set([]);
                        if (mainRendererFunctions.updateAttachmentPreview) mainRendererFunctions.updateAttachmentPreview();
                    }
                    resetComposerInputValue(messageInput);
                }
            }
            // messageInput.focus();
            return groupResult;
        }

        // --- Standard Agent Message Sending ---
        const sendSignature = `${sendContext.agentId}:${sendContext.topicId}`;
        if (isContextCompacting({ itemId: sendContext.agentId, itemType: sendContext.itemType, topicId: sendContext.topicId })) {
            uiHelper.showToastNotification('上下文正在压缩，请等待完成后再发送', 'warning');
            return;
        }
        if (pendingSendContexts.has(sendSignature)) {
            uiHelper.showToastNotification('该话题已有消息正在启动，请稍候。', 'warning');
            return;
        }
        pendingSendContexts.add(sendSignature);
        try {
        notifySendState();
        let effectiveAttachedFiles = attachedFiles;
        // 仅当由主输入框真实草稿发起（!request）时才展开 @{...} 路径引用，免疫渲染气泡 data-send 快捷回复注入
        if (!request && content && content.includes('@{') && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions) {
            const expanded = await globalThis.VCPSourceLinkHelper.expandDraftBraceMentions({
                draftText: content,
                chatAPI: electronAPI,
                agentId: sendContext.agentId,
                topicId: sendContext.topicId,
                itemType: 'agent',
                doc: typeof document !== 'undefined' ? document : null,
                toast: (msg, ty) => uiHelper?.showToastNotification?.(msg, ty),
            });
            if (!isSendContextCurrent() || expanded.aborted) return;
            content = expanded.cleanedText;
            if (expanded.composerAttachments?.length > 0) {
                effectiveAttachedFiles = [...attachedFiles, ...expanded.composerAttachments];
            }
            if (!content && effectiveAttachedFiles.length === 0) {
                uiHelper?.showToastNotification?.('已跳过超限文件，当前没有可发送的内容', 'info');
                return;
            }
        }

        const uiAttachments = [];
        if (effectiveAttachedFiles.length > 0) {
            for (const af of effectiveAttachedFiles) {
                const fileManagerData = af._fileManagerData || {};
                const editUid = af._clientEditUid || fileManagerData._clientEditUid;
                uiAttachments.push({
                    type: fileManagerData.type || af.file.type,
                    src: af.localPath,
                    name: af.originalName,
                    size: af.file.size,
                    ...(af.isLiveReference || fileManagerData.isLiveReference ? { isLiveReference: true } : {}),
                    ...(editUid ? { _clientEditUid: editUid } : {}),
                    _fileManagerData: fileManagerData
                });
            }
        }

        const existingCheckpoint = request?.checkpointMessageId
            ? sendHistoryRef.get().find(message => message.id === request.checkpointMessageId && isContextCheckpoint(message))
            : null;
        if (request?.checkpointMessageId && (!existingCheckpoint
            || sendHistoryRef.get().at(-1)?.id !== existingCheckpoint.id)) {
            throw new Error('压缩快照后已有新消息，已取消重复接续');
        }
        const userMessage = existingCheckpoint || {
            role: 'user',
            name: globalSettings.userName || '用户',
            content: content, // Use raw content for UI
            timestamp: Date.now(),
            id: `msg_${Date.now()}_user_${Math.random().toString(36).substring(2, 9)}`,
            attachments: uiAttachments
        };

        const agentConfig = currentSelectedItem.config || currentSelectedItem;
        const replacedMessageIds = Array.isArray(request?.replacedMessageIds) ? request.replacedMessageIds : [];
        const getExtraContextHistory = () => typeof request?.conversation?.getContextHistory === 'function'
            ? (request.conversation.getContextHistory() || [])
            : (Array.isArray(request?.contextHistory) ? request.contextHistory : []);
        const sendScope = { itemId: sendContext.agentId, itemType: sendContext.itemType, topicId: sendContext.topicId };
        const historyBeforeSend = sendHistoryRef.get();
        // 主输入框发送且话题空闲时先出气泡、清空输入框；回复进行中的仍走暂挂队列。
        let sentOptimistically = false;
        const withdrawOptimisticSend = () => {
            if (!retractOptimisticSend(userMessage.id)) return false;
            restoreSentDrafts([userMessage], sendScope);
            return true;
        };
        if (!request && renderTarget && typeof electronAPI.topicAdmissionSubmit === 'function'
            && isSendContextCurrent() && input.value === rawInputSnapshot && attachedFilesRef.get() === attachedFiles
            && !historyBeforeSend.some(message => message.isThinking || optimisticSends.has(message.id))
            && !streamProjection?.snapshotConversation?.(sendScope)?.length) {
            sentOptimistically = true;
            optimisticSends.set(userMessage.id, sendScope);
            sendHistoryRef.set([...historyBeforeSend, userMessage]);
            rememberSentDraft(userMessage.id, { content: rawInputSnapshot, attachedFiles: [...attachedFiles] });
            attachedFilesRef.set([]);
            mainRendererFunctions.updateAttachmentPreview?.();
            resetComposerInputValue(input);
            Promise.resolve(renderTarget.renderMessage(userMessage)).then(item => {
                // 渲染完成前已撤回或已切走话题
                if (!isSendContextCurrent() || !sendHistoryRef.get().some(message => message.id === userMessage.id)) item?.remove?.();
            }).catch(error => console.error('[ChatManager] Failed to render outgoing message:', error));
            await waitForNextPaint();
        }
        // 刚编辑的内容先存完再发，请求里不会带旧内容
        if (!request && await historyMutationAuthority?.settled?.(sendScope) === false) {
            withdrawOptimisticSend();
            uiHelper.showToastNotification('刚才的编辑没有保存成功，消息未发送，草稿已保留', 'error');
            return;
        }
        if (!existingCheckpoint && globalSettings.enableContextCompaction === true) {
            // 估算和压缩只看已有历史，不含刚放出的气泡。
            const settledHistoryRef = {
                get: () => sendHistoryRef.get().filter(message => message.id !== userMessage.id),
                set: history => sendHistoryRef.set(optimisticSends.has(userMessage.id) ? [...history, userMessage] : history),
            };
            const preflight = (afterCompaction, history) => preflightContextSend({
                electronAPI, agentConfig, context: sendContext, createRequestTextOptions, afterCompaction,
                history, pendingMessage: userMessage,
                extraContextHistory: getExtraContextHistory(),
            });
            try {
                const { shouldCompact } = await preflight(false, sentOptimistically ? historyBeforeSend : settledHistoryRef.get());
                // 气泡已经放出来的，切走话题也照常发出。
                if ((!sentOptimistically && !isSendContextCurrent()) || request?.signal?.aborted) return;
                if (shouldCompact) {
                    if (!isSendContextCurrent()) throw new Error('上下文需要先压缩，请回到该话题后重新发送');
                    const preview = summarizeCompactionInput(settledHistoryRef.get());
                    const previewDetail = `${preview.sourceCount} 条历史 · ${preview.anchors} 个标识符锚点`
                        + (preview.openWindows ? ` · ${preview.openWindows} 个未决窗口` : '');
                    uiHelper.showToastNotification(`上下文接近容量，自动压缩中：${previewDetail}`, 'warning');
                    let compacted;
                    try {
                        compacted = await compactContext({
                            scope: sendScope,
                            historyRef: settledHistoryRef, renderedHistoryRef: sendHistoryRef,
                            selectedRef: sendSelectedItemRef, topicRef: sendTopicIdRef,
                            renderTarget, allowPendingSend: true,
                            // 磁盘上还留着待替换的旧问答：只压缩到它之前，压缩后也不带回画面
                            ...(replacedMessageIds.length ? { throughMessageId: sendHistoryRef.get().at(-1)?.id } : {}),
                        });
                        if (replacedMessageIds.length && isSendContextCurrent()) {
                            sendHistoryRef.set(sendHistoryRef.get().filter(message => !replacedMessageIds.includes(message?.id)));
                        }
                    } catch (error) {
                        throw new Error(`自动压缩失败：${error.message}`, { cause: error });
                    }
                    if ((!sentOptimistically && !isSendContextCurrent()) || request?.signal?.aborted) return;
                    await preflight(true, isSendContextCurrent() ? settledHistoryRef.get() : compacted.history);
                    if ((!sentOptimistically && !isSendContextCurrent()) || request?.signal?.aborted) return;
                }
            } catch (error) {
                if (!withdrawOptimisticSend() && (!isSendContextCurrent() || request?.signal?.aborted)) return;
                uiHelper.showToastNotification(`发送失败，草稿已保留：${error.message}`, 'error');
                if (request?.propagateError) throw error;
                return;
            }
        }
        const clearTopicUnreadOnUserSend = async (targetAgentId, targetTopicId) => {
            if (!targetAgentId || !targetTopicId || String(targetTopicId).startsWith('sidechat_')) return;
            let clearedOnDisk = false;
            if (typeof electronAPI?.setTopicUnread === 'function') {
                try {
                    const readResult = await electronAPI.setTopicUnread(targetAgentId, targetTopicId, false);
                    if (readResult?.success) {
                        clearedOnDisk = true;
                    } else {
                        console.warn('[ChatManager] Failed to mark topic as read:', readResult?.error);
                    }
                } catch (error) {
                    console.warn('[ChatManager] Failed to clear persistent topic unread state:', error);
                }
            }
            if (clearedOnDisk) {
                const manager = topicListManager || window.topicListManager;
                manager?.markTopicReadInMemory?.(targetAgentId, 'agent', targetTopicId);
                const seenRefs = new Set([sendSelectedItemRef, currentSelectedItemRef]);
                for (const targetRef of seenRefs) {
                    replaceSelectedAgentTopicUnread(targetRef, targetAgentId, targetTopicId, false);
                }
            }
            if (itemListManager && typeof itemListManager.refreshUnreadCounts === 'function') {
                itemListManager.refreshUnreadCounts();
            } else if (itemListManager) {
                itemListManager.loadItems();
            }
        };

        if (!request?.conversation && !request?.checkpointMessageId
            && typeof electronAPI.topicAdmissionSubmit === 'function') {
            try {
                const accepted = await electronAPI.topicAdmissionSubmit({
                    scope: {
                        itemId: sendContext.agentId,
                        itemType: 'agent',
                        topicId: sendContext.topicId,
                    },
                    message: userMessage,
                    requestId: userMessage.id,
                    triggerPolicy: 'reply',
                });
                if (!accepted?.success) {
                    throw new Error(accepted?.error || accepted?.code || '消息暂挂失败');
                }
                if (!request) rememberSentDraft(userMessage.id, { content: rawInputSnapshot, attachedFiles: [...attachedFiles] });
                if (!sentOptimistically && isSendContextCurrent() && input.value === rawInputSnapshot
                    && (request || attachedFilesRef.get() === attachedFiles)) {
                    if (!request) {
                        attachedFilesRef.set([]);
                        mainRendererFunctions.updateAttachmentPreview?.();
                        resetComposerInputValue(input);
                    }
                }
                await clearTopicUnreadOnUserSend(sendContext.agentId, sendContext.topicId);
                notifySendState();
                return accepted;
            } catch (error) {
                if (withdrawOptimisticSend() || isSendContextCurrent()) {
                    uiHelper.showToastNotification(`发送失败，草稿已保留：${error.message}`, 'error');
                }
                if (request?.propagateError) throw error;
                return;
            }
        }

        const optimisticHistory = existingCheckpoint ? [...sendHistoryRef.get()] : [...sendHistoryRef.get(), userMessage];
        if (isSendContextCurrent()) {
            sendHistoryRef.set(optimisticHistory);
        }
        let userMessageItem = null;
        if (renderTarget && !existingCheckpoint) {
            userMessageItem = await renderTarget.renderMessage(userMessage);
        }
        if (!isSendContextCurrent()) {
            // renderMessage targets the shared chat container. If selection
            // changed while it awaited, retract the stale DOM projection;
            // the message still belongs to and is saved in its source topic.
            userMessageItem?.remove?.();
        }

        // Save history with the user message before adding the thinking message or making API calls
        let sendHistory;
        try {
            sendHistory = existingCheckpoint
                ? [...sendHistoryRef.get()]
                : await persistOutgoingUserMessage(sendContext, userMessage, replacedMessageIds);
        } catch (error) {
            // The draft is consumed only after the durable write succeeds. If
            // persistence fails, retract the optimistic projection and leave
            // the initiating input/attachments available for retry.
            if (isSendContextCurrent()) {
                sendHistoryRef.set(
                    sendHistoryRef.get().filter(message => message?.id !== userMessage.id)
                );
                userMessageItem?.remove?.();
                notifySendState();
                if (!request?.conversation) uiHelper.showToastNotification(`发送失败，草稿已保留: ${error.message}`, 'error');
            }
            console.error('[ChatManager] Failed to persist outgoing message:', error);
            if (request?.propagateError) throw error;
            return;
        }

        // Consume only the exact draft transaction that was durably saved.
        // Both the text and attachment-array identity must still match, so an
        // attachment added while the save was pending cannot be discarded.
        if (
            isSendContextCurrent()
            && input.value === rawInputSnapshot
            && (request || attachedFilesRef.get() === attachedFiles)
        ) {
            if (!request) {
                attachedFilesRef.set([]);
                if (mainRendererFunctions.updateAttachmentPreview) mainRendererFunctions.updateAttachmentPreview();
                resetComposerInputValue(messageInput);
            }
        }

        // 用户真实发言已持久化落盘：同步清除 TopicSponsor/手动设置的持久化未读标记。
        // 侧聊子话题与流中自动压缩接续（checkpointMessageId）不触碰主话题未读书签与主列表角标。
        const isSideConversation = !!request?.conversation;
        const isAutomaticCompactionContinuation = Boolean(request?.checkpointMessageId);
        if (!isSideConversation && !isAutomaticCompactionContinuation) {
            await clearTopicUnreadOnUserSend(sendContext.agentId, sendContext.topicId);
        }

        const thinkingMessageId = `msg_${Date.now()}_assistant_${Math.random().toString(36).substring(2, 9)}`;
        const thinkingMessage = {
            role: 'assistant',
            name: currentSelectedItem.name || currentSelectedItem.id || 'AI', // 修复：使用 ID 作为更可靠的回退
            content: '思考中',
            timestamp: Date.now(),
            id: thinkingMessageId,
            isThinking: true,
            replyToMessageId: userMessage.id,
            agentId: sendContext.agentId,
            topicId: sendContext.topicId,
            context: sendContext,
            avatarUrl: currentSelectedItem.avatarUrl,
            avatarColor: (currentSelectedItem.config || currentSelectedItem)?.avatarCalculatedColor
        };

        let thinkingMessageItem = null;
        let releaseStreamConsumerRoute = null;
        let settleOwnedStreamOperation = null;
        let ownedStreamSettled = false;
        const triggerDesktopNotify = (opts = {}) => {
            if (isSideConversation || sendContext.itemType === 'group' || typeof electronAPI?.desktopTaskNotify !== 'function') {
                return;
            }
            const notifyContext = opts.context || sendContext;
            const activeSelected = currentSelectedItemRef.get();
            const isActiveTopic = Boolean(
                activeSelected?.id
                && notifyContext?.agentId === activeSelected.id
                && notifyContext?.topicId === currentTopicIdRef.get()
            );
            import('./renderer/desktopTaskNotificationNotifier.js')
                .then(m => m.notifyDesktopTaskOutcome({
                    api: electronAPI,
                    messageId: thinkingMessage.id,
                    context: notifyContext,
                    isActiveTopic,
                    selectedItem: activeSelected,
                    ...opts,
                }))
                .catch(() => {});
        };
        const ownedStreamTerminal = request?.awaitTerminal
            ? new Promise(resolve => { settleOwnedStreamOperation = resolve; })
            : null;
        if (renderTarget && isSendContextCurrent()) {
            thinkingMessageItem = await renderTarget.renderMessage(thinkingMessage);
            if (!isSendContextCurrent()) {
                thinkingMessageItem?.remove?.();
                thinkingMessageItem = null;
            } else if (thinkingMessageItem && !request?.conversation) {
                // 不再走通用 scrollToBottom 状态机：agent 气泡自身已经在同一轮
                // renderMessage 中排过一次滚动，紧接着再调用会被 frameId 合并，
                // 无法保证按这个新气泡完成布局后的 scrollHeight 再提交。
                // 从气泡反查实际滚动容器，下一布局帧直接滚到它的真实底部。
                const scrollContainer = thinkingMessageItem.closest('.chat-messages-container');
                const ownerWindow = thinkingMessageItem.ownerDocument?.defaultView;
                ownerWindow?.requestAnimationFrame?.(() => {
                    if (
                        thinkingMessageItem.isConnected
                        && scrollContainer?.isConnected
                        && isSendContextCurrent()
                    ) {
                        scrollContainer.scrollTop = Math.max(
                            0,
                            scrollContainer.scrollHeight - scrollContainer.clientHeight
                        );
                    }
                });
            }
        }
        if (isSendContextCurrent()) {
            sendHistoryRef.set(insertAfterMessage(
                sendHistoryRef.get(),
                userMessage.id,
                thinkingMessage
            ));
            notifySendState();
        }
        const removeThinkingFromSource = async () => {
            releaseStreamConsumerRoute?.();
            releaseStreamConsumerRoute = null;
            renderTarget?.discardStreaming?.(thinkingMessage.id);
            try {
                const sourceHistory = await getHistory(sendContext.agentId, sendContext.itemType || 'agent', sendContext.topicId);
                if (!Array.isArray(sourceHistory)) return null;
                const cleanedHistory = sourceHistory.filter(message => message.id !== thinkingMessage.id);
                if (cleanedHistory.length !== sourceHistory.length) {
                    const saveResult = await saveHistory(sendContext.agentId, sendContext.itemType || 'agent', sendContext.topicId, cleanedHistory);
                    if (saveResult?.success === false) {
                        throw new Error(saveResult.error || '清理临时消息失败');
                    }
                }
                if (isSendContextCurrent()) {
                    sendHistoryRef.set(
                        sendHistoryRef.get().filter(message => message?.id !== thinkingMessage.id)
                    );
                    if (typeof renderTarget?.removeMessage === 'function') await renderTarget.removeMessage(thinkingMessage.id);
                    else await renderTarget?.removeMessageById?.(thinkingMessage.id);
                    notifySendState();
                }
                return cleanedHistory;
            } catch (cleanupError) {
                console.error('[ChatManager] Failed to clean owned thinking message:', cleanupError);
                if (isSendContextCurrent()) {
                    sendHistoryRef.set(
                        sendHistoryRef.get().filter(message => message?.id !== thinkingMessage.id)
                    );
                    if (typeof renderTarget?.removeMessage === 'function') await renderTarget.removeMessage(thinkingMessage.id);
                    else await renderTarget?.removeMessageById?.(thinkingMessage.id);
                    notifySendState();
                }
                return null;
            }
        };

        const cancelPreparedSend = async () => {
            await removeThinkingFromSource();
            const terminal = { event: { type: 'cancelled', reason: request.signal.reason || 'surface-operation-cancelled' } };
            settleOwnedStreamOperation?.(terminal);
            return Object.freeze({ messageId: thinkingMessage.id, terminal });
        };

        try {
            // 独立 Surface 可在历史落盘或请求准备期间取消，尚未发出的请求不再交给上游。
            if (request?.signal?.aborted) return await cancelPreparedSend();
            const historySnapshotForVCP = [
                ...getExtraContextHistory(),
                ...sendHistory.filter(msg => !msg.isThinking)
            ];
            const requestTextOptions = createRequestTextOptions(agentConfig, historySnapshotForVCP, userMessage.id);
            const orchestrated = await singleChatRequestOrchestrator.buildRequest({
                settings: globalSettings,
                agentConfig,
                history: historySnapshotForVCP,
                messageId: thinkingMessage.id,
                context: sendContext,
                currentUserMessageId: userMessage.id,
                ...requestTextOptions,
                buildMessageContent: buildDefaultMessageContent,
            });
            const useStreaming = orchestrated.modelConfig.stream === true;
            if (request?.signal?.aborted) return await cancelPreparedSend();

            if (useStreaming) {
                if (messageRenderer) {
                    const startOwnedStreamProjection = message => (
                        renderTarget.startStreaming || messageRenderer.startStreamingMessage
                    ).call(renderTarget, message, thinkingMessageItem);
                    releaseStreamConsumerRoute = streamConsumerRegistry?.register?.(thinkingMessage.id, {
                        kind: request?.domRenderer ? 'independent-surface' : 'main-chat',
                        start: startOwnedStreamProjection,
                        ...(request?.domRenderer ? {
                            append: (messageId, chunk, streamContext) => request.domRenderer.appendStreaming(messageId, chunk, streamContext),
                            projectTerminal: (messageId, finishReason, streamContext, payload) => request.domRenderer.projectStreamTerminal(messageId, finishReason, streamContext, payload),
                        } : {}),
                        settle: result => {
                            ownedStreamSettled = true;
                            settleOwnedStreamOperation?.(result);
                        },
                        release: () => {
                            releaseStreamConsumerRoute?.();
                            releaseStreamConsumerRoute = null;
                        },
                    });
                    if (request?.domRenderer?.own && releaseStreamConsumerRoute?.retract) {
                        request.domRenderer.own(() => releaseStreamConsumerRoute?.retract?.());
                    }
                    request?.onOperation?.(Object.freeze({
                        messageId: thinkingMessage.id,
                        done: ownedStreamTerminal,
                        async cancel(reason) {
                            // 上游接受中止时由流自己收尾；失败时也先等待本地流
                            // 保存已接收内容，不能把正在收尾的回答当占位消息删掉。
                            let interrupted = null;
                            try { interrupted = await interruptCapability?.interrupt?.(thinkingMessage.id); }
                            catch (error) { console.warn('[ChatManager] Surface interrupt request failed; cancelling locally:', error); }
                            // 上游接受了中止却一直不发终态时，不能让侧聊一直忙着：等一会儿仍没收尾就在本地停
                            if (interrupted?.success === true && (!ownedStreamTerminal || await settlesWithin(ownedStreamTerminal, INTERRUPT_SETTLE_MS))) return true;
                            // 中止请求可能要等好几秒，期间回答已经自己收尾（路由随之释放）；
                            // 这时它是一条完整或已停止的回答，不能再当占位删掉
                            if (ownedStreamSettled) return true;
                            const res = await releaseStreamConsumerRoute?.cancel?.(reason || 'surface-operation-cancelled');
                            if (res?.kind || ownedStreamSettled) return true;
                            settleOwnedStreamOperation?.({ event: { type: 'cancelled', reason: reason || 'surface-operation-cancelled' } });
                            await removeThinkingFromSource();
                            return res !== false;
                        },
                    }));

                    // 在请求交给上游之前发布本地流所有权。过去这里一直等首个
                    // agent_thinking/start IPC 才初始化 StreamProjection；在这段空窗内切换
                    // 话题时，渐进历史渲染只能读到已落盘的 user 消息，尚未持久化的 assistant
                    // 占位既不在活动流快照中，也无法由 reconcileConversation 恢复。
                    // 提前初始化后，呼吸框、返回会话恢复和发送/中止按钮共享同一运行态真源。
                    await startOwnedStreamProjection({
                        ...thinkingMessage,
                        ...orchestrated.context,
                        context: orchestrated.context,
                        content: '',
                        isThinking: true,
                    });
                    notifySendState();
                }
            } else {
                request?.onOperation?.(Object.freeze({
                    messageId: thinkingMessage.id,
                    done: ownedStreamTerminal,
                    async cancel(reason) {
                        // 非流式请求在主进程里没有本地中止，上游卡住时中止请求本身也会卡住：
                        // 先在本地收尾、放开输入框，再尽力通知上游，不等它
                        await removeThinkingFromSource();
                        settleOwnedStreamOperation?.({ event: { type: 'cancelled', reason: reason || 'surface-operation-cancelled' } });
                        Promise.resolve()
                            .then(() => interruptCapability?.interrupt?.(thinkingMessage.id))
                            .catch(error => console.warn('[ChatManager] Non-streaming interrupt failed; cancelled locally:', error));
                        return true;
                    },
                }));
            }

            const context = orchestrated.context;
            if (request?.signal?.aborted) return await cancelPreparedSend();
            const sending = singleChatRequestOrchestrator.sendPrepared(
                orchestrated,
                globalSettings
            );
            // 非流式回答停止后就不再等：服务卡住时主进程的请求可能几分钟都不返回，输入框不能一直锁着；
            // 迟到的回答直接丢掉，不再写进已经停止的这一轮
            const settledFirst = !useStreaming && ownedStreamTerminal
                ? await Promise.race([sending.then(() => false, () => false), ownedStreamTerminal.then(() => true)])
                : false;
            if (settledFirst) {
                sending.catch(() => {});
                return Object.freeze({ messageId: thinkingMessage.id, terminal: await ownedStreamTerminal });
            }
            const vcpResponse = await sending;

            // 主动停止可使尚未收到首字的 IPC 请求以错误返回；已有取消操作负责
            // 收尾，不把这次本地 Abort 再渲染成服务端失败。
            if (vcpResponse?.streamError && request?.signal?.aborted && ownedStreamTerminal) {
                return Object.freeze({ messageId: thinkingMessage.id, terminal: await ownedStreamTerminal });
            }

            if (!useStreaming) {
                const response = vcpResponse?.response ?? vcpResponse;
                const responseContext = vcpResponse?.context ?? context;
                const activeSelectedItem = sendSelectedItemRef.get();
                const activeTopicId = sendTopicIdRef.get();

                // Determine if the response is for the currently active chat
                const isForActiveChat = responseContext && responseContext.agentId === activeSelectedItem.id && responseContext.topicId === activeTopicId;

                 if (isForActiveChat) {
                     // Remove the placeholder through the initiating Surface;
                     // an internal Surface must never mutate the main root.
                     if (typeof renderTarget?.removeMessage === 'function') await renderTarget.removeMessage(thinkingMessage.id);
                     else renderTarget?.removeMessageById?.(thinkingMessage.id);
                 }

                if (!response) {
                    throw new Error('VCP returned an empty response.');
                }

                if (response.error) {
                    await removeThinkingFromSource();
                    settleOwnedStreamOperation?.({ event: { type: 'failed', outcome: { transport: { error: response.error } } } });
                    triggerDesktopNotify({ status: 'failed', context: responseContext, error: response.error, isActiveTopic: Boolean(isForActiveChat) });
                    if (isForActiveChat && renderTarget) {
                        renderTarget.renderMessage({ role: 'system', notice: 'error', content: `VCP错误: ${response.error}`, timestamp: Date.now() });
                    }
                    console.error(`[ChatManager] VCP Error for background message:`, response.error);
                    if (request?.propagateError) throw Object.assign(new Error(response.error), { shownInChat: true });
                } else if (response.choices && response.choices.length > 0) {
                    const assistantMessageContent = response.choices[0].message.content;
                    const assistantMessage = {
                        role: 'assistant',
                        name: responseContext?.agentName || responseContext?.agentId || 'AI', // 修复：使用 context 中的 agentName 或 agentId 作为回退
                        avatarUrl: responseContext?.avatarUrl || sendContext.avatarUrl,
                        avatarColor: responseContext?.avatarColor || sendContext.avatarColor,
                        content: assistantMessageContent,
                        timestamp: Date.now(),
                        id: `msg_${Date.now()}_assistant_${Math.random().toString(36).substring(2, 9)}`
                    };

                    // Fetch the correct history from the file, update it, and save it back.
                    const historyForSave = await getHistory(responseContext.agentId, responseContext.itemType || 'agent', responseContext.topicId);
                    let persistenceError = null;
                    if (historyForSave && !historyForSave.error) {
                        // Remove any lingering 'thinking' message and add the new one
                        const finalHistory = historyForSave.filter(msg => msg.id !== thinkingMessage.id);
                        finalHistory.push(assistantMessage);
                        // Same anchor the streaming path records, so agents with streaming off are measured by provider usage too.
                        const contextUsage = providerUsageAnchor(response.usage, finalHistory, finalHistory.length - 1);
                        if (contextUsage) assistantMessage.contextUsage = contextUsage;

                        // Save the final, complete history to the correct file
                        const finalSave = await saveHistory(responseContext.agentId, responseContext.itemType || 'agent', responseContext.topicId, finalHistory);
                        // 和流式一样：没存下来就按保存失败收尾，侧栏辅助对话据此亮「保存失败」并拦住关闭，而不是当作已完成
                        if (finalSave?.success === false || finalSave?.error) persistenceError = finalSave.error || '保存聊天记录失败';

                        if (isForActiveChat) {
                            // If it's the active chat, also update the UI and in-memory state
                            sendHistoryRef.set(finalHistory);
                            notifySendState();
                            if (renderTarget) renderTarget.renderMessage(assistantMessage, false, true, null, { allowAutoMermaidRepair: true });
                        } else {
                            console.log(`[ChatManager] Saved non-streaming response for background chat: Agent ${responseContext.agentId}, Topic ${responseContext.topicId}`);
                        }
                        if (!persistenceError
                            && !request?.conversation
                            && !responseContext?.isGroupMessage
                            && (responseContext?.itemType || 'agent') === 'agent'
                            && responseContext?.agentId
                            && responseContext?.topicId
                            && !/^sidechat_/.test(String(responseContext.topicId))) {
                            try {
                                Promise.resolve(attemptTopicSummarizationIfNeeded({
                                    agentId: responseContext.agentId,
                                    topicId: responseContext.topicId,
                                    history: finalHistory,
                                })).catch(error => {
                                    console.error('[TopicSummary] Background non-stream summarization failed:', error);
                                });
                            } catch (error) {
                                console.error('[TopicSummary] Background non-stream summarization threw:', error);
                            }
                        }
                    } else {
                         console.error(`[ChatManager] Failed to get history for background save:`, historyForSave?.error);
                         persistenceError = historyForSave?.error || '读取聊天记录失败';
                    }
                    settleOwnedStreamOperation?.({ event: persistenceError
                        ? { type: 'failed', outcome: { persistence: { error: persistenceError } } }
                        : { type: 'completed' } });
                    triggerDesktopNotify({
                        status: persistenceError ? 'failed' : 'completed',
                        context: responseContext,
                        content: assistantMessageContent,
                        error: persistenceError,
                        isActiveTopic: Boolean(isForActiveChat),
                    });
                } else {
                    await removeThinkingFromSource();
                    settleOwnedStreamOperation?.({ event: { type: 'failed', outcome: { transport: { error: 'Unknown response format' } } } });
                    triggerDesktopNotify({ status: 'failed', context: responseContext, error: 'VCP 返回了未知格式的响应。', isActiveTopic: Boolean(isForActiveChat) });
                    if (isForActiveChat && renderTarget) {
                        renderTarget.renderMessage({ role: 'system', notice: 'error', content: 'VCP 返回了未知格式的响应。', timestamp: Date.now() });
                    }
                }
            } else {
                if (vcpResponse && vcpResponse.streamError) {
                    console.error("Streaming setup failed in main process:", vcpResponse.error);
                    await removeThinkingFromSource();
                    settleOwnedStreamOperation?.({ event: { type: 'failed', outcome: { transport: { error: vcpResponse.error } } } });
                    triggerDesktopNotify({ status: 'failed', context: sendContext, error: vcpResponse.error || '请求流式回复失败' });
                    if (isSendContextCurrent() && renderTarget) {
                        renderTarget.renderMessage({ role: 'system', notice: 'error', content: `请求流式回复失败: ${vcpResponse.error || '未知错误'}`, timestamp: Date.now() });
                    }
                    if (request?.propagateError) throw Object.assign(new Error(String(vcpResponse.error || '流式回复失败')), { shownInChat: true });
                } else if (vcpResponse && !vcpResponse.streamingStarted && !vcpResponse.streamError) {
                    console.warn("Expected streaming to start, but main process returned non-streaming or error:", vcpResponse);
                    await removeThinkingFromSource();
                    settleOwnedStreamOperation?.({ event: { type: 'failed', outcome: { transport: { error: 'Expected streaming to start' } } } });
                    triggerDesktopNotify({ status: 'failed', context: sendContext, error: '请求流式回复失败，收到非流式响应或错误。' });
                    if (isSendContextCurrent() && renderTarget) {
                        renderTarget.renderMessage({ role: 'system', notice: 'error', content: '请求流式回复失败，收到非流式响应或错误。', timestamp: Date.now() });
                    }
                    if (request?.propagateError) throw Object.assign(new Error('请求流式回复失败，收到非流式响应或错误'), { shownInChat: true });
                }
            }

            if (request?.awaitTerminal && ownedStreamTerminal) {
                const terminal = await ownedStreamTerminal;
                return Object.freeze({ messageId: thinkingMessage.id, terminal });
            }
        } catch (error) {
            console.error('发送消息或处理VCP响应时出错', error);
            settleOwnedStreamOperation?.({ event: { type: 'failed', outcome: { transport: { error } } } });
            if (error?.name !== 'AbortError' && !request?.signal?.aborted) {
                triggerDesktopNotify({ status: 'failed', context: sendContext, error });
            }
            await removeThinkingFromSource();
            // 上面已经在对话里报过的错误（shownInChat）只是继续往调用方抛，不再补一条“错误: …”
            if (isSendContextCurrent() && renderTarget && !error?.shownInChat) {
                renderTarget.renderMessage({ role: 'system', notice: 'error', content: `错误: ${error.message}`, timestamp: Date.now() });
            }
            if (request?.propagateError) throw error;
        }
        } finally {
            pendingSendContexts.delete(sendSignature);
            notifySendState();
            await flushDeferredHistorySync(sendContext.agentId, sendContext.itemType, sendContext.topicId);
        }
    }

    async function createNewTopicForItem(itemId, itemType) {
        if (!itemId) {
            uiHelper.showToastNotification("请先选择一个项目。", 'error');
            return;
        }

        if (itemType === 'agent' && window.flowlockManager?.isAgentLocked?.(itemId)) {
            uiHelper.showToastNotification('该 Agent 正在心流锁中，无法新建或切换话题。', 'warning');
            return;
        }

        if (pendingTopicCreation?.isCurrent()) return; // 上一个还没建好，连点只算一次
        const currentSelectedItem = currentSelectedItemRef.get();
        const previousTopicId = currentTopicIdRef.get();
        const creationToken = ++topicCreationGeneration;
        const creationItemGeneration = itemSelectionGeneration;
        let creationTopicGeneration = topicSelectionGeneration;
        const isCreationCurrent = () => {
            const activeItem = currentSelectedItemRef.get();
            return !disposed && creationToken === topicCreationGeneration
                && creationItemGeneration === itemSelectionGeneration
                && creationTopicGeneration === topicSelectionGeneration
                && activeItem?.id === itemId
                && activeItem?.type === itemType;
        };
        const itemName = currentSelectedItem.name || (itemType === 'group' ? "当前群组" : "当前助手");
        const newTopicName = `新话题 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;

        // 点下先清成空白页，这时没有当前话题，发送会等到新话题建好（见 getSendHold）。
        const creation = { isCurrent: isCreationCurrent };
        creation.opened = new Promise(resolve => { creation.finish = resolve; });
        pendingTopicCreation = creation;
        const finishCreation = opened => {
            creation.finish(opened);
            if (pendingTopicCreation === creation) pendingTopicCreation = null;
        };
        // 切换话题会换上那个话题的草稿，空白页上已经打的字接在后面，不丢。
        const keepTypedText = change => {
            const { messageInput } = elements;
            const typed = messageInput.value;
            const result = change();
            if (typed && messageInput.value !== typed) {
                messageInput.value = messageInput.value ? `${messageInput.value}\n\n${typed}` : typed;
                messageInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return result;
        };
        creationTopicGeneration = ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        currentTopicIdRef.set(null);
        currentChatHistoryRef.set([]);
        notifySelectionIntent();
        notifySendStateChanged();
        if (messageRenderer) {
            messageRenderer.setCurrentTopicId(null);
            messageRenderer.clearChat();
        }
        setNextUiEmptyStateActive(true, 'empty-topic');
        document.querySelectorAll('#topicList .topic-item.active').forEach(row => {
            row.classList.remove('active', 'active-topic-glowing');
        });

        try {
            let result;
            if (itemType === 'agent') {
                result = await electronAPI.createNewTopicForAgent(itemId, newTopicName);
            } else if (itemType === 'group') {
                result = await electronAPI.createNewTopicForGroup(itemId, newTopicName);
            }

            if (result && result.success && result.topicId) {
                // Topic creation is durable for its source item even if the
                // user navigates away, but a late completion must not seize
                // the newly selected conversation's UI or watcher.
                if (!isCreationCurrent()) return;
                const watcherLease = await beginHistoryWatcherOperation();
                if (!isCreationCurrent() || watcherLease?.stale) return;
                if (watcherLease?.success === false) throw new Error(watcherLease.error || '无法打开新话题');
                creationTopicGeneration = ++topicSelectionGeneration;
                ++activeHistoryLoadToken;
                currentTopicIdRef.set(result.topicId);
                currentChatHistoryRef.set([]);
                messageRenderer?.setCurrentTopicId(result.topicId);
                keepTypedText(notifySelectionIntent);
                finishCreation(true);
                await _saveLastOpenState();
                if (!isCreationCurrent()) return;
                notifySelectionCommitted();
                notifySendStateChanged();
                localStorage.setItem(`lastActiveTopic_${itemId}_${itemType}`, result.topicId);

                // 🔧 关键修复：为新建的话题启动文件监听器
                const agentConfigForWatcher = currentSelectedItem.config || currentSelectedItem;
                if (electronAPI.watcherStart && agentConfigForWatcher?.agentDataPath) {
                    const historyFilePath = joinAgentTopicHistoryPath(agentConfigForWatcher.agentDataPath, result.topicId);
                    const watcherResult = await startOwnedHistoryWatcher(
                        watcherLease.token || null,
                        historyFilePath,
                        itemId,
                        result.topicId
                    );
                    if (watcherResult?.stale || watcherResult?.success === false) return;
                    if (!isCreationCurrent() || currentTopicIdRef.get() !== result.topicId) return;
                    console.log(`[ChatManager] Started file watcher for new topic: ${result.topicId}`);
                }

                // Keep the list projection authoritative even when the topics
                // tab is currently hidden. Otherwise currentTopicId changes
                // while the old row remains highlighted until a later visit.
                if (topicListManager) await topicListManager.loadTopicList();

                await displayTopicTimestampBubble(itemId, itemType, result.topicId);
                // elements.messageInput.focus();
            } else {
                throw new Error(result?.error || '未知错误');
            }
        } catch (error) {
            console.error(`创建新话题时出错:`, error);
            uiHelper.showToastNotification(`创建新话题失败: ${error.message}`, 'error');
            // 还停在空白页上就回到原来的话题；已经打开新话题之后的错误只提示。
            if (isCreationCurrent() && !currentTopicIdRef.get()) {
                finishCreation(false);
                await keepTypedText(() => (previousTopicId
                    ? selectTopic(previousTopicId)
                    : loadChatHistory(itemId, itemType, null)));
                await topicListManager?.loadTopicList?.();
            }
        } finally {
            finishCreation(false);
        }
    }


    async function handleCreateBranch(selectedMessage) {
        const currentSelectedItem = currentSelectedItemRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const selectionGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        const creationGeneration = ++topicCreationGeneration;
        const isBranchCurrent = () => !disposed
            && selectionGeneration === itemSelectionGeneration
            && topicGeneration === topicSelectionGeneration
            && creationGeneration === topicCreationGeneration;

        if (currentSelectedItem?.type === 'agent' && window.flowlockManager?.isAgentLocked?.(currentSelectedItem.id)) {
            uiHelper.showToastNotification('该 Agent 正在心流锁中，无法创建并切换到分支话题。', 'warning');
            return;
        }
        const currentChatHistory = currentChatHistoryRef.get();
        const itemType = currentSelectedItem?.type;

        if ((itemType !== 'agent' && itemType !== 'group') || !currentSelectedItem.id || !currentTopicId || !selectedMessage) {
            uiHelper.showToastNotification("无法创建分支：当前非 Agent/群组聊天或缺少必要信息。", 'error');
            return;
        }

        const messageId = selectedMessage.id;
        const messageIndex = currentChatHistory.findIndex(msg => msg.id === messageId);

        if (messageIndex === -1) {
            uiHelper.showToastNotification("无法创建分支：在当前聊天记录中未找到选定消息。", 'error');
            return;
        }

        const historyForNewBranch = currentChatHistory.slice(0, messageIndex + 1);
        if (historyForNewBranch.length === 0) {
            uiHelper.showToastNotification("无法创建分支：没有可用于创建分支的消息。", 'error');
            return;
        }

        try {
            let itemConfig, originalTopic, createResult, saveResult;
            const itemId = currentSelectedItem.id;

            if (itemType === 'agent') {
                itemConfig = await electronAPI.getAgentConfig(itemId);
            } else { // group
                itemConfig = await electronAPI.getAgentGroupConfig(itemId);
            }

            if (!itemConfig || itemConfig.error) {
                uiHelper.showToastNotification(`创建分支失败：无法获取${itemType === 'agent' ? '助手' : '群组'}配置。${itemConfig?.error || ''}`, 'error');
                return;
            }

            originalTopic = itemConfig.topics.find(t => t.id === currentTopicId);
            const originalTopicName = normalizeTopicTitle(originalTopic ? originalTopic.name : "未命名话题");
            const newBranchTopicName = `${originalTopicName} (分支)`;

            if (itemType === 'agent') {
                createResult = await electronAPI.createNewTopicForAgent(itemId, newBranchTopicName, true);
            } else { // group
                createResult = await electronAPI.createNewTopicForGroup(itemId, newBranchTopicName, true);
            }

            if (!createResult || !createResult.success || !createResult.topicId) {
                uiHelper.showToastNotification(`创建分支话题失败: ${createResult ? createResult.error : '未知错误'}`, 'error');
                return;
            }

            const newTopicId = createResult.topicId;

            saveResult = await saveHistory(itemId, itemType, newTopicId, historyForNewBranch);

            if (!saveResult || !saveResult.success) {
                uiHelper.showToastNotification(`无法将历史记录保存到新的分支话题: ${saveResult ? saveResult.error : '未知错误'}`, 'error');
                // Clean up empty branch topic
                if (itemType === 'agent') {
                    await electronAPI.deleteTopic(itemId, newTopicId);
                } else { // group
                    await electronAPI.deleteGroupTopic(itemId, newTopicId);
                }
                return;
            }

            if (!isBranchCurrent()) return;
            await selectTopic(newTopicId);
            if (disposed || currentSelectedItemRef.get()?.id !== itemId
                || currentTopicIdRef.get() !== newTopicId) return;
            if (topicListManager) await topicListManager.loadTopicList();
            uiHelper.showToastNotification(`已成功创建分支话题 "${newBranchTopicName}" 并切换。`);

        } catch (error) {
            console.error("创建分支时发生错误:", error);
            uiHelper.showToastNotification(`创建分支时发生内部错误: ${error.message}`, 'error');
        }
    }

    async function handleForwardMessage(target, content, attachments) {
        const selectionGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        // 1. Find the target item's full config to select it
        let targetItemFullConfig;
        if (target.type === 'agent') {
            targetItemFullConfig = await electronAPI.getAgentConfig(target.id);
        } else {
            targetItemFullConfig = await electronAPI.getAgentGroupConfig(target.id);
        }

        if (!targetItemFullConfig || targetItemFullConfig.error) {
            uiHelper.showToastNotification(`转发失败: 无法获取目标配置。`, 'error');
            return;
        }

        if (disposed || selectionGeneration !== itemSelectionGeneration || topicGeneration !== topicSelectionGeneration) return;
        // 2. Select the item. This will automatically handle finding the last active topic or creating a new one.
        await selectItem(target.id, target.type, target.name, targetItemFullConfig.avatarUrl, targetItemFullConfig);

        const selected = currentSelectedItemRef.get();
        if (disposed || selected?.id !== target.id || selected?.type !== target.type || !currentTopicIdRef.get()) return;
        const uiAttachments = (attachments || [])
            .map(att => toComposerAttachment(att, { preserveUid: false }))
            .filter(Boolean);
        await handleSendMessage({ content, attachments: uiAttachments });
    }

    // --- Canvas Integration ---
    const CANVAS_PLACEHOLDER = '{{VCPChatCanvas}}';
    const CANVAS_PLACEHOLDER_CLUSTER_RE = /[ \t]*(?:\{\{VCPChatCanvas\}\}[ \t]*)+/g;

    function stripCanvasPlaceholder(rawValue) {
        if (typeof rawValue !== 'string' || !rawValue.includes(CANVAS_PLACEHOLDER)) return rawValue;
        return rawValue.replace(CANVAS_PLACEHOLDER_CLUSTER_RE, (match, offset, source) => {
            const end = offset + match.length;
            const atLineStart = offset === 0 || source[offset - 1] === '\n' || source[offset - 1] === '\r';
            const atLineEnd = end === source.length || source[end] === '\n' || source[end] === '\r';
            if (atLineStart || atLineEnd) return '';
            return match.length > CANVAS_PLACEHOLDER.length ? ' ' : '';
        });
    }

    function notifyMessageInputChanged(messageInput) {
        if (!messageInput) return;
        uiHelper.autoResizeTextarea(messageInput);
        const EventCtor = messageInput.ownerDocument?.defaultView?.Event
            || (typeof Event === 'function' ? Event : null);
        if (typeof EventCtor === 'function' && typeof messageInput.dispatchEvent === 'function') {
            messageInput.dispatchEvent(new EventCtor('input', { bubbles: true }));
        }
    }

    function resetComposerInputValue(targetInput = elements?.messageInput) {
        if (!targetInput) return;
        targetInput.value = shouldAutoFillCanvasPlaceholder ? CANVAS_PLACEHOLDER : '';
        notifyMessageInputChanged(targetInput);
    }

    function handleCanvasContentUpdate(data) {
        if (disposed) return;
        if (data?.autoFillPlaceholder === false) {
            if (shouldAutoFillCanvasPlaceholder) handleCanvasWindowClosed();
            return;
        }
        shouldAutoFillCanvasPlaceholder = true;
        const { messageInput } = elements;
        if (!messageInput) return;
        if (!messageInput.value.includes(CANVAS_PLACEHOLDER)) {
            // Add a space only when following non-whitespace text on the same line
            const prefix = messageInput.value.length > 0 && !/\s$/.test(messageInput.value) ? ' ' : '';
            messageInput.value += prefix + CANVAS_PLACEHOLDER;
            notifyMessageInputChanged(messageInput);
        }
    }

    function handleCanvasWindowClosed() {
        if (disposed) return;
        shouldAutoFillCanvasPlaceholder = false;
        const { messageInput } = elements;
        if (!messageInput) return;
        // Remove the placeholder while preserving user line breaks and intentional indentation
        if (messageInput.value.includes(CANVAS_PLACEHOLDER)) {
            messageInput.value = stripCanvasPlaceholder(messageInput.value);
            notifyMessageInputChanged(messageInput);
        }
    }


    async function syncHistoryFromFile(itemId, itemType, topicId, syncOptions = {}) {
        const syncGeneration = ++historySyncGeneration;
        const itemGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        const isSyncCurrent = () => {
            const selectedItem = currentSelectedItemRef.get();
            return !disposed
                && Boolean(messageRenderer)
                && syncGeneration === historySyncGeneration
                && itemGeneration === itemSelectionGeneration
                && topicGeneration === topicSelectionGeneration
                && selectedItem?.id === itemId
                && selectedItem?.type === itemType
                && currentTopicIdRef.get() === topicId;
        };
        if (!isSyncCurrent()) return;
        if (pendingSendContexts.has(`${itemId}:${topicId}`) || projectingHistoryLoads.has(activeHistoryLoadToken)) {
            deferHistorySync(itemId, itemType, topicId, syncOptions);
            return;
        }

        // 🔧 检查是否有正在进行的编辑操作
        const isEditing = document.querySelector('.message-item-editing');
        if (isEditing) {
            console.log('[Sync] Aborting sync because a message is currently being edited.');
            return;
        }

        // Capture active stream ownership before the async read. A stream may
        // reach terminal while the read is in flight; that terminal must not
        // be mistaken for a file-side deletion when the active id disappears.
        const collectActiveIds = () => [
            ...(streamProjection?.snapshotConversation?.({ itemType, itemId, topicId }) || []).map(snapshot => snapshot.messageId),
            streamProjection?.getActiveStreamingMessageId?.(),
        ].filter(Boolean);
        const activeStreamingIdsAtRead = collectActiveIds();

        // 1. Fetch the latest history from the file
        let newHistory;
        if (itemType === 'agent') {
            newHistory = await getHistory(itemId, itemType, topicId);
        } else if (itemType === 'group') {
            newHistory = await getHistory(itemId, itemType, topicId);
        }

        // A file notification may resolve after navigation, a newer sync, or
        // teardown. Only the still-selected conversation may update its view.
        if (!isSyncCurrent()) return;
        if (pendingSendContexts.has(`${itemId}:${topicId}`) || projectingHistoryLoads.has(activeHistoryLoadToken)) {
            deferHistorySync(itemId, itemType, topicId, syncOptions);
            return;
        }

        if (!newHistory || newHistory.error) {
            console.error("Sync failed: Could not fetch new history.", newHistory?.error);
            return;
        }

        const oldHistory = currentChatHistoryRef.get();
        const historyInMem = [...oldHistory];
        const oldHistoryIds = new Set(oldHistory.map(msg => msg.id));
        const newHistoryMap = new Map(newHistory.map(msg => [msg.id, msg]));
        for (const id of [...optimisticSends.keys()]) if (newHistoryMap.has(id)) optimisticSends.delete(id);
        const protectedStreamingIds = new Set([...activeStreamingIdsAtRead, ...collectActiveIds()]);

        // --- Perform UI and Memory updates ---

        // Only the tail of a long history is mounted. Index mounted bubbles once
        // instead of querying the whole message list for every history entry.
        let mountedBubbles = null;
        const isAttachmentSorting = (id) => {
            if (!mountedBubbles) {
                mountedBubbles = new Map();
                const nodes = elements?.chatMessagesDiv?.querySelectorAll?.('.message-item[data-message-id]');
                for (const node of nodes || []) {
                    const key = node.dataset.messageId;
                    if (!mountedBubbles.has(key)) mountedBubbles.set(key, node);
                }
            }
            return mountedBubbles.get(String(id))?.dataset.vcpAttachmentSorting === 'true';
        };

        // 2. Handle DELETED and MODIFIED messages
        for (let index = 0; index < oldHistory.length; index++) {
            const oldMsg = oldHistory[index];
            if (protectedStreamingIds.has(oldMsg.id)
                || optimisticSends.has(oldMsg.id)
                || oldMsg.isThinking === true) {
                continue; // Active local placeholders are not file-side deletions.
            }

            const newMsgData = newHistoryMap.get(oldMsg.id);
            const isPendingGroupUserMessage = itemType === 'group'
                && oldMsg?.role === 'user'
                && groupRenderer?.isPendingUserMessage?.(oldMsg.id) === true;

            if (!newMsgData && isPendingGroupUserMessage) {
                // JEV 在用户消息首次写盘后会立即产生多轮编排写入。文件监听可能
                // 先读到写盘前的旧快照；这个快照无权删除仍由发送事务持有的用户气泡。
                continue;
            }

            if (!newMsgData) {
                // Message was DELETED from the file
                messageRenderer.removeMessageById(oldMsg.id, false); // Update UI
                mountedBubbles = null;
                historyInMem[index] = null;
            } else {
                if (isPendingGroupUserMessage) {
                    groupRenderer?.acknowledgePendingUserMessage?.(oldMsg.id);
                }
                // Message exists, check for MODIFICATION
                const attachmentSortingBusy = (inFlightAttachmentMutationsByMessage.get(oldMsg.id) || 0) > 0
                    || isAttachmentSorting(oldMsg.id);
                if (attachmentSortingBusy) {
                    historyInMem[index] = { ...newMsgData, attachments: oldMsg.attachments };
                    continue;
                }
                const contentChanged = !equalHistoryJson(oldMsg.content, newMsgData.content);
                const attachmentsChanged = !equalHistoryJson(oldMsg.attachments || [], newMsgData.attachments || []);
                if (attachmentsChanged && typeof messageRenderer.updateMessageUI === 'function') {
                    await messageRenderer.updateMessageUI(oldMsg.id, newMsgData);
                    if (!isSyncCurrent()) return;
                    // The bubble may have been replaced, or a drag may have started, while awaiting.
                    mountedBubbles = null;
                } else if (contentChanged && typeof messageRenderer.updateMessageContent === 'function') {
                    messageRenderer.updateMessageContent(oldMsg.id, newMsgData.content); // Update UI
                    mountedBubbles = null;
                }
                // Durable metadata can change without changing rendered text.
                historyInMem[index] = newMsgData;
            }
        }

        // 3. Handle ADDED messages
        for (const newMsg of newHistory) {
            if (!oldHistoryIds.has(newMsg.id)) {
                // Message was ADDED
                const allowAutoMermaidRepair = Boolean(
                    (syncOptions?.autoRepairMessageId === newMsg.id || syncOptions?.autoRepairMessageIds?.has?.(newMsg.id))
                    && newMsg.role === 'assistant'
                );
                await messageRenderer.renderMessage(
                    newMsg,
                    true,
                    true,
                    null,
                    allowAutoMermaidRepair ? { allowAutoMermaidRepair: true } : undefined
                ); // Update UI without replay animation.
                if (!isSyncCurrent()) return;
                historyInMem.push(newMsg); // Update Memory
            }
        }

        // 4. Preserve durable floor order: a newly created checkpoint may belong
        // in the middle of history. Timestamp sorting would silently break relay.
        const durableOrder = new Map(newHistory.map((message, index) => [message.id, index]));
        const orderedHistory = historyInMem.filter(message => message !== null);
        orderedHistory.sort((a, b) => {
            if (protectedStreamingIds.has(a.id) !== protectedStreamingIds.has(b.id)) {
                return protectedStreamingIds.has(a.id) ? 1 : -1;
            }
            return (durableOrder.get(a.id) ?? Infinity) - (durableOrder.get(b.id) ?? Infinity);
        });

        // 5. Keep memory and mounted bubbles in the same authoritative order.
        currentChatHistoryRef.set(orderedHistory);
        orderRenderedHistory(elements.chatMessagesDiv, orderedHistory);
    }



    async function dispose() {
        if (disposed) return;
        disposed = true;
        initialized = false;
        contextCompactionService?.dispose();
        for (const intent of streamCompactionRequests.values()) {
            intent.cancelled = true;
            intent.resolveSettled?.();
            releaseFlowlockLease(intent);
        }
        streamCompactionRequests.clear();
        for (const checking of streamBoundaryChecks.values()) checking.cancelled = true;
        streamBoundaryChecks.clear();
        itemSelectionGeneration += 1;
        topicSelectionGeneration += 1;
        topicCreationGeneration += 1;
        activeHistoryLoadToken += 1;
        historySyncGeneration += 1;
        pendingItemSelectionToken = null;
        emptyStateObserver?.disconnect();
        emptyStateObserver = null;
        canvasContentDisposer?.();
        canvasClosedDisposer?.();
        canvasContentDisposer = null;
        canvasClosedDisposer = null;
        shouldAutoFillCanvasPlaceholder = false;
        selectionListeners.clear();
        selectionIntentListeners.clear();
        await Promise.allSettled([
            lastOpenSaveQueue,
            ...outgoingPersistenceQueues.values(),
        ]);
        outgoingPersistenceQueues.clear();
        pendingSendContexts.clear();
        optimisticSends.clear();
        deferredHistorySyncs.clear();
        projectingHistoryLoads.clear();
        inFlightAttachmentMutationsByMessage.clear();
    }

    // --- Public API ---
    return {
        init,
        dispose,
        isReady: () => initialized,
        selectItem,
        restoreLastOpenState,
        selectTopic,
        handleTopicDeletion,
        loadChatHistory,
        handleSendMessage,
        compactContext,
        getContextCompactionBlockReason,
        isContextCompacting,
        hasActiveWork,
        cancelContextCompaction,
        prepareFlowlockContext,
        createRequestTextOptions,
        checkStreamContextBudget,
        prepareStreamCompressionReady,
        hasStreamAdmissionRelay,
        cancelStreamAdmissionRelay,
        getSentDraft,
        restoreSentDrafts,
        confirmOptimisticSend,
        reconcileOptimisticSends,
        isCanvasAutoFillActive: () => shouldAutoFillCanvasPlaceholder,
        finishStreamAdmissionRelay,
        finishStreamContextCompaction,
        abandonStreamContextCompaction,
        sendMessage: handleSendMessage,
        createNewTopicForItem,
        displayNoItemSelected,
        syncNextUiEmptyStateWithMessages,
        attemptTopicSummarizationIfNeeded,
        handleCreateBranch,
        handleForwardMessage,
        removeAttachmentFromMessage,
        toggleAttachmentVisibilityInMessage,
        replaceAttachmentInMessage,
        reorderAttachmentsInMessage,
        cascadeRebindHashInCurrentHistory,
        addAttachmentsToMessage,
        insertAttachmentsToMessage,
        transferAttachmentBetweenMessages,
        isMessageAttachmentLocked,
        processFilesData,
        syncHistoryFromFile, // Expose the new function
        onSelectionChange(callback) {
            if (typeof callback === 'function') {
                selectionListeners.add(callback);
                return () => selectionListeners.delete(callback);
            }
            return () => {};
        },
        /** 选中话题时立刻回调（不等历史渲染完）；回调参数同 onSelectionChange */
        onSelectionIntent(callback) {
            if (typeof callback === 'function') {
                selectionIntentListeners.add(callback);
                return () => selectionIntentListeners.delete(callback);
            }
            return () => {};
        },
    };
})();
