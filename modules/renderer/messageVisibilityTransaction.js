import { currentAttachmentScope } from './messageInteraction.js';

/**
 * 显隐事务只拥有本次修改的字段，不覆盖其他窗口提交的无关内容。
 * 正文和结构化工具分段作为一组校验，附件单独校验。
 */
export function createMessageVisibilityTransaction({ getReferences, isDisposed, refreshSignature, updateMessageUI }) {
    const pending = new Map();

    function transactionKey(scope, messageId) {
        return JSON.stringify([scope.itemType, scope.itemId, scope.topicId, messageId]);
    }

    function isPending(messageId, single = false) {
        const state = pending.get(transactionKey(currentAttachmentScope(getReferences()), messageId));
        return Boolean(state && (!single || !state.single));
    }

    async function commit({ messageItem, previousMessage, updatedMessage, category, project, successText }) {
        const refs = getReferences();
        const scope = currentAttachmentScope(refs);
        const messageId = previousMessage.id;
        const key = transactionKey(scope, messageId);
        const history = refs.currentChatHistoryRef;
        const authority = refs.historyMutationAuthority;
        const current = () => !isDisposed() && refs === getReferences()
            && transactionKey(currentAttachmentScope(refs), messageId) === key;
        const notify = (text, type) => refs.uiHelper?.showToastNotification?.(text, type);

        const single = category === 'tool-result-hide' || category === 'tool-result-show';
        const active = pending.get(key);
        if (active && (!single || !active.single)) return { success: false, reason: 'message-busy' };
        const entries = history.get();
        const index = entries.findIndex(entry => entry?.id === messageId);
        if (index < 0 || entries[index] !== previousMessage) {
            return { success: false, reason: 'message-changed' };
        }

        const fields = ['content', 'assistantSegments', 'attachments']
            .filter(field => previousMessage[field] !== updatedMessage[field]);
        // 连续单卡操作立即投影；历史事务权威按会话串行调用 patchLatest。
        // 只允许接续当前乐观版本，不把外部编辑合并进尚未完成的写入。
        if (active && ['content', 'assistantSegments'].some(field =>
            JSON.stringify(previousMessage[field]) !== JSON.stringify(active.optimistic[field]))) {
            return { success: false, reason: 'message-changed' };
        }
        const state = active || { single, durable: previousMessage, revision: 0 };
        const revision = ++state.revision;
        state.optimistic = updatedMessage;
        const isLatest = () => pending.get(key) === state && state.revision === revision;
        const after = new Map(fields.map(field => [field, JSON.stringify(updatedMessage[field])]));

        function patchLatest(latest) {
            const position = latest.findIndex(entry => entry?.id === messageId);
            if (position < 0) throw new Error('消息已删除，请刷新');
            const entry = latest[position];
            const patched = { ...entry };
            for (const field of fields) {
                const value = JSON.stringify(entry[field]);
                if (value !== JSON.stringify(state.durable[field]) && value !== after.get(field)) {
                    throw new Error(field === 'attachments' ? '消息附件已变化，请重新操作' : '消息内容已变化，请重新操作');
                }
                patched[field] = updatedMessage[field];
            }
            const result = latest.slice();
            result[position] = patched;
            return result;
        }

        pending.set(key, state);
        try {
            const next = entries.slice();
            next[index] = updatedMessage;
            history.set(next);
            messageItem._vcpMessageModel = updatedMessage;
            refreshSignature(messageId, updatedMessage);
            project();

            if (scope.itemId && scope.topicId && typeof authority?.mutate === 'function') {
                const saving = Promise.resolve(authority.mutate({ ...scope, category }, patchLatest));
                authority.track?.(scope, saving);
                await saving;
            }
            state.durable = updatedMessage;
            if (current() && isLatest()) notify(successText, 'success');
        } catch (error) {
            if (current() && isLatest()) {
                const latest = history.get();
                const position = latest.findIndex(entry => entry?.id === messageId);
                const live = latest[position];
                // 不能把异步操作之前的整条消息覆盖回去。
                if (live && fields.every(field => JSON.stringify(live[field]) === after.get(field))) {
                    const restored = { ...live };
                    for (const field of fields) {
                        if (Object.hasOwn(state.durable, field)) restored[field] = state.durable[field];
                        else delete restored[field];
                    }
                    const rollback = latest.slice();
                    rollback[position] = restored;
                    history.set(rollback);
                    refreshSignature(messageId, restored);
                    if (messageItem.isConnected) {
                        messageItem._vcpMessageModel = restored;
                        try {
                            await updateMessageUI(messageId, restored);
                        } catch (renderError) {
                            console.warn('[Visibility] rollback projection failed:', renderError);
                        }
                    }
                }
                if (current()) notify(`保存显隐状态失败：${error.message}`, 'error');
            }
            return { success: false, error: error.message };
        } finally {
            if (isLatest()) pending.delete(key);
        }
        return { success: true };
    }

    return { commit, isPending };
}