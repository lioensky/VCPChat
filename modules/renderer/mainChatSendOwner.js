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
    interruptHandler,
    getAdapter,
    onLocalStreamStop,
    getChatManager,
    messageRenderer,
    notify,
    hasDraft = () => false,
    isGroupQueueActive = () => false,
    clearGroupQueueActive = null,
    getRetractWindowMs = () => 3000, // 发出后这段时间内按停止，连同提问撤回到输入框
    now = () => Date.now(),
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
        if (existing) return { ...existing, context: existing.context ?? context, isStreaming: true };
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
            context,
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

    const getParkedLightKey = ({ messageId, context }) => {
        if (!messageId || !isContextCurrent(context) || !streamProjection?.isStreamFrameParked?.(messageId)) return null;
        return JSON.stringify([context.groupId || context.agentId, context.topicId, messageId, context.streamOperationId]);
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

    // （管理员：按下去就停，不等后台；发出后马上按停止就是发错了，连提问一起撤回到输入框)。
    // 只认占位里明确记下的 replyToMessageId：重新生成、续写、自动接话都没有记，按停止时不能撤掉前面那条提问。
    const findRepliedUserMessage = message => (message.replyToMessageId
        ? historyRef.get().find(entry => entry?.id === message.replyToMessageId && entry.role === 'user') || null
        : null);

    // 首个数据到达前没有流可收尾，也就没有人归还话题占用：由按停止的这一方归还，否则之后的消息会一直排队。
    // 非流式回复不在这里归还：它的请求在主进程里照常返回，由发起方自己收尾。
    const releaseStoppedAdmission = (scope, token) => {
        if (!token || typeof chatAPI?.topicAdmissionRelease !== 'function') return;
        Promise.resolve(chatAPI.topicAdmissionRelease(scope, token, { saved: true })).then(receipt => {
            if (!receipt?.success && receipt?.code !== 'STALE_LEASE') {
                throw new Error(receipt?.error || receipt?.code || '未知错误');
            }
        }).catch(error => {
            console.error('[MainChatSendOwner] topic release failed:', error);
            if (!disposed) notify?.(`话题占用未能释放：${error.message}`, 'error');
        });
    };

    const stopSingleNow = async (activeMessage, selected) => {
        const id = activeMessage.id;
        const manager = getChatManager();
        const scope = {
            itemType: 'agent', itemId: activeMessage.context?.agentId || activeMessage.agentId || selected?.id,
            topicId: activeMessage.context?.topicId || activeMessage.topicId || topicIdRef.get(),
        };
        const userMessage = findRepliedUserMessage(activeMessage);
        const draft = userMessage ? manager?.getSentDraft?.(userMessage.id) : null;
        const sentAt = Number(draft?.sentAt ?? userMessage?.timestamp);
        const admissionToken = activeMessage.isStreaming === true
            ? activeMessage.admissionToken || activeMessage.context?.admissionToken : null;
        const retract = Boolean(userMessage) && Number.isFinite(sentAt) && now() - sentAt <= getRetractWindowMs();
        try {
            manager?.cancelStreamAdmissionRelay?.(id);
            if (typeof chatAPI?.topicAdmissionCancelPending === 'function') {
                // 还在排队、没入场的消息一起取消，交回来的放回输入框
                Promise.resolve(chatAPI.topicAdmissionCancelPending(scope)).then(cancellation => {
                    if (!cancellation?.success) throw new Error(cancellation?.error || cancellation?.code || '未知错误');
                    if (!disposed && cancellation.dropped?.length
                        && isContextCurrent({ agentId: scope.itemId, topicId: scope.topicId })) {
                        manager?.restoreSentDrafts?.(cancellation.dropped);
                    }
                }).catch(error => {
                    if (!disposed) notify?.(`后续队列取消未确认：${error.message}`, 'error');
                });
            }
            // 先在本地收尾（同步那一步就不再接收后续内容），再通知后台、不等它：
            // 主进程先断开这条连接，后台按“客户端断开”同样停掉模型，通知没送到也不会接着花钱。
            const pendingContext = !retract && admissionToken ? {
                ...activeMessage.context, agentId: scope.itemId, topicId: scope.topicId, admissionToken,
            } : null;
            // 归应用级宿主的回复由宿主删除：它要等在途写入、取消重试，之后才归还占用。先于停止发出，停止才不会顺带存盘。
            const leaseToken = activeMessage.admissionToken || activeMessage.context?.admissionToken;
            const hostRetract = retract && leaseToken && typeof chatAPI?.retractStreamReply === 'function'
                ? Promise.resolve(chatAPI.retractStreamReply(scope, leaseToken, { messageId: id, userMessageId: userMessage.id }))
                    .catch(error => ({ success: false, error: error.message })) : null;
            const adapter = getAdapter?.();
            const managedStop = adapter?.stopMainLane?.(id, pendingContext);
            const local = Promise.resolve(managedStop ?? adapter?.cancelStream?.(id, 'user-stop', pendingContext))
                .catch(error => { console.warn('[MainChatSendOwner] local stop failed:', error); return null; });
            // closeLocal suppresses the IPC terminal. Retire this sidebar stream synchronously.
            onLocalStreamStop?.(id, scope.itemId, scope.topicId);
            if (!managedStop) Promise.resolve(interruptHandler?.interrupt?.(id, { closeLocal: true }))
                .then(result => {
                    if (result?.matched) adapter?.takeStoppedBeforeStart?.(id);
                    if (!result?.success) console.warn('[MainChatSendOwner] 后台未确认中止（连接已断开）:', result?.error);
                })
                .catch(error => console.warn('[MainChatSendOwner] interrupt notice failed:', error));
            const outcome = await local;
            const hostRetracted = await hostRetract;
            if (!outcome && !hostRetracted) releaseStoppedAdmission(scope, admissionToken);
            if (disposed) return false;
            // 还没开始流（占位“思考中”）时没有可收尾的流：直接撤掉占位
            if (!outcome && getInterruptibleMessage()?.id === id) {
                streamProjection?.discardStreamingMessage?.(id);
                historyRef.set(historyRef.get().filter(message => message?.id !== id));
                messageRenderer?.removeMessageById?.(id, false);
            }
            if (hostRetracted) {
                if (!hostRetracted.success) {
                    notify?.(`撤回未完成：${hostRetracted.error || '未知错误'}`, 'error');
                    return true;
                }
                if (isContextCurrent({ agentId: scope.itemId, topicId: scope.topicId })) {
                    messageRenderer?.removeMessageById?.(id, false);
                    messageRenderer?.removeMessageById?.(userMessage.id, false);
                }
                manager?.restoreSentDrafts?.([userMessage], scope); // 已切走时放回那个话题的草稿
                return true;
            }
            // 等收尾存盘时可能已切到别的话题：删除和放回输入框都只认当前话题，这时不撤回，原话题里的问答照样保留
            if (retract && isContextCurrent({ agentId: scope.itemId, topicId: scope.topicId })) {
                // 收尾已存盘、话题已放开，再把这一问一答从历史里删掉，原话放回输入框
                messageRenderer?.removeMessageById?.(id, true);
                messageRenderer?.removeMessageById?.(userMessage.id, true);
                manager?.restoreSentDrafts?.([userMessage]);
            }
            return true;
        } finally {
            stoppingMessageIds.delete(id);
            inFlightInterruptIds.delete(id);
            update();
        }
    };

    const interrupt = async () => {
        if (disposed) return false;
        const activeMessage = getInterruptibleMessage();
        if (!activeMessage) {
            const activeQueue = getActiveGroupQueueScope();
            if (!activeQueue) return false;
            const queueKey = `${activeQueue.groupId}:${activeQueue.topicId}`;
            if (stoppingQueueScopeKey === queueKey) return true;
            stoppingQueueScopeKey = queueKey;
            update();
            let queueResult = { success: false, error: '群聊队列中止接口不可用。' };
            try {
                if (typeof chatAPI?.interruptGroupChatQueue === 'function') {
                    queueResult = await chatAPI.interruptGroupChatQueue(activeQueue.groupId, activeQueue.topicId);
                }
            } catch (error) {
                queueResult = { success: false, error: error?.message || '未知错误' };
            } finally {
                if (stoppingQueueScopeKey === queueKey) stoppingQueueScopeKey = null;
            }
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
        if (inFlightInterruptIds.has(activeMessage.id)) return true;
        stoppingMessageIds.add(activeMessage.id);
        inFlightInterruptIds.add(activeMessage.id);
        update();

        const selected = selectedItemRef.get();
        const isGroup = activeMessage.isGroupMessage === true || selected?.type === 'group';
        // 单聊按停止立即在本地收尾，不等后台确认（stopSingleNow）。群聊仍走原来的路。
        if (!isGroup) return stopSingleNow(activeMessage, selected);
        let result = { success: false, error: '无法发送中止请求。' };
        try {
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
            if (disposed) {
                stoppingMessageIds.delete(activeMessage.id);
                return false;
            }
            if (result?.success) {
                const stillActive = getInterruptibleMessage()?.id === activeMessage.id
                    || (typeof streamProjection?.isMessageActive === 'function' && streamProjection.isMessageActive(activeMessage.id) === true);
                if (!stillActive) {
                    stoppingMessageIds.delete(activeMessage.id);
                }
                update();
                notify?.('已发送中止信号。', 'success');
                return true;
            }

            const localOutcome = typeof getAdapter === 'function'
                ? await getAdapter()?.cancelStream?.(
                    activeMessage.id,
                    result?.error || 'interrupt-request-failed'
                )
                : null;
            if (disposed) {
                stoppingMessageIds.delete(activeMessage.id);
                return false;
            }
            // 中止请求可能要等好几秒，期间回答已经自己收尾；那时它不再是占位，不能删
            if (!localOutcome && getInterruptibleMessage()?.id === activeMessage.id) {
                streamProjection?.discardStreamingMessage?.(activeMessage.id);
                historyRef.set(historyRef.get().filter(message => message?.id !== activeMessage.id));
                messageRenderer?.removeMessageById?.(activeMessage.id, false);
            }
            stoppingMessageIds.delete(activeMessage.id);
            update();
            notify?.(`中止失败：${result?.error || '未知错误'}，已在本地停止。`, 'error');
            return true;
        } finally {
            inFlightInterruptIds.delete(activeMessage.id);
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
