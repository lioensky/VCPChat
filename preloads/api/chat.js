'use strict';

// 单聊：话题、聊天记录、发送与流式事件、附件（粘贴/拖拽/选择）、聊天记录文件监听。
// 主进程：modules/ipc/chatHandlers.js、main.js（export-topic-as-markdown、watcher:*）、modules/ipc/musicHandlers.js（add-file-to-input）
const { invoke, on, send, custom } = require('../core/define');

// 应用级宿主（modules/services/chatStreamHost.js）接管的运行，由主进程提交终稿并收尾一次。
// 页面照旧调用这几个接口：先问宿主要回执，不归它的（null）才走原通道；归它但已过期的会得到明确拒绝。开关关闭时直接走原通道。
const hostStates = new WeakMap(); // ipcRenderer → true/false，询问期间是 Promise
// 每份文档一个标识，随占用相关的调用带给主进程：换文档后才到的旧调用据此拒绝。
const documents = new WeakMap();
const documentOf = ipcRenderer => {
    if (!documents.has(ipcRenderer)) documents.set(ipcRenderer, `${Date.now()}-${Math.random()}`);
    return documents.get(ipcRenderer);
};
const owned = entry => custom(entry.kind, entry.channel, context => entry.build({ ...context, ipcRenderer: {
    invoke: (...args) => context.ipcRenderer.invoke(...args, documentOf(context.ipcRenderer)),
} }));
const advanceSubscription = custom('subscription', 'topic-admission:advance', ({ ipcRenderer }) => callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('topic-admission:advance', listener);
    // 主窗口此时已能接收流事件和推进请求：先接着推进旧文档没发出的，再由宿主把未完的运行接回来。
    if (!hostStates.has(ipcRenderer) && ipcRenderer.invoke) {
        void ipcRenderer.invoke('topic-admission:ready', documentOf(ipcRenderer)).catch(() => {});
        hostStates.set(ipcRenderer, ipcRenderer.invoke('chat-stream-host:attach', documentOf(ipcRenderer))
            .catch(() => false).then(enabled => { hostStates.set(ipcRenderer, enabled); return enabled; }));
    }
    return () => ipcRenderer.removeListener('topic-admission:advance', listener);
});
const hostFirst = (action, entry) => custom(entry.kind, entry.channel, context => {
    const { ipcRenderer } = context;
    const original = owned(entry).build(context);
    return (...args) => {
        const state = hostStates.get(ipcRenderer);
        if (!state) return original(...args);
        return (async () => ((await state)
            && await ipcRenderer.invoke('chat-stream-host:receipt', action, args[0], args[1], documentOf(ipcRenderer))) || original(...args))();
    };
});

