/**
 * 聊天核心回复的窗口侧附带效果。旧链路里它们挂在流事件和落盘回调上，核心接管后那两处不再触发。
 * 来源只有两个：主进程的 chat-core:finished（全部话题），聊天核心视图里当前话题的实时正文。
 * 立绘表情沿用旧流事件的形状，经窗口事件转给订阅者。
 */
import { isSideChatChildTopicId } from '../chat/sideChatSessionService.js';
import { notifyDesktopTaskOutcome } from './desktopTaskNotificationNotifier.js';

export const CORE_REPLY_EVENT = 'vcp:core-reply-stream';

export function createChatCoreFinishEffects({
    api, chatManager, repository, getSelectedItem, getTopicId,
    getFlowlock, getTopicList, getPressure,
    notify = notifyDesktopTaskOutcome, target = window, reportError = console.error,
}) {
    // 当前话题正在显示的回复：结束信号可能比最后一段正文先到，表情要等正文显示完才收尾。
    const live = new Map(); // 回复标识 -> { context, text, finished }

    const run = (label, effect) => {
        const fail = error => reportError(`[ChatCoreEffects] ${label}`, error);
        try { Promise.resolve(effect()).catch(fail); }
        catch (error) { fail(error); }
    };
    const emit = (type, messageId, context, chunk) => run('stream event', () => {
        target.dispatchEvent(new CustomEvent(CORE_REPLY_EVENT, { detail: { type, messageId, context, chunk } }));
    });
    const clearPressure = messageId => run('context pressure', () => getPressure()?.setLiveStream({ messageId, active: false }));

    function onLive({ type, messageId, context, chunk }) {
        const reply = live.get(messageId);
        if (type === 'start') {
            live.set(messageId, { context, text: '', finished: null });
            emit(type, messageId, context);
        } else if (type === 'data' && reply) {
            reply.text += chunk;
            emit(type, messageId, context, chunk);
            run('context pressure', () => getPressure()?.setLiveStream({ messageId, context, text: reply.text, active: true }));
        } else if (type === 'discard') {
            live.delete(messageId);
            clearPressure(messageId);
            // 切走话题后不会再有正文；结束信号若已经到过，在这里补发。
            if (reply?.finished) emit(reply.finished, messageId, reply.context);
        } else if (reply) {
            live.delete(messageId);
            clearPressure(messageId);
            emit(type, messageId, context);
            run('context pressure', () => getPressure()?.refresh());
        }
    }

    async function refreshCount(itemId, topicId) {
        const isCurrent = () => getSelectedItem()?.type === 'agent' && getSelectedItem().id === itemId && getTopicId() === topicId;
        // 其他话题行由话题活动自己重读；只有当前话题需要直接给出条数。
        if (!isCurrent()) return;
        const history = await repository.getHistory(itemId, 'agent', topicId);
        if (Array.isArray(history)) {
            getTopicList()?.updateTopicMessageCount(topicId, history.length, { itemId, itemType: 'agent', isCurrent: isCurrent() });
        }
    }

    // 上下文读数按“最后一次请求的实际用量”显示：核心在回复结束时才给，照流里用量分片的形状交给读数。
    function reportUsage(messageId, context, usage) {
        const input = usage?.inputTokens;
        if (!(input > 0)) return;
        const pressure = getPressure();
        pressure?.acceptPressureEvent?.({
            type: 'data', messageId, context,
            chunk: { usage: { prompt_tokens: input, completion_tokens: usage.outputTokens ?? 0 } },
        });
        pressure?.acceptPressureEvent?.({ type: 'end', messageId, context });
    }

    function onFinished({ id, topic, phase, error = null, message = null, usage = null } = {}) {
        const { ownerType, ownerId: agentId, topicId } = topic || {};
        if (!id || ownerType !== 'agent' || !agentId || !topicId || isSideChatChildTopicId(topicId)) return;
        const context = { agentId, topicId };
        const messageId = message?.id || id;
        const content = typeof message?.content === 'string' ? message.content : '';
        const finishReason = message?.finishReason || phase;
        const failed = phase === 'failed';

        const reply = live.get(id);
        if (reply) reply.finished = failed ? 'error' : 'end';
        else emit(failed ? 'error' : 'end', id, context);

        run('topic list', () => getTopicList()?.noteTopicActivity({ itemId: agentId, itemType: 'agent', topicId, time: Date.now() }));
        run('message count', () => refreshCount(agentId, topicId));
        if (phase === 'completed') {
            run('topic summarization', () => chatManager.attemptTopicSummarizationIfNeeded({ agentId, topicId }));
        }
        run('flowlock', () => getFlowlock()?.handleFinalizedMessage({
            type: failed ? 'error' : 'end', messageId, context, content, error,
            finishReason: phase === 'retracted' ? 'cancelled' : finishReason,
        }));
        // 撤回的回复当作没发生过，不通知。
        if (phase !== 'cancelled' && phase !== 'retracted' && finishReason !== 'cancelled') {
            const selected = getSelectedItem();
            run('notification', () => notify({
                api, status: failed ? 'failed' : 'completed', messageId, context, content, error,
                isActiveTopic: selected?.id === agentId && getTopicId() === topicId,
                selectedItem: selected,
            }));
        }
        run('context pressure', () => {
            reportUsage(messageId, context, usage);
            return getPressure()?.refresh();
        });
    }

    const unsubscribe = api.onChatCoreFinished?.(onFinished);
    return {
        onLive,
        dispose() {
            unsubscribe?.();
            live.clear();
        },
    };
}
