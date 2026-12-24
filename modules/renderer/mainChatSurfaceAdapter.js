import { createChatSurface } from '../chat/chatSurface.js';
import { createStreamConsumerRegistry } from '../chat/streamConsumerRegistry.js';
import { createVcpStreamBridge } from '../chat/vcpStreamBridge.js';
import { createMainChatStreamConsumer } from './mainChatStreamConsumer.js';
import { isSideChatChildTopicId } from '../chat/sideChatSessionService.js';
import { notifyDesktopTaskOutcome } from './desktopTaskNotificationNotifier.js';

import { createUnsavedReplyRecovery } from './unsavedReplyRecovery.js';

function createStreamCapabilities(root, services, recovery) {
    const required = ['streamProjection', 'historyPersistence', 'messageRenderer', 'getSelection', 'getTopicId'];
    for (const name of required) {
        if (!services?.[name]) throw new TypeError(`MainChatSurfaceAdapter requires stream service: ${name}`);
    }
    const ownerDocument = root.ownerDocument;
    const reportError = services.reportError || console.error;
    return Object.freeze({
        async start(message) {
            const projected = await services.streamProjection.startStreamingMessage(message);
            // Group replies arrive via IPC rather than the local send flow.
            // Refresh the composer once the stream is registered.
            services.notifySendStateChanged?.();
            return projected;
        },
        append: (messageId, chunk, context, operationId) => services.streamProjection.appendStreamChunk(messageId, chunk, context, operationId),
        projectTerminal(messageId, finishReason, context, payload, onPaint) {
            const projection = services.streamProjection;
            if (projection.prepareStreamTerminal && context?.agentId && context.topicId
                && !context.groupId && !context.isGroupMessage && !isSideChatChildTopicId(context.topicId)
                && context.topicId !== 'assistant_chat' && !String(context.topicId).startsWith('voicechat_')) {
                const model = projection.prepareStreamTerminal(messageId, finishReason, context, payload);
                // 同一代际再次投影只会取回进行中的那次绘制，不会重画。
                onPaint?.(projection.projectStreamTerminal(messageId, finishReason, context, payload));
                return model;
            }
            return projection.projectStreamTerminal(messageId, finishReason, context, payload);
        },
        async persistTerminal(projected, isCurrent = () => true) {
            try {
                return await services.historyPersistence.commit(projected);
            } catch (error) {
                if (isCurrent()) recovery.retain(projected, error);
                const context = projected?.context;
                if (context?.admissionToken && context.agentId && context.topicId) {
                    try {
                        const api = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
                        const receipt = await api.topicAdmissionUncertain({
                            itemType: 'agent', itemId: context.agentId, topicId: context.topicId,
                        }, context.admissionToken, error?.message || String(error));
                        if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '保存待核实报告失败');
                    } catch (diagnosticError) {
                        reportError('[MainChatSurfaceAdapter] uncertain journal failed', diagnosticError);
                    }
                }
                // afterPersist 不会执行，这里按出错通知心流锁，走它原有的重试（与非流式心跳保存失败一致）；侧聊不参与
                if (context?.agentId && !isSideChatChildTopicId(context.topicId)) {
                    try {
                        await services.flowlockManager?.handleFinalizedMessage?.({
                            type: 'error', messageId: projected.messageId, context,
                            content: projected.content || '', finishReason: 'error',
                            error: `回复未能保存：${error?.message || String(error)}`,
                        });
                    } catch (flowlockError) {
                        reportError('[MainChatSurfaceAdapter] flowlock failure notice failed', flowlockError);
                    }
                }
                throw error;
            }
        },
        setPersistenceState(messageId, state, error = '') {
            const messageItem = root.querySelector(`.message-item[data-message-id="${messageId}"]`)
                || ownerDocument.querySelector(`.message-item[data-message-id="${messageId}"]`);
            if (!messageItem) return false;
            if (state) messageItem.dataset.vcpPersistenceState = state;
            else if (!messageItem.dataset.vcpPersistenceState) return true;
            else delete messageItem.dataset.vcpPersistenceState;
            if (state === 'saved' || state === 'unsaved') {
                delete messageItem.dataset.vcpTerminalPersisting;
                if (typeof CustomEvent === 'function') {
                    messageItem.dispatchEvent(new CustomEvent('vcp:persistence-settled', { detail: { state } }));
                }
            }
            if (state === 'unsaved') {
                messageItem.dataset.vcpPersistenceError = String(error || '持久化失败');
                messageItem.setAttribute('aria-label', '消息尚未保存');
                messageItem.title = `消息尚未保存：${error || '持久化失败'}`;
            } else {
                delete messageItem.dataset.vcpPersistenceError;
                messageItem.removeAttribute('aria-label');
                messageItem.removeAttribute('title');
            }
            return true;
        },
        dispatchTerminal: detail => services.dispatchTerminal?.(detail),
        onProjectionSettled(value) {
            services.onLiveStreamPressure?.({ messageId: value?.messageId, context: value?.context, active: false });
            const terminal = value?.terminal;
            const event = terminal
                ? { type: terminal.kind === 'completed' ? 'completed' : terminal.kind, messageId: value.messageId, context: value.context }
                : null;
            services.notifySendStateChanged?.({ ...value, event });
        },
        async onSettled(value) {
            services.onLiveStreamPressure?.({ messageId: value?.messageId, context: value?.context, active: false });
            services.chatManager?.abandonStreamContextCompaction?.(value);
            services.notifySendStateChanged?.(value);
            if (value.event?.type !== 'failed') return;
            const context = value.context;
            if (!context?.admissionToken || !context.agentId || !context.topicId) return;
            try {
                const api = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
                const receipt = await api.topicAdmissionUncertain({
                    itemType: 'agent', itemId: context.agentId, topicId: context.topicId,
                }, context.admissionToken, '流式生成失败');
                if (!receipt?.success && receipt?.code !== 'STALE_LEASE') {
                    throw new Error(receipt?.error || receipt?.code || '失败清理未确认');
                }
            } catch (error) { reportError('[MainChatSurfaceAdapter] failure cleanup failed', error); }
        },
        reportError,
        async afterPersist({ terminal, finalized, context, messageId }) {
            const finalizedContext = finalized?.context || context;
            const finalizedContent = finalized?.content || terminal.fullResponse || '';
            if (terminal.kind === 'failed' && finalizedContext?.admissionToken) {
                services.chatManager?.cancelStreamAdmissionRelay?.(messageId);
                const api = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
                const receipt = await api.topicAdmissionUncertain({
                    itemType: 'agent', itemId: finalizedContext.agentId, topicId: finalizedContext.topicId,
                }, finalizedContext.admissionToken, terminal.error?.message || terminal.error || '流式生成失败');
                if (!receipt?.success && receipt?.code !== 'STALE_LEASE') {
                    throw new Error(receipt?.error || receipt?.code || '失败清理未确认');
                }
            } else if (services.chatManager?.hasStreamAdmissionRelay?.(messageId)) {
                await services.chatManager.finishStreamAdmissionRelay({
                    messageId, context: finalizedContext,
                });
                return;
            }
            if (terminal.kind !== 'failed' && finalizedContext?.admissionToken) {
                const api = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
                const release = await api.topicAdmissionRelease({
                    itemType: 'agent', itemId: finalizedContext.agentId, topicId: finalizedContext.topicId,
                }, finalizedContext.admissionToken, { saved: true });
                if (!release?.success) throw new Error(release?.error || release?.code || '入场租约释放失败');
            }
            const selected = services.getSelection();
            const relevant = finalizedContext
                && selected
                && (finalizedContext.groupId ? finalizedContext.groupId === selected.id : finalizedContext.agentId === selected.id)
                && finalizedContext.topicId === services.getTopicId();
            const effects = [];
            if (terminal.kind === 'completed'
                && finalizedContext
                && !finalizedContext.isGroupMessage
                && !finalizedContext.groupId
                && finalizedContext.agentId
                && finalizedContext.topicId
                && !isSideChatChildTopicId(finalizedContext.topicId)) {
                // 不阻塞 afterPersist / 租约释放 / 上下文压缩收尾，且支持后台完成的话题继续自动命名
                try {
                    Promise.resolve(services.chatManager?.attemptTopicSummarizationIfNeeded?.({
                        agentId: finalizedContext.agentId,
                        topicId: finalizedContext.topicId,
                    })).catch(error => {
                        reportError('[MainChatSurfaceAdapter] topic summarization failed', error);
                    });
                } catch (error) {
                    reportError('[MainChatSurfaceAdapter] topic summarization threw', error);
                }
            }
            // 心流锁按助手加锁：侧聊回复若参与，会认领主聊天的待接续请求，或把整个助手锁到看不见的侧聊话题上，
            // 主聊天随之无法切换、新建话题
            if (!isSideChatChildTopicId(finalizedContext?.topicId)) effects.push(Promise.resolve().then(() => services.flowlockManager?.handleFinalizedMessage?.({
                type: terminal.kind === 'failed' ? 'error' : 'end', messageId,
                context: finalizedContext, content: finalizedContent,
                finishReason: finalized?.finishReason || terminal.finishReason || terminal.kind,
                error: terminal.error || null,
            })));
            const finishReason = finalized?.finishReason || terminal.finishReason || terminal.kind;
            if (!isSideChatChildTopicId(finalizedContext?.topicId) && terminal.kind !== 'cancelled' && finishReason !== 'cancelled' && typeof notifyDesktopTaskOutcome === 'function') {
                const bridgeApi = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
                void notifyDesktopTaskOutcome({
                    api: bridgeApi,
                    status: terminal.kind === 'failed' ? 'failed' : 'completed',
                    messageId,
                    context: finalizedContext,
                    content: finalizedContent,
                    error: terminal.error || null,
                    isActiveTopic: Boolean(relevant),
                    selectedItem: selected,
                });
            }
            const results = await Promise.allSettled(effects);
            await services.chatManager?.finishStreamContextCompaction?.({ messageId, context: finalizedContext });
            results.forEach(result => {
                if (result.status === 'rejected') reportError('[MainChatSurfaceAdapter] post-commit side effect failed', result.reason);
            });
        },
        renderError({ event, context, messageId }) {
            const bridgeApi = ownerDocument.defaultView?.chatAPI || ownerDocument.defaultView?.electronAPI;
            const selected = services.getSelection();
            const isActiveTopic = Boolean(
                context
                && selected
                && (context.groupId ? context.groupId === selected.id : context.agentId === selected.id)
                && context.topicId === services.getTopicId()
            );
            if (!event?.outcome?.transport?.cancelled && typeof notifyDesktopTaskOutcome === 'function') {
                void notifyDesktopTaskOutcome({
                    api: bridgeApi,
                    status: 'failed',
                    messageId: messageId || event?.messageId || '',
                    context,
                    error: event?.outcome?.transport?.error || event?.outcome?.persistence?.error,
                    isActiveTopic,
                    selectedItem: selected,
                });
            }
            if (event.outcome?.persistence?.error && recovery.has(context, messageId)) return;
            const relevant = isActiveTopic;
            if (!relevant) return;
            const error = event.outcome?.transport?.error?.message
                || event.outcome?.transport?.error
                || event.outcome?.persistence?.error?.message
                || '未知连接错误';
            const errorContent = root.querySelector(`.message-item[data-message-id="${event.messageId}"] .md-content`);
            if (errorContent) {
                const paragraph = ownerDocument.createElement('p');
                const strong = ownerDocument.createElement('strong');
                strong.style.color = 'red';
                strong.textContent = `流错误: ${error}`;
                paragraph.appendChild(strong);
                errorContent.appendChild(paragraph);
            } else {
                services.messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `流处理错误 (ID: ${event.messageId}): ${error}`, timestamp: Date.now(), id: `err_${event.messageId}` });
            }
        },
    });
}