module.exports = {
    handlers: ['modules/ipc/chatHandlers.js', 'modules/ipc/topicLibraryHandlers.js', 'main.js'],
    roles: ['chat'],
    api: {
        // 话题
        openTopicLibrary: send('open-topic-library', 'scope', 'sortPreferences'),
        openScholar: send('open-scholar'),
        updateTopicLibrarySort: send('topic-library:sort-source-changed', 'sortPreferences'),
        getTopicActivityTimes: invoke('get-topic-activity-times', 'itemId', 'topicIds'),
        onTopicActivityChanged: on('topic-activity-changed'),
        onAgentTopicsChanged: on('agent-topics-changed'),
        onTopicLibraryOwnerChanged: on('topic-library:owner-changed'),
        getTopicLibraryClassificationActivity: invoke('topic-library:classification-activity'),
        assignTopicLibraryCategory: invoke('topic-library:main-assign-category', 'request'),
        getAgentTopics: invoke('get-agent-topics', 'agentId'),
        createNewTopicForAgent: invoke('create-new-topic-for-agent', 'agentId', 'topicName', 'isBranch'),
        saveAgentTopicTitle: invoke('save-agent-topic-title', 'agentId', 'topicId', 'newTitle', 'options'),
        regenerateAgentTopicTitle: invoke('regenerate-agent-topic-title', 'agentId', 'topicId'),
        saveAgentTopicMarker: invoke('save-agent-topic-marker', 'agentId', 'topicId', 'marker'),
        getTopicMarkerSettings: invoke('get-topic-marker-settings'),
        saveTopicMarkerSettings: invoke('save-topic-marker-settings', 'settings'),
        onTopicMarkerSettingsUpdated: on('topic-marker-settings-updated'),
        deleteTopic: invoke('delete-topic', 'agentId', 'topicId'),
        setTopicUnread: invoke('set-topic-unread', 'agentId', 'topicId', 'unread'),
        clearAgentAutoUnread: invoke('clear-agent-auto-unread', 'agentId'),
        getUnreadTopicCounts: invoke('get-unread-topic-counts'),
        saveTopicOrder: invoke('save-topic-order', 'agentId', 'orderedTopicIds'),
        searchTopicsByContent: invoke('search-topics-by-content', 'itemId', 'itemType', 'searchTerm'),
        exportTopicAsMarkdown: invoke('export-topic-as-markdown', 'exportData'),

        // 聊天记录
        getChatHistory: invoke('get-chat-history', 'agentId', 'topicId'),
        getTopicOutline: invoke('get-topic-outline', 'ownerId', 'topicId', 'mode'),
        saveChatHistory: invoke('save-chat-history', 'agentId', 'topicId', 'history', 'options'),
        getOriginalMessageContent: invoke('get-original-message-content', 'itemId', 'itemType', 'topicId', 'messageId'),
        onHistoryFileUpdated: on('history-file-updated'),

        // 聊天记录文件监听：watcherBegin 取得租约，start/stop 携带租约令牌；令牌缺省为 null
        watcherBegin: invoke('watcher:begin'),
        watcherStart: invoke('watcher:start', (filePath, agentId, topicId, leaseToken = null) => [filePath, agentId, topicId, leaseToken]).roles('chat', 'utility'),
        watcherStop: invoke('watcher:stop', (leaseToken = null) => [leaseToken]).roles('chat', 'utility'),

        // 中央消息入场与暂挂队列
        topicAdmissionList: invoke('topic-admission:list', 'scope'),
        topicAdmissionSubmit: invoke('topic-admission:submit', 'request'),
        topicAdmissionPersistAssistant: hostFirst('persist', invoke('topic-admission:persist-assistant', 'scope', 'message')),
        // 本次运行里哪些入口的回复归应用级宿主：{ main, side, assistant, voice }
        getChatStreamHosts: invoke('chat-stream-host:entries'),
        // 只对归宿主的回复有效；返回 null 时由调用方按原方式停止后删除
        retractStreamReply: owned(invoke('chat-stream-host:retract', 'scope', 'token', 'messages')),
        // 用户删掉一条没存上的回复：宿主不再补存；返回 null 表示不归宿主
        discardStreamReply: owned(invoke('chat-stream-host:discard', 'scope', 'token', 'messageId')),
        topicAdmissionCancelPending: invoke('topic-admission:cancel-pending', 'scope'),
        topicAdmissionWithdraw: invoke('topic-admission:withdraw', 'scope', 'entryId'),
        topicAdmissionListReturned: invoke('topic-admission:list-returned'),
        topicAdmissionConfirmReturned: invoke('topic-admission:confirm-returned', 'entryIds'),
        topicAdmissionResume: invoke('topic-admission:resume', 'scope'),
        topicAdmissionReconcile: invoke('topic-admission:reconcile', 'scope', 'entryId'),
        topicAdmissionAcquire: owned(invoke('topic-admission:acquire', 'scope', 'token')),
        topicAdmissionRelease: hostFirst('release', invoke('topic-admission:release', 'scope', 'token', 'outcome')),
        topicAdmissionRelay: hostFirst('relay', invoke('topic-admission:relay', 'scope', 'token', 'outcome')),
        topicAdmissionCancelRelay: invoke('topic-admission:cancel-relay', 'scope', 'token'),
        topicAdmissionAck: owned(invoke('topic-admission:ack', 'token', 'error')),
        topicAdmissionFail: owned(invoke('topic-admission:fail', 'scope', 'token', 'error')),
        topicAdmissionUncertain: hostFirst('uncertain', invoke('topic-admission:uncertain', 'scope', 'token', 'error')),
        onTopicAdmissionChanged: on('topic-admission:changed'),
        onTopicAdmissionReturned: on('topic-admission:returned'),
        onTopicAdmissionCommitted: on('topic-admission:committed'),
        onTopicAdmissionAdvance: advanceSubscription,

        // 发送与流式响应
        sendToVCP: owned(invoke('send-to-vcp', 'vcpUrl', 'vcpApiKey', 'messages', 'modelConfig', 'messageId', 'isGroupCall', 'context')),
        onVCPStreamEvent: custom('subscription', 'vcp-stream-event', ({ ipcRenderer }) => callback => {
            const listener = (_event, packet) => {
                if (packet?.type !== 'stream-batch') return callback(packet);
                const { chunks, decision, ...header } = packet;
                for (let i = 0; i < chunks.length; i++) callback({ ...header, type: 'data', chunk: chunks[i],
                    ...(decision && i === chunks.length - 1 ? { decision } : {}) });
            };
            ipcRenderer.on('vcp-stream-event', listener);
            return () => ipcRenderer.removeListener('vcp-stream-event', listener);
        }),
        // 归应用级宿主的运行：按需订阅正文（modules/renderer/hostedStreamFeed.js）或状态（chatRunObserver.js）。
        // target 是消息 ID 或话题；level 1 状态、2 尾部、3 实时（默认）。没有活动运行或无权查看时返回 null
        subscribeChatStream: invoke('chat-stream:subscribe', 'target', 'level'),
        unsubscribeChatStream: send('chat-stream:unsubscribe', 'subscriptionId'),
        leaveChatStream: send('chat-stream:leave', 'scope', 'discarded'), // 侧聊标签关闭，之后由主进程收尾；给出消息 ID 时只是放弃这几条没存上的
        ackChatStream: send('chat-stream:ack', 'message'),
        onChatStreamPacket: on('chat-stream:packet'),
        onVCPStreamChunk: on('vcp-stream-chunk'),
        interruptVcpRequest: invoke('interrupt-vcp-request', 'data'),
        setToolLoopCompressionReady: invoke('tool-loop:compression-ready', 'messageId', 'needed'),

        // 附件与按话题草稿
        handleFilePaste: invoke('handle-file-paste', 'agentId', 'topicId', 'fileData'),
        handleTextPasteAsFile: invoke('handle-text-paste-as-file', 'agentId', 'topicId', 'textContent'),
        handleFileDrop: invoke('handle-file-drop', 'agentId', 'topicId', 'droppedFilesData').roles('chat', 'desktop'),
        selectFilesToSend: invoke('select-files-to-send', (agentId, topicId, options) => (
            options === undefined ? [agentId, topicId] : [agentId, topicId, options]
        )),
        resolveSourceLinks: invoke('resolve-source-links', (agentId, topicId, paths, options = {}) => [agentId, topicId, paths, options]),
        onAddFileToInput: on('add-file-to-input'),
        takeComposerDrafts: invoke('composer-drafts:take'),
        patchComposerDrafts: send('composer-drafts:patch', 'patch'),
    },
};