/**
 * 让 hostedStreamFeed 同时服务单聊和群聊：群聊发言的正文由群聊宿主（Groupmodules/groupStreamHost.js）给出，
 * 订阅、确认和退订要走它自己的通道。其余原样转给 chatAPI。
 */
export function createGroupStreamSource(chatAPI) {
    if (!chatAPI?.subscribeGroupStream) return chatAPI;
    const groupMessages = new Set();
    const isGroup = subscriptionId => String(subscriptionId).startsWith('group:');
    return Object.freeze({
        onVCPStreamEvent: callback => chatAPI.onVCPStreamEvent(event => {
            if (event?.hosted && event.context?.groupId) {
                if (event.type === 'start') groupMessages.add(event.messageId);
                else if (event.type === 'end' || event.type === 'error') groupMessages.delete(event.messageId);
            }
            callback(event);
        }),
        onChatStreamPacket(callback) {
            const releases = [chatAPI.onChatStreamPacket?.(callback), chatAPI.onGroupStreamPacket(callback)];
            return () => { for (const release of releases) release?.(); };
        },
        subscribeChatStream: id => (groupMessages.has(id) ? chatAPI.subscribeGroupStream(id) : chatAPI.subscribeChatStream(id)),
        unsubscribeChatStream: id => (isGroup(id) ? chatAPI.unsubscribeGroupStream(id) : chatAPI.unsubscribeChatStream(id)),
        ackChatStream: message => (isGroup(message.subscriptionId) ? chatAPI.ackGroupStream(message) : chatAPI.ackChatStream(message)),
    });
}