/** Main-window composition owner. Domain protocols remain outside this adapter. */
export function createMainChatSurfaceAdapter({
    root,
    renderer,
    repository,
    focusTarget,
    operations,
    presentationState,
    renderDependencies,
    streamServices,
    disposeRenderer,
    ownerWindow = root?.ownerDocument?.defaultView,
    onDispose = null,
}) {
    if (!root || !renderer || !repository) throw new TypeError('MainChatSurfaceAdapter requires root, renderer and repository');
    const streamRoutes = createStreamConsumerRegistry();
    const surface = createChatSurface({
        root,
        renderer,
        repository,
        focusTarget,
        mode: 'interactive',
        operations,
        presentationState,
        disposeRenderer,
    });
    renderer.initializeMessageRenderer({
        ...renderDependencies,
        chatDomRenderer: surface.renderer,
        streamStartCapability: message => streamServices.streamProjection.startStreamingMessage(message),
        cancelStreamAdmissionRelay: messageId => streamServices.chatManager?.cancelStreamAdmissionRelay?.(messageId),
        cancelStreamCapability: (messageId, reason) => bridge.cancelOperation(messageId, reason),
    });
    const recovery = createUnsavedReplyRecovery(root, streamServices);
    const streamCapabilities = createStreamCapabilities(root, streamServices, recovery);
    // 保存标记只属于消息的最新一次生成。气泡可能在保存之后才补建，标记要跟着补上。
    const generations = new Map();
    const trackPersistence = messageId => {
        const generation = { state: null, error: '', painting: null, observer: null };
        const isCurrent = () => generations.get(messageId) === generation;
        const show = () => isCurrent() && streamCapabilities.setPersistenceState(messageId, generation.state, generation.error);
        const unwatch = () => { generation.observer?.disconnect(); generation.observer = null; };
        generations.set(messageId, generation);
        show();
        return {
            unwatch,
            projectTerminal: (...args) => streamCapabilities.projectTerminal(...args, paint => {
                generation.painting = Promise.resolve(paint).catch(() => {}).then(() => {
                    generation.painting = null;
                    unwatch();
                    if (generation.state) show();
                }).catch(error => console.warn('[MainChatSurfaceAdapter] persistence mark failed', error));
            }),
            persistTerminal: projected => streamCapabilities.persistTerminal(projected, isCurrent),
            setPersistenceState(_messageId, state, error = '') {
                generation.state = state;
                generation.error = error;
                if (!isCurrent() || show() || !generation.painting || generation.observer) return;
                const Observer = root.ownerDocument.defaultView?.MutationObserver;
                if (!Observer) return;
                generation.observer = new Observer(() => { if (show()) unwatch(); });
                generation.observer.observe(root, { childList: true, subtree: true });
            },
            async release() {
                await generation.painting;
                if (isCurrent()) generations.delete(messageId);
            },
        };
    };
    const createConsumer = initialEvent => {
        const { release, unwatch, ...persistence } = trackPersistence(initialEvent.messageId);
        const consumer = createMainChatStreamConsumer(initialEvent, {
            ...streamCapabilities,
            ...persistence,
            resolveProjection: messageId => streamRoutes.claim(messageId),
            onStreamContextGrowth: value => {
                streamServices.onLiveStreamPressure?.({ ...value, active: true });
                if (!initialEvent.mainLane) return streamServices.chatManager?.prepareStreamCompressionReady?.(value);
            },
            onToolReturnBoundary: value => streamServices.chatManager?.checkStreamContextBudget?.({
                ...value,
                cancelStream: (messageId, reason) => bridge.cancelOperation(messageId, reason),
            }),
        });
        return Object.freeze({ ...consumer, dispose() {
            consumer.dispose();
            if (disposed) unwatch();
            void release();
        } });
    };
    const bridge = createVcpStreamBridge({ createConsumer });
    const stoppedBeforeStart = new Set();
    let disposed = false;
    const unloadHandler = () => { void api.dispose(); };
    ownerWindow?.addEventListener?.('beforeunload', unloadHandler, { once: true });
    const closeRequest = (messageId, streamOperationId) => {
        const api = ownerWindow?.chatAPI || ownerWindow?.electronAPI;
        Promise.resolve().then(() => api?.interruptVcpRequest?.({ messageId, streamOperationId, closeLocal: true }))
            .catch(error => console.warn('[MainLane] request close failed', error));
    };
    const registerStreamRoute = (messageId, route) => {
        const release = streamRoutes.register(messageId, route);
        const ownedRelease = () => release();
        ownedRelease.retract = () => {
            streamRoutes.claim(messageId)?.settle?.({
                event: Object.freeze({ type: 'discarded', messageId, reason: 'surface-route-retracted' }),
                finalized: null,
                context: null,
                messageId,
            });
            release.retract();
            return bridge.disposeOperation(messageId, 'surface-route-retracted');
        };
        ownedRelease.cancel = reason => bridge.cancelOperation(messageId, reason || 'surface-operation-cancelled');
        return ownedRelease;
    };
    const api = Object.freeze({
        surface,
        domRenderer: surface.renderer,
        streamRoutes: Object.freeze({ register: registerStreamRoute }),
        acceptStreamEvent(event) {
            if (disposed) return false;
            if (event?.type === 'stream-saved') {
                recovery.settle(event.context, event.messageId); // 提示可能已由重试撤掉
                return true;
            }
            const accepted = bridge.accept(event);
            // 停止早于请求登记时 Main 当时无从中止；它的首包说明请求还活着，补一次。
            if (!accepted && event?.mainLane && stoppedBeforeStart.delete(event.messageId)) {
                closeRequest(event.messageId, event.streamOperationId);
            }
            return accepted;
        },
        startStream(message, messageItem = null) {
            if (disposed) return Promise.resolve(false);
            return streamServices.streamProjection.startStreamingMessage(message, messageItem);
        },
        stopMainLane(messageId, pendingContext) {
            const api = ownerWindow?.chatAPI || ownerWindow?.electronAPI;
            if (disposed || !bridge.hasMainLane(messageId) || !api?.interruptVcpRequest) return null;
            return bridge.cancelOperation(messageId, 'user-stop', pendingContext, async streamOperationId => {
                let timer;
                try {
                    return await Promise.race([api.interruptVcpRequest({ messageId, streamOperationId, stopSnapshot: true }),
                        new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
                } catch (error) {
                    console.warn('[MainLane] stop acknowledgement unavailable', error);
                    closeRequest(messageId, streamOperationId);
                    return null;
                }
                finally { clearTimeout(timer); }
            });
        },
        /** 占位出现后、请求发出前已按停止：发起方不应再发。请求已被 Main 停下或拒发时也由此清掉登记。 */
        takeStoppedBeforeStart: messageId => stoppedBeforeStart.delete(messageId),
        cancelStream(messageId, reason, pendingContext) {
            if (disposed) return Promise.resolve(null);
            if (reason === 'user-stop' && !bridge.hasMainLane(messageId)) stoppedBeforeStart.add(messageId);
            return bridge.cancelOperation(messageId, reason, pendingContext);
        },
        disposeStream(messageId, reason) { return disposed ? Promise.resolve(false) : bridge.disposeOperation(messageId, reason); },
        async dispose() {
            if (disposed) return;
            disposed = true;
            ownerWindow?.removeEventListener?.('beforeunload', unloadHandler);
            streamRoutes.dispose();
            await bridge.dispose();
            recovery.dispose();
            await surface.dispose();
            await onDispose?.();
        },
    });
    return api;
}
