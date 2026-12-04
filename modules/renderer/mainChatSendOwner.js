const INTERRUPT_BUTTON_HTML = '<svg class="chat-stop-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor"></rect></svg>';
const QUEUE_SEND_FALLBACK_HTML = '<svg class="vcp-ui-icon lucide lucide-clock-arrow-up" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-lucide="clock-arrow-up" data-vcp-icon="clock-arrow-up" focusable="false"><path d="M12 6v6l1.56.78"></path><path d="M13.227 21.925a10 10 0 1 1 8.767-9.588"></path><path d="m14 18 4-4 4 4"></path><path d="M18 22v-8"></path></svg>';
const DEFAULT_TTFT_AUTO_FALLBACK_MS = 1500;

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
    interruptHandler,
    getAdapter,
    getChatManager,
    messageRenderer,
    notify,
    hasDraft = () => false,
    isGroupQueueActive = () => false,
    clearGroupQueueActive = null,
    ttftAutoFallbackMs = DEFAULT_TTFT_AUTO_FALLBACK_MS,
}) {
    const defaultButtonHtml = button?.innerHTML || '';
    const composerCard = button?.closest?.('.chat-input-card');
    const cleanupListeners = [];

    let disposed = false;
    let inputEngaged = Boolean(
        inputElement && inputElement.ownerDocument?.activeElement === inputElement
    );
    let preservingButtonClick = false;
    let cancelAdmissionPrepare = null;
    let isAdmissionPrepareActive = null;
    const stoppingStates = new Map();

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

    const updateFrameActivity = ({ messageId, context } = getCurrentProjection()) => {
        if (disposed) return;
        const parked = Boolean(messageId && isContextCurrent(context) && streamProjection?.isStreamFrameParked?.(messageId));
        composerCard?.classList.toggle('has-parked-stream', parked);
    };

    const getCurrentPendingSendOnly = () => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (selected?.type !== 'agent' || !selected.id || !topicId) return null;
        const scope = { itemId: selected.id, itemType: 'agent', topicId };
        return getChatManager()?.isPendingSendActive?.(scope) === true ? scope : null;
    };

    const getCurrentAdmissionPrepareScope = () => {
        const selected = selectedItemRef.get();
        const topicId = topicIdRef.get();
        if (selected?.type !== 'agent' || !selected.id || !topicId) return null;
        const scope = { itemId: selected.id, itemType: 'agent', topicId };
        return isAdmissionPrepareActive?.(scope) === true ? scope : null;
    };

    const getCurrentPendingScope = () => getCurrentPendingSendOnly() || getCurrentAdmissionPrepareScope();

    const clearStoppingState = messageId => {
        const state = stoppingStates.get(messageId);
        if (!state) return;
        if (state.ttftTimer) {
            clearTimeout(state.ttftTimer);
            state.ttftTimer = null;
        }
        stoppingStates.delete(messageId);
    };

    const forceLocalStop = async (activeMessage, reason = 'interrupt-local-fallback') => {
        const state = stoppingStates.get(activeMessage.id);
        if (state?.localStopPromise) return state.localStopPromise;
        const runLocalStop = (async () => {
            if (state?.ttftTimer) {
                clearTimeout(state.ttftTimer);
                state.ttftTimer = null;
            }
            const isGroup = activeMessage.isGroupMessage === true || selectedItemRef.get()?.type === 'group';
            if (!isGroup && typeof chatAPI?.interruptVcpRequest === 'function') {
                void Promise.resolve(chatAPI.interruptVcpRequest({
                    messageId: activeMessage.id,
                    localOnly: true,
                    reason,
                })).catch(() => {});
            }
            const localOutcome = typeof getAdapter === 'function'
                ? await getAdapter()?.cancelStream?.(activeMessage.id, reason)
                : null;
            if (disposed) return false;
            // 中止请求可能要等好几秒，期间回答已经自己收尾；那时它不再是占位，不能删
            if (!localOutcome && getInterruptibleMessage()?.id === activeMessage.id) {
                streamProjection?.discardStreamingMessage?.(activeMessage.id);
                historyRef.set(historyRef.get().filter(message => message?.id !== activeMessage.id));
                messageRenderer?.removeMessageById?.(activeMessage.id, false);
            }
            clearStoppingState(activeMessage.id);
            update();
            return true;
        })();
        if (state) state.localStopPromise = runLocalStop;
        return runLocalStop;
    };

    const update = () => {
        if (disposed || !button) return false;
        const projection = getCurrentProjection();
        updateFrameActivity(projection);
        const active = getInterruptibleMessage(projection);
        const activeQueue = active ? null : getActiveGroupQueueScope();
        const initiatingSendScope = (active || activeQueue) ? null : getCurrentPendingSendOnly();
        const admissionPrepareScope = (active || activeQueue || initiatingSendScope) ? null : getCurrentAdmissionPrepareScope();
        const activePendingSend = initiatingSendScope || admissionPrepareScope;
        if (stoppingStates.size > 0) {
            for (const id of [...stoppingStates.keys()]) {
                if (active?.id !== id && streamProjection?.isMessageActive?.(id) !== true) {
                    clearStoppingState(id);
                }
            }
        }
        composerCard?.classList.toggle(
            'has-streaming-reply',
            Boolean((projection.messageId && isContextCurrent(projection.context)) || activeQueue || activePendingSend)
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
            button.setAttribute('aria-busy', 'true');
            button.setAttribute('aria-label', '中止上下文压缩');
            button.title = '上下文压缩中，点击中止压缩';
            button.innerHTML = '<span class="vcp-compaction-spinner" aria-hidden="true"></span>';
            return true;
        }
        if (button.dataset.mode === 'compacting') button.disabled = false;
        const hasActiveRun = Boolean(active || activeQueue || activePendingSend);
        const queueSend = Boolean(!initiatingSendScope && hasActiveRun && hasDraft() && isEditingDraft());
        const mode = hasActiveRun && !queueSend ? 'interrupt' : 'send';
        const isStopping = Boolean(mode === 'interrupt' && active && stoppingStates.has(active.id));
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
            ? (isStopping ? '正在停止，再次点击立即强制停止' : '中止回复')
            : (queueSend ? '回复进行中，点击加入发送队列（点击框外可切回停止）' : '发送消息/右键回复设置');
        button.setAttribute('aria-label', mode === 'interrupt'
            ? (isStopping ? '正在停止，再次点击立即强制停止' : '中止回复')
            : (queueSend ? '回复进行中，加入发送队列' : '发送消息'));
        return true;
    };

    const interrupt = async () => {
        if (disposed) return false;
        const activeMessage = getInterruptibleMessage();
        if (!activeMessage) {
            const pendingScope = getCurrentPendingScope();
            if (pendingScope) {
                const cancelledPending = getChatManager()?.cancelPendingSend?.(pendingScope) === true;
                const cancelledPrepare = cancelAdmissionPrepare?.(pendingScope) === true;
                if (typeof chatAPI?.topicAdmissionCancelPending === 'function') {
                    Promise.resolve(chatAPI.topicAdmissionCancelPending(pendingScope)).catch(() => {});
                }
                update();
                if (cancelledPending || cancelledPrepare) {
                    notify?.('已撤回待发送消息。', 'info');
                    return true;
                }
            }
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
        // 二次点击：不等后端 /v1/interrupt 返回，立即本地拔线强停（后端顺着断联自动级联中止）
        if (stoppingStates.has(activeMessage.id)) {
            const existingState = stoppingStates.get(activeMessage.id);
            const alreadyForcing = Boolean(existingState?.localStopPromise);
            await forceLocalStop(activeMessage, 'user-force-stop');
            if (!disposed && !alreadyForcing) notify?.('已强制停止回复。', 'info');
            return true;
        }
        const stopState = { localStopPromise: null, ttftTimer: null };
        stoppingStates.set(activeMessage.id, stopState);
        update();

        const selected = selectedItemRef.get();
        const isGroup = activeMessage.isGroupMessage === true || selected?.type === 'group';
        if (!isGroup) {
            getChatManager()?.cancelStreamAdmissionRelay?.(activeMessage.id);
            cancelAdmissionPrepare?.({
                itemType: 'agent',
                itemId: activeMessage.context?.agentId || activeMessage.agentId || selected?.id,
                topicId: activeMessage.context?.topicId || activeMessage.topicId || topicIdRef.get(),
            });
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
        // 分态兜底：若尚未吐出任何首字/chunk，在超过 ttftAutoFallbackMs 后自动本地快断（无丢尾字风险）
        const hasOutput = () => streamProjection?.hasMessageOutput?.(activeMessage.id) === true;
        if (!hasOutput() && Number.isFinite(ttftAutoFallbackMs) && ttftAutoFallbackMs > 0) {
            stopState.ttftTimer = setTimeout(() => {
                stopState.ttftTimer = null;
                if (disposed || stoppingStates.get(activeMessage.id) !== stopState) return;
                if (getInterruptibleMessage()?.id === activeMessage.id && !hasOutput()) {
                    void forceLocalStop(activeMessage, 'ttft-interrupt-timeout');
                }
            }, ttftAutoFallbackMs);
        }

        let result = { success: false, error: '无法发送中止请求。' };
        try {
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
        } catch (error) {
            result = { success: false, error: error?.message || '中止请求异常。' };
        }
        if (stopState.ttftTimer) {
            clearTimeout(stopState.ttftTimer);
            stopState.ttftTimer = null;
        }
        if (disposed) {
            clearStoppingState(activeMessage.id);
            return false;
        }
        // 如果用户在等待期间已通过二次点击或 TTFT 快断完成本地停止，不再重复收尾或弹错
        if (stopState.localStopPromise) {
            await stopState.localStopPromise;
            return true;
        }
        if (result.success) {
            stopState.serverAcked = true;
            if (!getInterruptibleMessage() || getInterruptibleMessage()?.id !== activeMessage.id) {
                clearStoppingState(activeMessage.id);
            }
            update();
            notify?.('已发送中止信号。', 'success');
            return true;
        }

        await forceLocalStop(activeMessage, result.error || 'interrupt-request-failed');
        if (!disposed) notify?.(`中止失败：${result.error || '未知错误'}，已在本地停止。`, 'error');
        return true;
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
        setAdmissionAbort(fn, isActiveFn = null) {
            cancelAdmissionPrepare = typeof fn === 'function' ? fn : null;
            isAdmissionPrepareActive = typeof isActiveFn === 'function' ? isActiveFn : null;
        },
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
                getCurrentPendingSendOnly()
                || ((getInterruptibleMessage() || getActiveGroupQueueScope() || getCurrentAdmissionPrepareScope())
                    && !(hasDraft() && isEditingDraft()))
            );
            preservingButtonClick = false;
            if (shouldInterrupt) return interrupt();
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
            cancelAdmissionPrepare = null;
            isAdmissionPrepareActive = null;
            for (const id of [...stoppingStates.keys()]) clearStoppingState(id);
            while (cleanupListeners.length) cleanupListeners.pop()();
            composerCard?.classList.remove('has-streaming-reply');
            composerCard?.classList.remove('has-parked-stream');
        },
    });
}
