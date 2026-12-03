const INTERRUPT_BUTTON_HTML = '<svg class="chat-stop-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor"></rect></svg>';
const QUEUE_SEND_BUTTON_HTML = '<svg class="chat-queue-send-glyph" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 19V5"></path><path d="m4 10 5-5 5 5"></path><path d="M16 14h5"></path><path d="M16 18h5"></path></svg>';

/** Owns main-chat send/interrupt policy and its button projection. */
export function createMainChatSendOwner({
    button,
    interruptButton = null,
    messagesRoot,
    historyRef,
    selectedItemRef,
    topicIdRef,
    streamProjection,
    chatAPI,
    interruptHandler,
    getAdapter,
    getChatManager,
    messageRenderer,
    notify,
    hasDraft = () => false,
    isGroupQueueActive = () => false,
    clearGroupQueueActive = null,
}) {
    const defaultButtonHtml = button?.innerHTML || '';
    const composerCard = button?.closest?.('.chat-input-card');
    let disposed = false;

    const isContextCurrent = context => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (!context || !selected?.id || !topicId) return false;
        return (context.groupId || context.agentId) === selected.id && context.topicId === topicId;
    };

    const getCurrentProjection = () => {
        const messageId = streamProjection?.getActiveStreamingMessageId?.();
        const context = messageId ? streamProjection?.getActiveStreamingContext?.() : null;
        return { messageId, context };
    };

    const getInterruptibleMessage = ({ messageId, context } = getCurrentProjection()) => {
        const history = historyRef.get();
        if (!messageId || !isContextCurrent(context)) {
            const item = messagesRoot?.querySelector('.message-item.assistant.streaming, .message-item.assistant.thinking, .message-item.streaming');
            if (!item?.isConnected) return null;
            const isStreaming = item.classList.contains('streaming');
            const message = history.find(entry => entry?.role === 'assistant'
                && (item.dataset?.messageId ? entry.id === item.dataset.messageId : entry.isThinking === true));
            return message && (isStreaming || message.isThinking === true)
                ? { ...message, isStreaming } : null;
        }
        const existing = history.find(message => message?.id === messageId && message.role === 'assistant');
        if (existing) return { ...existing, isStreaming: true };
        const selected = selectedItemRef.get();
        return {
            id: messageId,
            role: 'assistant',
            name: context.agentName || selected?.name || selected?.id,
            agentId: context.agentId,
            groupId: context.groupId,
            isGroupMessage: context.isGroupMessage === true,
            avatarUrl: context.avatarUrl || selected?.avatarUrl,
            avatarColor: context.avatarColor || selected?.config?.avatarCalculatedColor,
            isStreaming: true,
        };
    };

    const getActiveGroupQueueScope = () => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (selected?.type !== 'group' || !selected.id || !topicId) return null;
        return isGroupQueueActive(selected.id, topicId) === true
            ? { groupId: selected.id, topicId }
            : null;
    };

    const update = () => {
        if (disposed || !button) return false;
        const projection = getCurrentProjection();
        composerCard?.classList.toggle('has-streaming-reply', Boolean(projection.messageId && isContextCurrent(projection.context)));
        const compacting = getChatManager()?.isContextCompacting?.() === true;
        button.classList.toggle('context-compacting', compacting);
        if (compacting) {
            button.disabled = false;
            button.classList.toggle('interrupt-mode', true);
            button.classList.toggle('queue-send-mode', false);
            button.dataset.mode = 'compacting';
            button.dataset.queueSend = 'false';
            button.setAttribute('aria-busy', 'true');
            button.setAttribute('aria-label', '中止上下文压缩');
            button.title = '上下文压缩中，点击中止压缩';
            button.innerHTML = '<span class="vcp-compaction-spinner" aria-hidden="true"></span>';
            if (interruptButton) {
                interruptButton.hidden = true;
                interruptButton.disabled = true;
            }
            return true;
        }
        if (button.dataset.mode === 'compacting') button.disabled = false;
        const active = getInterruptibleMessage(projection);
        const activeQueue = active ? null : getActiveGroupQueueScope();
        const hasActiveRun = Boolean(active || activeQueue);
        const draftPresent = Boolean(hasDraft());
        const mode = hasActiveRun && !draftPresent ? 'interrupt' : 'send';
        const queueSend = mode === 'send' && hasActiveRun && draftPresent;
        button.dataset.mode = mode;
        button.dataset.queueSend = String(queueSend);
        button.classList.toggle('interrupt-mode', mode === 'interrupt');
        button.classList.toggle('queue-send-mode', queueSend);
        // The send control is the main-chat composer status surface. Keep its
        // busy state synchronized with the same interruptible-stream decision
        // used for the command projection so assistive technology observes
        // the operation without relying on CSS classes or button labels.
        button.setAttribute('aria-busy', String(mode === 'interrupt'));
        button.innerHTML = mode === 'interrupt'
            ? INTERRUPT_BUTTON_HTML
            : (queueSend ? QUEUE_SEND_BUTTON_HTML : defaultButtonHtml);
        button.title = mode === 'interrupt'
            ? '中止回复'
            : (queueSend ? '回复进行中，点击加入发送队列（右键回复设置）' : '发送消息/右键回复设置');
        button.setAttribute('aria-label', mode === 'interrupt'
            ? '中止回复'
            : (queueSend ? '回复进行中，加入发送队列' : '发送消息'));
        if (interruptButton) {
            interruptButton.hidden = !queueSend;
            interruptButton.disabled = !queueSend;
            const stopLabel = activeQueue && !active ? '停止后续群聊队列' : '中止当前回复';
            interruptButton.title = `${stopLabel}（保留草稿）`;
            interruptButton.setAttribute('aria-label', stopLabel);
        }
        return true;
    };

    const interrupt = async () => {
        if (disposed) return false;
        const activeMessage = getInterruptibleMessage();
        if (!activeMessage) {
            const activeQueue = getActiveGroupQueueScope();
            if (!activeQueue) return false;
            const queueResult = typeof chatAPI?.interruptGroupChatQueue === 'function'
                ? await chatAPI.interruptGroupChatQueue(activeQueue.groupId, activeQueue.topicId)
                : { success: false, error: '群聊队列中止接口不可用。' };
            if (disposed) return false;
            clearGroupQueueActive?.(activeQueue.groupId, activeQueue.topicId);
            update();
            if (queueResult?.success) {
                notify?.(queueResult.message || '已停止后续群聊队列。', 'success');
                return true;
            }
            notify?.(`中止失败：${queueResult?.error || '未知错误'}`, 'error');
            return false;
        }
        const selected = selectedItemRef.get();
        const isGroup = activeMessage.isGroupMessage === true || selected?.type === 'group';
        if (!isGroup) {
            getChatManager()?.cancelStreamAdmissionRelay?.(activeMessage.id);
            if (typeof chatAPI?.topicAdmissionCancelPending === 'function') {
                // Send before awaiting network Stop; never infer target after an await.
                const scope = {
                    itemType: 'agent', itemId: activeMessage.context?.agentId || activeMessage.agentId || selected?.id,
                    topicId: activeMessage.context?.topicId || activeMessage.topicId || topicIdRef.get(),
                };
                Promise.resolve(chatAPI.topicAdmissionCancelPending(scope)).then(cancellation => {
                    if (!cancellation?.success) {
                        throw new Error(cancellation?.error || cancellation?.code || '未知错误');
                    }
                }).catch(error => {
                    if (!disposed) notify?.(`后续队列取消未确认：${error.message}`, 'error');
                });
            }
        }
        let result = { success: false, error: '无法发送中止请求。' };
        if (isGroup) {
            clearGroupQueueActive?.(
                activeMessage.groupId || activeMessage.context?.groupId || selected?.id,
                activeMessage.topicId || activeMessage.context?.topicId || topicIdRef.get()
            );
            result = typeof chatAPI?.interruptGroupRequest === 'function'
                ? await chatAPI.interruptGroupRequest(activeMessage.id)
                : { success: false, error: '群聊中止接口不可用。' };
        } else if (typeof interruptHandler?.interrupt === 'function') {
            result = await interruptHandler.interrupt(activeMessage.id);
        }
        if (disposed) return false;
        if (result.success) {
            notify?.('已发送中止信号。', 'success');
            return true;
        }

        const localOutcome = await getAdapter()?.cancelStream?.(
            activeMessage.id,
            result.error || 'interrupt-request-failed'
        );
        if (disposed) return false;
        // 中止请求可能要等好几秒，期间回答已经自己收尾；那时它不再是占位，不能删
        if (!localOutcome && getInterruptibleMessage()?.id === activeMessage.id) {
            streamProjection?.discardStreamingMessage?.(activeMessage.id);
            historyRef.set(historyRef.get().filter(message => message?.id !== activeMessage.id));
            messageRenderer?.removeMessageById?.(activeMessage.id, false);
        }
        update();
        notify?.(`中止失败：${result.error || '未知错误'}，已在本地停止。`, 'error');
        return true;
    };

    return Object.freeze({
        getInterruptibleMessage,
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
            if ((getInterruptibleMessage() || getActiveGroupQueueScope()) && !hasDraft()) return interrupt();
            await getChatManager()?.handleSendMessage?.();
            return true;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            composerCard?.classList.remove('has-streaming-reply');
            if (interruptButton) {
                interruptButton.hidden = true;
                interruptButton.disabled = true;
            }
        },
    });
}
