import { createTopicAdmissionQueueView } from './topicAdmissionQueueView.js';
import { compactForCore, createCorePrepareResponder } from '../chat/coreReplyRequest.js';
import { createMainChatPreview } from './mainChatPreview.js';
import { createChatCoreClient } from './chatCoreClient.js';
import { createChatCoreStatus, describeCoreNotice, showCorePause } from './chatCoreStatus.js';
import { createChatCoreFinishEffects } from './chatCoreFinishEffects.js';
import { isSideChatChildTopicId } from '../chat/sideChatSessionService.js';
import { describeGuestAgent } from '../chatManager.js';

export function mountMainChatCore({
    chatInputCard, chatAPI, currentChatScope, currentSelectedItemRef,
    currentTopicIdRef, uiHelperFunctions, chatManager, chatMessagesDiv,
    ownedRendererSubscriptions, messageInput, messageRenderer, mainHistoryRef,
    mainChatSendOwner, streamManager, mainChatDraftOwner, chatRepository,
    composerContextPressureController,
}) {
    const admissionQueueView = createTopicAdmissionQueueView({
        parent: chatInputCard,
        before: chatInputCard.firstChild,
        api: chatAPI,
        getScope: currentChatScope,
        notify: (message, type) => uiHelperFunctions.showToastNotification(message, type),
    });
    const syncAdmissionHistory = async (scope, syncOptions = undefined) => {
        const selected = currentSelectedItemRef.get();
        if (selected?.id === scope.itemId && selected.type === scope.itemType
            && currentTopicIdRef.get() === scope.topicId) {
            await chatManager.syncHistoryFromFile(scope.itemId, scope.itemType, scope.topicId, syncOptions);
        }
    };
    // 核心进程不在运行时：输入框上方写明现状，发送先拦下、草稿不动；恢复后这一行自行撤掉。
    const chatCoreStatus = createChatCoreStatus({
        api: chatAPI,
        onChange: state => {
            const notice = describeCoreNotice(state);
            admissionQueueView.setNotice(notice && { ...notice, onAction: () => chatCoreStatus.retry() });
            showCorePause(chatMessagesDiv, Boolean(notice)); // 还在回复中的气泡停在原处
        },
    });
    chatManager.setSendGate(chatCoreStatus.sendRefusal);
    ownedRendererSubscriptions.add(chatCoreStatus);
    const getSessionAgents = () => window.itemListManager?.getLoadedItems?.() ?? [];
    // 聊天核心：单聊与群聊的排队、请求、收流与保存都在 Rust；这里订阅视图，核心要先压缩单聊上下文时由这里压缩。
    const preview = createMainChatPreview({
        root: chatMessagesDiv, input: messageInput, manager: chatManager,
        render: message => messageRenderer.renderMessage(message, false),
        selected: currentSelectedItemRef.get, history: mainHistoryRef.get,
        showRows: entries => {
            const scope = currentChatScope();
            if (scope) admissionQueueView.setCore(scope, entries);
        },
        update: () => mainChatSendOwner.update(),
        command: (name, body) => chatAPI.chatCoreCommand(name, body),
    });
    chatManager.setPreview(preview);
    const chatCoreClient = createChatCoreClient({
        preview,
        api: chatAPI,
        getScope: currentChatScope,
        describe: (scope, speaker) => {
            // 群聊的发言成员：名字与头像取成员自己的配置
            if (speaker && scope?.itemType === 'group') return window.GroupRenderer?.describeMember?.(speaker) || null;
            if (speaker && scope?.itemType === 'agent' && speaker !== scope.itemId) {
                const guest = getSessionAgents().find(item => item?.type === 'agent' && item.id === speaker);
                return guest ? describeGuestAgent(guest) : null;
            }
            const selected = currentSelectedItemRef.get();
            const config = selected?.config || selected || {};
            return {
                name: config.name || selected?.name,
                avatarUrl: config.avatarUrl || selected?.avatarUrl,
                avatarColor: config.avatarCalculatedColor || config.avatarColor,
            };
        },
        stream: streamManager,
        history: {
            sync: scope => syncAdmissionHistory(scope),
            confirm: (scope, message) => chatManager.confirmOptimisticSend(scope, message),
            shows: (scope, change) => chatManager.showsHistoryChange(scope, change),
            reconcile: entries => chatManager.reconcileOptimisticSends(entries),
            // 刚选中的话题：历史首批上屏后才接回复气泡
            ready: () => chatManager.whenHistoryAttachable(),
            remove: id => messageRenderer.removeMessageById(id, false),
            // 核心按标识删掉的消息（群聊重做换下的那一条）：在前台就地拿掉，不在前台的下次进入时读到的已是新历史
            drop(scope, ids) {
                const now = currentChatScope();
                if (now?.itemId === scope.itemId && now.itemType === scope.itemType && now.topicId === scope.topicId) {
                    for (const id of ids) messageRenderer.removeMessageById(id, false);
                }
                return true;
            },
        },
        queue: { set: (scope, entries) => preview.setRows(entries) },
        returned: { restore: preview.restore, flush: mainChatDraftOwner.saveChanges },
        // 辅助对话的子话题不在话题列表里，它的回复不点亮列表上的活动标记
        onActivity: event => {
            if (!isSideChatChildTopicId(event.context?.topicId)) window.itemListManager?.consumeStreamActivityEvent?.(event);
        },
        onChange: () => mainChatSendOwner.update(),
        onRound: (scope, round) => window.GroupRenderer?.showRound?.(scope, round),
    });
    // 回复结束后窗口只刷新显示：表情、话题条数与上下文读数。命名、通知、心流锁在主进程。
    const chatCoreFinishEffects = createChatCoreFinishEffects({
        api: chatAPI, repository: chatRepository,
        getSelectedItem: currentSelectedItemRef.get, setSelectedItem: currentSelectedItemRef.set,
        getTopicId: currentTopicIdRef.get,
        getTopicList: () => window.topicListManager,
        getPressure: () => composerContextPressureController,
    });
    ownedRendererSubscriptions.add(chatCoreFinishEffects);
    chatCoreClient.onTurn(chatCoreFinishEffects.onLive);
    // 请求体由核心自己组装；它判断上下文放不下时让窗口先压缩，话题不在前台也照常进行。
    const answerCorePrepare = createCorePrepareResponder({
        api: chatAPI,
        reportError: (label, error) => console.error(label, error),
        prepare: request => compactForCore({ request, api: chatAPI, compact: chatManager.compactForCoreReply }),
    });
    const stopCorePrepare = chatAPI.onChatCorePrepare(answerCorePrepare);
    // 刷新窗口前核心已经在等的压缩，这里接着做。
    chatAPI.chatCoreWaiting().then(requests => requests?.forEach?.(answerCorePrepare))
        .catch(error => console.error('[ChatCore] waiting requests', error));
    const stopAdmissionAdvance = () => { stopCorePrepare?.(); chatCoreClient.dispose(); };
    chatCoreClient.watch();
    const followSelection = () => {
        admissionQueueView.selectionChanged();
        chatCoreClient.watch();
    };
    // 选中话题的那一刻就换订阅，不等历史渲染完：几百条消息的话题要好几秒，进行中的回复不该等那么久才出现。
    const stopAdmissionIntent = chatManager.onSelectionIntent(followSelection);
    const stopAdmissionSelection = chatManager.onSelectionChange(followSelection);
    ownedRendererSubscriptions.add({
        dispose() {
            stopAdmissionIntent();
            stopAdmissionSelection();
            stopAdmissionAdvance();
            admissionQueueView.dispose();
        },
    });
    return chatCoreClient;
}
