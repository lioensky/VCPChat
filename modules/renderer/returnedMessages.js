/**
 * 停止、撤回时没进聊天记录的用户消息由主进程记账，这里放回各自话题的输入框或草稿再签收。
 * 没签收的不会丢：窗口刷新、应用重启后重新领取。
 */
export function createReturnedMessageReceiver({ api, restore, flush, removeBubbles = () => {}, reportError = console.error }) {
    const restored = new Set(); // 签收没送到时主进程会再发一次，本文档内不重复放回
    let disposed = false;

    const receive = async messages => {
        if (disposed || !messages?.length) return;
        const topics = new Map();
        for (const { entryId, scope, message, replyId } of messages) {
            if (restored.has(entryId)) continue;
            if (replyId) removeBubbles(scope, [replyId, message.id]);
            const key = JSON.stringify([scope.itemType, scope.itemId, scope.topicId]);
            if (!topics.has(key)) topics.set(key, { scope, ids: [], messages: [] });
            topics.get(key).ids.push(entryId);
            topics.get(key).messages.push(message);
        }
        for (const topic of topics.values()) {
            restore(topic.messages, topic.scope);
            for (const id of topic.ids) restored.add(id);
        }
        flush(); // 草稿先送到主进程，再签收
        const receipt = await api.topicAdmissionConfirmReturned(messages.map(entry => entry.entryId));
        if (!receipt?.success) throw new Error(receipt?.error || receipt?.code || '签收失败');
    };
    const handle = messages => receive(messages).catch(error => reportError('[Admission] returned messages', error));
    const unsubscribe = api.onTopicAdmissionReturned(handle);
    return {
        async refresh() {
            const result = await api.topicAdmissionListReturned();
            if (!result?.success) throw new Error(result?.error || '无法读取交还的消息');
            await receive(result.messages);
        },
        dispose() {
            disposed = true;
            unsubscribe?.();
        },
    };
}
