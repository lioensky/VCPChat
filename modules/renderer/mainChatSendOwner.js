const INTERRUPT_BUTTON_HTML = '<svg class="chat-stop-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor"></rect></svg>';
const QUEUE_SEND_FALLBACK_HTML = '<svg class="vcp-ui-icon lucide lucide-clock-arrow-up" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-lucide="clock-arrow-up" data-vcp-icon="clock-arrow-up" focusable="false"><path d="M12 6v6l1.56.78"></path><path d="M13.227 21.925a10 10 0 1 1 8.767-9.588"></path><path d="m14 18 4-4 4 4"></path><path d="M18 22v-8"></path></svg>';

const PARKED_LIGHT_DELAY_MS = 1500;

function renderQueueSendIconHtml() {
    if (typeof window !== 'undefined' && typeof window.VCPIcons?.markup === 'function' && window.lucide?.icons?.ClockArrowUp) {
        return window.VCPIcons.markup('clock-arrow-up', { size: 20 });
    }
    return QUEUE_SEND_FALLBACK_HTML;
}

/** Owns main-chat send/interrupt policy and its button projection. */
export function createMainChatSendOwner({
    button,
    inputElement = null,
    isInputFocused = null,
    messagesRoot,
    historyRef,
    selectedItemRef,
    topicIdRef,
    streamProjection,
    chatAPI,
    getChatManager,
    notify,
    hasDraft = () => false,
    getGroupRound = () => null, // 群话题进行中的一轮（聊天核心的 queues.round），没有时为 null
    getRetractWindowMs = () => 3000, // 发出后这段时间内按停止，连同提问撤回到输入框
    now = () => Date.now(),
    continueReply = null, // 主动停止后输入框为空时点发送，接着被停下的回复继续；返回 false 表示未续写
}) {
    const defaultButtonHtml = button?.innerHTML || '';
    const composerCard = button?.closest?.('.chat-input-card');
    const cleanupListeners = [];

    let disposed = false;
    let parkedLight = null;
    let inputEngaged = Boolean(
        inputElement && inputElement.ownerDocument?.activeElement === inputElement
    );
    let preservingButtonClick = false;
    const stoppingMessageIds = new Set();
    const inFlightInterruptIds = new Set();
    let stoppingQueueScopeKey = null;
    // 用户主动停下的那条回复。它仍是话题里最后一条时，空输入框点发送就接着它继续。
    let stoppedReply = null;
    const topicKeyOf = (ownerId, topicId) => `${ownerId || ''}/${topicId || ''}`;
    const resumableReply = () => {
        if (!stoppedReply || typeof continueReply !== 'function') return null;
        if (topicKeyOf(selectedItemRef.get()?.id, topicIdRef.get()) !== stoppedReply.key) return null;
        const history = historyRef?.get?.() || [];
        const last = history[history.length - 1];
        // 撤回时这条回复已不在话题里；之后又发过消息或续写过，最后一条也不是它
        return last?.id === stoppedReply.id && last.role === 'assistant' ? stoppedReply : null;
    };

    const isFocusTargetButton = target => Boolean(
        target && button && (target === button || button.contains?.(target))
    );
    const isFocusTargetInput = target => Boolean(
        target && inputElement && (target === inputElement || inputElement.contains?.(target))
    );
    const isEditingDraft = () => {
        if (typeof isInputFocused === 'function') return Boolean(isInputFocused());
        if (!inputElement) return true;
        const doc = inputElement.ownerDocument;
        if (doc && 'activeElement' in doc && doc.activeElement) {
            if (isFocusTargetInput(doc.activeElement)) return true;
            if (preservingButtonClick || (inputEngaged && isFocusTargetButton(doc.activeElement))) {
                return true;
            }
            return false;
        }
        return inputEngaged;
    };

    const isContextCurrent = context => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (!context || !selected?.id || !topicId) return false;
        return (context.groupId || context.hostAgentId || context.agentId) === selected.id && context.topicId === topicId;
    };

    const getCurrentProjection = () => {
        const messageId = streamProjection?.getActiveStreamingMessageId?.();
        const context = messageId ? streamProjection?.getActiveStreamingContext?.() : null;
        return { messageId, context };
    };

    const getInterruptibleMessage = ({ messageId, context } = getCurrentProjection()) => {
        const preview = getChatManager()?.preview;
        if (preview?.stopping(messageId)) return null;
        const pending = preview?.interruptible();
        if (pending) return pending;
        const history = historyRef.get();
        if (!messageId || !isContextCurrent(context)) {
            const item = messagesRoot?.querySelector('.message-item.assistant.streaming, .message-item.assistant.thinking, .message-item.streaming');
            if (!item?.isConnected || preview?.stopping(item.dataset?.messageId)) return null;
            const isStreaming = item.classList.contains('streaming');
            const message = history.find(entry => entry?.role === 'assistant'
                && (item.dataset?.messageId ? entry.id === item.dataset.messageId : entry.isThinking === true));
            return message && (isStreaming || message.isThinking === true)
                ? { ...message, isStreaming } : null;
        }
        const existing = history.find(message => message?.id === messageId && message.role === 'assistant');
        if (existing) return { ...existing, context: existing.context ?? context, isStreaming: true };
        const selected = selectedItemRef.get();
        return {
            id: messageId,
            role: 'assistant',
            name: context.agentName || selected?.name || selected?.id,
            agentId: context.isGuestMessage ? context.speakerAgentId : context.agentId,
            ...(context.isGuestMessage ? { hostAgentId: context.hostAgentId, isGuestMessage: true } : null),
            groupId: context.groupId,
            isGroupMessage: context.isGroupMessage === true,
            avatarUrl: context.avatarUrl || selected?.avatarUrl,
            avatarColor: context.avatarColor || selected?.config?.avatarCalculatedColor,
            context,
            isStreaming: true,
        };
    };

    const getActiveGroupQueueScope = () => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (selected?.type !== 'group' || !selected.id || !topicId) return null;
        return getGroupRound(selected.id, topicId)
            ? { groupId: selected.id, topicId }
            : null;
    };

    const getParkedLightKey = ({ messageId, context }) => {
        if (!messageId || !isContextCurrent(context) || !streamProjection?.isStreamFrameParked?.(messageId)) return null;
        return JSON.stringify([context.groupId || context.hostAgentId || context.agentId, context.topicId, messageId, context.streamOperationId]);
    };

    const clearParkedLight = () => {
        if (parkedLight === null) return;
        clearTimeout(parkedLight.timer);
        parkedLight = null;
        composerCard.classList.remove('has-parked-stream');
    };

    const updateFrameActivity = (projection = getCurrentProjection()) => {
        if (disposed || !composerCard) return;
        const key = getParkedLightKey(projection);
        if (key === parkedLight?.key) return;
        clearParkedLight();
        if (key === null) return;

        // Frame parking is immediate, but short token gaps must not restart the animation.
        const candidate = { key, timer: setTimeout(() => {
            if (disposed || parkedLight !== candidate) return;
            if (getParkedLightKey(getCurrentProjection()) !== key) {
                clearParkedLight();
                return;
            }
            composerCard.classList.toggle('has-parked-stream', true);
        }, PARKED_LIGHT_DELAY_MS) };
        parkedLight = candidate;
    };

    const update = () => {
        if (disposed || !button) return false;
        const projection = getCurrentProjection();
        updateFrameActivity(projection);
        const active = getInterruptibleMessage(projection);
        const activeQueue = active ? null : getActiveGroupQueueScope();
        if (stoppingMessageIds.size > 0) {
            for (const id of [...stoppingMessageIds]) {
                const stillActive = active?.id === id
                    || (typeof streamProjection?.isMessageActive === 'function' && streamProjection.isMessageActive(id) === true);
                if (!stillActive) {
                    stoppingMessageIds.delete(id);
                    inFlightInterruptIds.delete(id);
                }
            }
        }
        composerCard?.classList.toggle(
            'has-streaming-reply',
            Boolean((projection.messageId && isContextCurrent(projection.context)) || activeQueue)
        );
        const compacting = getChatManager()?.isContextCompacting?.() === true;
        button.classList.toggle('context-compacting', compacting);
        if (compacting) {
            button.disabled = false;
            button.classList.toggle('interrupt-mode', true);
            button.classList.toggle('stopping-mode', false);
            button.classList.toggle('queue-send-mode', false);
            button.dataset.mode = 'compacting';
            button.dataset.queueSend = 'false';
            button.dataset.stopping = 'false';
            button.setAttribute('aria-busy', 'true');
            button.setAttribute('aria-label', '中止上下文压缩');
            button.title = '上下文压缩中，点击中止压缩';
            button.innerHTML = '<span class="vcp-compaction-spinner" aria-hidden="true"></span>';
            return true;
        }
        if (button.dataset.mode === 'compacting') button.disabled = false;
        const hasActiveRun = Boolean(active || activeQueue);
        const queueSend = Boolean(hasActiveRun && hasDraft() && isEditingDraft());
        const mode = hasActiveRun && !queueSend ? 'interrupt' : 'send';
        const queueKey = activeQueue ? `${activeQueue.groupId}:${activeQueue.topicId}` : null;
        const isStopping = Boolean(
            mode === 'interrupt'
            && ((active && stoppingMessageIds.has(active.id)) || (queueKey && stoppingQueueScopeKey === queueKey))
        );
        button.dataset.mode = mode;
        button.dataset.queueSend = String(queueSend);
        button.dataset.stopping = String(isStopping);
        button.classList.toggle('interrupt-mode', mode === 'interrupt');
        button.classList.toggle('stopping-mode', isStopping);
        button.classList.toggle('queue-send-mode', queueSend);
        // The send control is the main-chat composer status surface. Keep its
        // busy state synchronized with the same interruptible-stream decision
        // used for the command projection so assistive technology observes
        // the operation without relying on CSS classes or button labels.
        button.setAttribute('aria-busy', String(mode === 'interrupt'));
        button.innerHTML = mode === 'interrupt'
            ? INTERRUPT_BUTTON_HTML
            : (queueSend ? renderQueueSendIconHtml() : defaultButtonHtml);
        button.title = mode === 'interrupt'
            ? (isStopping ? '正在中止回复…' : '中止回复')
            : (queueSend ? '回复进行中，点击加入发送队列（点击框外可切回停止）' : '发送消息/右键回复设置');
        button.setAttribute('aria-label', mode === 'interrupt'
            ? (isStopping ? '正在中止回复' : '中止回复')
            : (queueSend ? '回复进行中，加入发送队列' : '发送消息'));
        return true;
    };

    // 停止交给聊天核心：它保留已收到的内容，并把还没入场的消息退回输入框。
    const stopSingleNow = async (activeMessage, selected) => {
        const id = activeMessage.id;
        const topic = {
            ownerType: 'agent', ownerId: activeMessage.context?.hostAgentId || activeMessage.hostAgentId || activeMessage.context?.agentId || activeMessage.agentId || selected?.id,
            topicId: activeMessage.context?.topicId || activeMessage.topicId || topicIdRef.get(),
        };
        try {
            // 发出后很快就按停止算发错了：是否在时限内由核心按它收下提问的时刻判断。
            // 带上用户看着点停止的那条回复：停止到达核心时它若已经结束、话题里已是下一条回复，核心不动那一条。
            const body = { topic, reply: id, retractWithinMs: getRetractWindowMs() };
            const preview = getChatManager()?.preview;
            const result = await (preview ? preview.stop(body) : chatAPI.chatCoreCommand('stop', body));
            if (!result?.success && !disposed) notify?.(`中止未确认：${result?.error || '未知错误'}`, 'error');
            if (result?.success && selected?.type !== 'group') stoppedReply = { id, key: topicKeyOf(topic.ownerId, topic.topicId) };
            return Boolean(result?.success);
        } catch (error) {
            if (!disposed) notify?.(`中止未确认：${error.message}`, 'error');
            return false;
        } finally {
            stoppingMessageIds.delete(id);
            inFlightInterruptIds.delete(id);
            update();
        }
    };

    // 群聊的停止：中止当前这位的回复、清空这一轮余下的发言，排队里的用户消息退回输入框。群聊不撤回提问。
    // 带上用户看着的这一轮：停止到达核心时它若已经结束、话题里已是后来的一轮，核心不动那一轮。
    const stopGroupNow = async (groupId, topicId) => {
        try {
            const round = getGroupRound(groupId, topicId)?.id;
            const result = await chatAPI.chatCoreCommand('stop', {
                topic: { ownerType: 'group', ownerId: groupId, topicId }, ...(round ? { round } : {}),
            });
            if (!result?.success && !disposed) notify?.(`中止未确认：${result?.error || '未知错误'}`, 'error');
            return Boolean(result?.success);
        } catch (error) {
            if (!disposed) notify?.(`中止未确认：${error.message}`, 'error');
            return false;
        }
    };

    const interrupt = async () => {
        if (disposed) return false;
        const activeMessage = getInterruptibleMessage();
        if (!activeMessage) {
            // 两位成员之间、或 JEV 裁决中：没有回复在流，这一轮仍可停
            const activeQueue = getActiveGroupQueueScope();
            if (!activeQueue) return false;
            const queueKey = `${activeQueue.groupId}:${activeQueue.topicId}`;
            if (stoppingQueueScopeKey === queueKey) return true;
            stoppingQueueScopeKey = queueKey;
            update();
            try { return await stopGroupNow(activeQueue.groupId, activeQueue.topicId); }
            finally {
                if (stoppingQueueScopeKey === queueKey) stoppingQueueScopeKey = null;
                update();
            }
        }
        if (inFlightInterruptIds.has(activeMessage.id)) return true;
        stoppingMessageIds.add(activeMessage.id);
        inFlightInterruptIds.add(activeMessage.id);
        update();

        const selected = selectedItemRef.get();
        const isGroup = activeMessage.isGroupMessage === true || selected?.type === 'group';
        if (!isGroup) return stopSingleNow(activeMessage, selected);
        try {
            return await stopGroupNow(
                activeMessage.groupId || activeMessage.context?.groupId || selected?.id,
                activeMessage.context?.topicId || activeMessage.topicId || topicIdRef.get()
            );
        } finally {
            stoppingMessageIds.delete(activeMessage.id);
            inFlightInterruptIds.delete(activeMessage.id);
            update();
        }
    };

    if (inputElement && typeof inputElement.addEventListener === 'function') {
        const bind = (target, type, handler) => {
            if (!target || typeof target.addEventListener !== 'function') return;
            target.addEventListener(type, handler);
            cleanupListeners.push(() => target.removeEventListener?.(type, handler));
        };
        const clearPreservingLatch = () => {
            preservingButtonClick = false;
        };
        bind(inputElement, 'focusin', () => {
            inputEngaged = true;
            preservingButtonClick = false;
            update();
        });
        bind(inputElement, 'focusout', event => {
            if (preservingButtonClick || isFocusTargetButton(event?.relatedTarget)) {
                preservingButtonClick = true;
                return;
            }
            inputEngaged = false;
            update();
        });
        if (button && typeof button.addEventListener === 'function') {
            bind(button, 'pointerdown', event => {
                if ((event?.button === undefined || event.button === 0) && isEditingDraft() && hasDraft()) {
                    preservingButtonClick = true;
                }
            });
            bind(button, 'blur', event => {
                clearPreservingLatch();
                if (!isFocusTargetInput(event?.relatedTarget)) {
                    inputEngaged = false;
                    update();
                }
            });
            const doc = inputElement.ownerDocument;
            if (doc && typeof doc.addEventListener === 'function') {
                const releaseLatch = event => {
                    const wasPreservingClick = preservingButtonClick;
                    const releasedOutsideButton = wasPreservingClick && (
                        event?.type === 'pointercancel'
                        || (event?.target && !isFocusTargetButton(event.target))
                    );
                    queueMicrotask(() => {
                        if (disposed) return;
                        preservingButtonClick = false;
                        const activeEl = 'activeElement' in doc ? doc.activeElement : null;
                        if ((releasedOutsideButton && !isFocusTargetInput(activeEl))
                            || (activeEl && !isFocusTargetInput(activeEl) && !isFocusTargetButton(activeEl))) {
                            inputEngaged = false;
                            update();
                        }
                    });
                };
                bind(doc, 'pointerup', releaseLatch);
                bind(doc, 'pointercancel', releaseLatch);
            }
        }
    }

    return Object.freeze({
        getInterruptibleMessage,
        updateFrameActivity,
        update,
        interrupt,
        async handleAction() {
            if (disposed) return false;
            const manager = getChatManager();
            if (manager?.isContextCompacting?.()) {
                const cancelled = await manager.cancelContextCompaction?.();
                if (disposed) return false;
                update();
                if (cancelled) notify?.('已中止上下文压缩，原历史和草稿已保留；心流保持挂起。', 'info');
                else notify?.('压缩结果正在保存，无法撤销已开始的写入。', 'info');
                return cancelled === true;
            }
            const shouldInterrupt = Boolean(
                (getInterruptibleMessage() || getActiveGroupQueueScope())
                && !(hasDraft() && isEditingDraft())
            );
            preservingButtonClick = false;
            if (shouldInterrupt) return interrupt();
            const resumable = !hasDraft() ? resumableReply() : null;
            stoppedReply = null;
            if (resumable && await continueReply() !== false) {
                if (!disposed) update();
                return true;
            }
            await getChatManager()?.handleSendMessage?.();
            if (!disposed && !hasDraft()) {
                inputEngaged = isFocusTargetInput(inputElement?.ownerDocument?.activeElement);
                update();
            }
            return true;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            preservingButtonClick = false;
            inputEngaged = false;
            stoppingMessageIds.clear();
            inFlightInterruptIds.clear();
            stoppingQueueScopeKey = null;
            button?.classList?.toggle?.('stopping-mode', false);
            if (button?.dataset) button.dataset.stopping = 'false';
            while (cleanupListeners.length) cleanupListeners.pop()();
            composerCard?.classList.remove('has-streaming-reply');
            clearParkedLight();
        },
    });
}
