import { createChatHistoryPersistence } from './modules/chat/chatHistoryPersistence.js';
import { createChatHistoryMutationAuthority } from './modules/chat/chatHistoryMutationAuthority.js';
import { createSurfaceConversation } from './modules/chat/surfaceConversation.js';
import { createStreamTransientHistory } from './modules/chat/streamTransientHistory.js';
import { createMessageRenderer } from './modules/messageRenderer.js';
import { applyUserMessageLayoutState } from './modules/renderer/domBuilder.js';
import { createStreamProjection } from './modules/renderer/streamManager.js';
import { createMainChatEventBridge } from './modules/renderer/mainChatEventBridge.js';
import { createOwnedPreloadSubscription } from './modules/renderer/ownedPreloadSubscription.js';
import { createTopicSelectionReadiness } from './modules/renderer/topicSelectionReadiness.js';
import { createTtsSurfaceOwner } from './modules/renderer/ttsSurfaceOwner.js';
import { createMainChatAuxiliaryEventOwner } from './modules/renderer/mainChatAuxiliaryEventOwner.js';
import { createMainChatFlowlockOwner } from './modules/renderer/mainChatFlowlockOwner.js';
import { createForwardMessageOwner } from './modules/renderer/forwardMessageOwner.js';
import { createMainChatSettingsOwner } from './modules/renderer/mainChatSettingsOwner.js';
import { createDomListenerOwner } from './modules/renderer/domListenerOwner.js';
import { createMainChatThemeOwner } from './modules/renderer/mainChatThemeOwner.js';
import { createMainChatSettingsPresentationOwner } from './modules/renderer/mainChatSettingsPresentationOwner.js';
import { createMainChatAttachmentOwner } from './modules/renderer/mainChatAttachmentOwner.js';
import { createMainChatDraftOwner } from './modules/renderer/mainChatDraftOwner.js';
import {
    mountAttachmentSortable,
    ensureAttachmentClientEditUid,
    seedAndReconcileMessageAttachments,
    toMessageAttachment,
    toComposerAttachment,
    cloneAttachmentForCopy,
} from './modules/renderer/attachmentSortable.js';
import { getSharedAttachmentTransferCoordinator } from './modules/renderer/attachmentTransferCoordinator.js';
import { mountInputOptimization } from './modules/renderer/inputOptimization.js';
import { mountComposerContextPressure } from './modules/renderer/composerContextPressure.js';
import { createMainChatSendOwner } from './modules/renderer/mainChatSendOwner.js';
import { createTopicAdmissionQueueView } from './modules/renderer/topicAdmissionQueueView.js';
import { createReturnedMessageReceiver } from './modules/renderer/returnedMessages.js';
import { prepareTopicAdmissionSingleChat } from './modules/chat/topicAdmissionSingleChat.js';
import { createConversationTurnNavigator } from './modules/ui-system/conversation-turn-navigator.js';
import { createChatBackToBottom } from './modules/ui-system/chat-back-to-bottom.js';
import { createChatComposerInset } from './modules/ui-system/chat-composer-inset.js';
import { initWorkspaceSidePane } from './modules/renderer/sidePaneWiring.js';
import { registerComposerCommands } from './modules/renderer/composerCommands.js';

const streamManager = createStreamProjection({
    onFrameActivityChanged: () => mainChatSendOwner.updateFrameActivity(),
});
const messageRenderer = createMessageRenderer({
    streamManager,
    renderHtmlCacheMaxEntries: 2500,
    renderHtmlCacheMaxBytes: 64 * 1024 * 1024,
});
import { chatManager } from './modules/chatManager.js';

window.VCPLifecycleInspector?.setStreamDiagnosticsProvider?.(() => streamManager.getDiagnostics());

// --- Globals ---
const mainChatSettingsOwner = createMainChatSettingsOwner({ initial: {
    sidebarWidth: 260,
    showHomeVisualBrand: true,
    showHomeVisualTagline: true,
    homeVisualTagline: '语义级打穿 AI、UI/UX、APP 与人类想象力的边界',
    appearanceProfile: {
        density: 'comfortable',
        radius: 'small',
        typography: 'system',
        fontScale: 'normal',
        contentWidth: 'full',
        sidebarRowHeight: 46,
        sidebarAvatarSize: 32,
        customRadius: 10,
        surface: 'translucent'
    },
    enableMiddleClickQuickAction: false,
    middleClickQuickAction: '',
    enableMiddleClickAdvanced: false,
    middleClickAdvancedDelay: 1000,
    notificationsSidebarWidth: 300,
    userName: '用户', // Default username
    doNotDisturbLogMode: false, // 勿扰模式状态（已废弃，保留兼容性）
    filterEnabled: false, // 过滤总开关状态
    filterRules: [], // 过滤规则列表
    toolAutoApprovalEnabled: false, // 工具调用默认允许总开关
    toolAutoApprovalRules: [], // 工具调用默认允许规则列表
    enableRegenerateConfirmation: true, // 重新回复确认机制开关
    flowlockContinueDelay: 5, // 心流锁续写延迟（秒）
    enableThoughtChainInjection: false, // 元思考注入上下文开关
    enableDesktopTaskNotification: false, // 后台完成单聊回复时发送系统桌面通知
    fileKey: '',
    enableWideChatLayout: false,
    chatHeaderStyle: 'classic',
    chatPresentationMode: 'bubble',
    chatBubbleMaxWidthDefault: 82,
    chatBubbleMaxWidthNotifications: 90,
    chatBubbleMaxWidthNarrow: 85,
    chatBubbleMaxWidthWideDefault: 92,
    chatBubbleMaxWidthWideNotifications: 96,
    chatBubbleMaxWidthWideNarrow: 92,
    chatFontPreset: 'system',
    chatFontCustom: '',
    chatCodeFontPreset: 'consolas',
    chatCodeFontCustom: '',
    chatDiaryFontPreset: 'serif',
    chatDiaryFontCustom: '',
    chatToolFontPreset: 'system',
    chatToolFontCustom: '',
    enableUserChatBubbleUi: true,
    showUserMetaInChatBubbleUi: true,
    enableTurnNavigator: true,
    voiceMode: 'local',
    voiceInputMode: 'windows_voice_typing',
    voiceInputShortcut: 'F7',
    voiceLocalSettings: {
        sovitsUrl: '',
        sovitsKey: ''
    },
    voiceNetworkSettings: {
        providerUrl: 'https://www.dmxapi.cn/v1',
        providerKey: ''
    }
}, publish: () => composerContextPressureController?.refresh?.() });
const initialSelectedItem = {
    id: null, // Can be agentId or groupId
    type: null, // 'agent' or 'group'
    name: null,
    avatarUrl: null,
    config: null // Store full config object for the selected item
};
const mainChatStateAuthority = createMainChatStateAuthority(
    { selectedItem: initialSelectedItem, topicId: null, history: [] },
    {
        onHistoryChange: bumpConversationHistory,
        onSelectionChange: () => composerContextPressureController?.refresh?.(),
    }
);
const currentSelectedItemRef = mainChatStateAuthority.selectedItemRef;
const currentTopicIdRef = mainChatStateAuthority.topicIdRef;
const mainHistoryRef = mainChatStateAuthority.historyRef;
const topicSelectionReadiness = createTopicSelectionReadiness();
const chatAPI = window.chatAPI || window.electronAPI;
const STARTUP_SETTINGS_TIMEOUT_MS = 15_000;

// Plugin-facing state is read-only; mutation authority remains here.
Object.defineProperty(window, 'VCPMainChatState', {
    value: Object.freeze(mainChatStateAuthority.consumer),
    writable: false,
    configurable: false,
});
const getGlobalSettings = () => mainChatSettingsOwner.get();

// --- Main-window composition bindings ---
const {
    itemListUl, currentChatNameH3, chatMessagesDiv, messageInput, sendMessageBtn,
    attachFileBtn, emoticonTriggerBtn, quickNewTopicBtn, attachmentPreviewArea,
    chatInputCard, globalSettingsBtn, itemSettingsContainerTitle,
    selectedItemNameForSettingsSpan, agentSettingsContainer, agentSettingsForm,
    editingAgentIdInput, agentNameInput, agentAvatarInput, agentAvatarPreview,
    agentSystemPromptTextarea, agentModelInput, agentTemperatureInput,
    agentContextTokenLimitInput, agentMaxOutputTokensInput, groupSettingsContainer,
    selectItemPromptForSettings, deleteItemBtn, currentItemActionBtn,
    clearCurrentChatBtn, toggleNotificationsBtn, notificationsSidebar,
    vcpLogConnectionStatusDiv, notificationsListUl, sidebarTabButtons,
    sidebarTabContents, tabContentTopics, tabContentSettings, topicSearchInput,
    leftSidebar, rightNotificationsSidebar, resizerLeft, resizerRight,
    agentSearchInput, toggleAssistantBtn, toggleSidebarModeBtn, openModelSelectBtn,
    vcpSidePane, sidePaneTabs, sidePaneContentContainer,
    toggleSidePaneChatBtn, closeSidePaneBtn, addSidePaneChatBtn,
} = createMainChatDomBindings(document);
// 模态框及其内部元素现在延迟加载，不再在顶层缓存引用
let globalSettingsForm = null;
let userAvatarInput = null;
let userAvatarPreview = null;
console.log('[Renderer EARLY CHECK] selectItemPromptForSettings element:', selectItemPromptForSettings); // 添加日志
function isContextForCurrentChat(context) {
    const currentSelectedItem = currentSelectedItemRef.get();
    const currentTopicId = currentTopicIdRef.get();
    if (!context || !currentSelectedItem?.id || !currentTopicId) return false;
    const contextItemId = context.groupId || context.agentId;
    return contextItemId === currentSelectedItem.id && context.topicId === currentTopicId;
}

// Cropped file state is now managed within modules/ui-helpers.js
let inviteAgentButtonsContainerElement; // 新增：邀请发言按钮容器的引用

// Assistant settings elements
// 模态框内部元素延迟加载
let assistantAgentContainer = null;
let assistantAgentSelect = null;

// Model selection elements
let modelSelectModal = null;
let modelList = null;
let modelSearchInput = null;
let refreshModelsBtn = null;
let workspaceSidePaneController = null; // 话题删除时丢弃它的侧栏标签

// UI Helper functions to be passed to modules
// The main uiHelperFunctions object is now defined in modules/ui-helpers.js
// We can reference it directly from the window object.
const uiHelperFunctions = window.uiHelperFunctions;


import searchManager from './modules/searchManager.js';
import * as interruptHandler from './modules/interruptHandler.js';
import { StartupThemeGate, loadSettingsWithTimeout } from './modules/ui-system/startup-theme-gate.js';
 
import { setupEventListeners } from './modules/event-listeners.js';
import { createChatContext } from './modules/chat/chatContext.js';
import { createChatRepository } from './modules/chat/chatRepository.js';
import { createMainChatComposition } from './modules/renderer/mainChatComposition.js';
import { createMainChatDomBindings } from './modules/renderer/mainChatDomBindings.js';
import { createMainChatStateAuthority } from './modules/chat/mainChatStateAuthority.js';
import {
    bumpConversationHistory,
    followConversationSelection,
    watchConversationCurrent,
} from './modules/ui-system/sources/conversation-current.js';
import { createNonStreamingEventConsumer } from './modules/renderer/nonStreamingEventConsumer.js';
import { createChatPresentationState } from './modules/chat/chatPresentationState.js';

const ttsSurfaceOwner = createTtsSurfaceOwner({
    subscribePlay: callback => chatAPI.onPlayTtsAudio(callback),
    subscribeStop: callback => chatAPI.onStopTtsAudio(callback),
    createAudioContext: () => new (window.AudioContext || window.webkitAudioContext)(),
    decodeBase64: value => Uint8Array.from(atob(value), character => character.charCodeAt(0)).buffer,
    updateSpeakingIndicator: (messageId, active) => uiHelperFunctions.updateSpeakingIndicator(messageId, active),
    showError: message => uiHelperFunctions.showToastNotification(message, 'error'),
});

// First production seam for the Chat Kernel migration. Legacy refs remain
// compatible while consumers move to this explicit context.
const initialChatState = mainChatStateAuthority.snapshot();
const chatContext = createChatContext({
    selectedItem: initialChatState.selectedItem,
    topicId: initialChatState.topicId,
    history: mainHistoryRef.get()
});
const chatRepository = createChatRepository(chatAPI);
const historyMutationAuthority = createChatHistoryMutationAuthority({ repository: chatRepository });
const presentationState = createChatPresentationState({ theme: document.body.classList.contains('dark-theme') ? 'dark' : 'light', activeSurface: 'main' });
let mainChatDomRenderer = null;
let mainChatSurface = null;
let mainChatAdapter = null;
let nonStreamingEventConsumer = null;
let mainChatEventBridge = null;
const activeGroupQueueScopes = new Set();
const toGroupQueueScopeKey = (groupId, topicId) => (groupId && topicId ? `${groupId}::${topicId}` : '');
const ownedRendererSubscriptions = new Set();
const mainChatDomListenerOwner = createDomListenerOwner();
const topicListDomListenerOwner = createDomListenerOwner();
let inputOptimizationController = null;
let composerContextPressureController = null;
const mainChatAttachmentOwner = createMainChatAttachmentOwner({
    getScope: () => {
        const selected = currentSelectedItemRef.get();
        return { itemId: selected?.id, itemType: selected?.type, topicId: currentTopicIdRef.get() };
    },
    addToInactiveDraft: (scope, added) => mainChatDraftOwner.updateInactiveDraft(scope, draft => ({
        ...draft, attachments: [...draft.attachments, ...added],
    })),
    renderPreview: (files, removeAttachmentAt, previewOptions = null, pendingFiles = []) => {
        if (!previewOptions?.skipDomRebuild) {
            const transferCoordinator = getSharedAttachmentTransferCoordinator();
            uiHelperFunctions.updateAttachmentPreview(files, attachmentPreviewArea, removeAttachmentAt, {
                getFiles: mainChatAttachmentOwner.get,
                pendingFiles,
                allowSingleItemDrag: true,
                mountSortable: (area) => mountAttachmentSortable({
                    container: area,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    ignoreSelector: '.file-preview-remove-btn',
                    isLocked: () => Boolean(attachFileBtn?.disabled),
                    electronAPI: chatAPI,
                    transferCoordinator,
                    transferEndpoint: {
                        endpointKey: 'main-composer',
                        surface: 'main',
                        kind: 'composer',
                        getScope: () => {
                            const selected = currentSelectedItemRef.get();
                            return {
                                itemId: selected?.id || null,
                                itemType: selected?.type || 'agent',
                                topicId: currentTopicIdRef.get() || null,
                            };
                        },
                        getAttachment: (i, uid) => mainChatAttachmentOwner.getAt(i, uid),
                        canRemoveSource: () => !attachFileBtn?.disabled,
                        removeSource: async ({ sourceIndex, sourceUid }) =>
                            mainChatAttachmentOwner.removeByUidOrIndex(sourceIndex, sourceUid),
                    },
                    onReorder: ({ fromIndex, toIndex, orderedUids }) => mainChatAttachmentOwner.reorder(
                        fromIndex,
                        toIndex,
                        { orderedUids, skipDomRebuild: true }
                    ),
                }),
                onOpenAttachment: (af, index) => {
                    const editHelper = window.VCPAttachmentEditHelper;
                    const selected = currentSelectedItemRef.get();
                    const topicId = currentTopicIdRef.get();
                    const scope = selected?.id && topicId
                        ? { itemType: selected.type || 'agent', itemId: selected.id, topicId }
                        : {};
                    const currentTheme = document.body.classList.contains('light-theme') ? 'light' : 'dark';
                    const fileType = af?.file?.type || af?._fileManagerData?.type || '';
                    const editUid = mainChatAttachmentOwner.getEditUid(af);
                    const attWithUid = editUid && !af?._clientEditUid ? { ...af, _clientEditUid: editUid } : af;
                    if (fileType.startsWith('image/')) {
                        if (editHelper?.openImageAttachment) {
                            editHelper.openImageAttachment({
                                attachment: attWithUid,
                                targetKind: 'composer',
                                attachmentIndex: index,
                                scope,
                                theme: currentTheme,
                                electronAPI: chatAPI,
                                uiHelper: uiHelperFunctions,
                            });
                        } else {
                            chatAPI?.openImageViewer?.({ src: af.localPath, title: af.originalName || af.file?.name, theme: currentTheme });
                        }
                        return;
                    }
                    const currentFiles = mainChatAttachmentOwner.get();
                    const itemHash = String(af?.hash || af?._fileManagerData?.hash || '').toLowerCase();
                    const pendingExtraCount = itemHash
                        ? currentFiles.filter(f => !(f.isLiveReference || f._fileManagerData?.isLiveReference)
                            && String(f.hash || f._fileManagerData?.hash || '').toLowerCase() === itemHash).length
                        : 1;
                    editHelper?.openFileAttachment?.({
                        attachment: attWithUid,
                        targetKind: 'composer',
                        attachmentIndex: index,
                        scope,
                        pendingExtraCount,
                        electronAPI: chatAPI,
                        uiHelper: uiHelperFunctions,
                        doc: document,
                    });
                },
            });
        }
        mainChatDraftOwner?.onAttachmentsChanged?.();
        mainChatSendOwner?.update?.();
        composerContextPressureController?.refresh?.();
    },
});
const mainChatDraftOwner = createMainChatDraftOwner({
    inputElement: messageInput,
    attachmentOwner: mainChatAttachmentOwner,
    selectedItemRef: currentSelectedItemRef,
    topicIdRef: currentTopicIdRef,
    getDefaultEmptyText: () => (chatManager?.isCanvasAutoFillActive?.() ? '{{VCPChatCanvas}}' : ''),
    autoResize: () => uiHelperFunctions?.autoResizeTextarea?.(messageInput),
    notifySendStateChanged: () => mainChatSendOwner?.update?.(),
    syncInputOptimization: () => {
        inputOptimizationController?.sync?.();
        composerContextPressureController?.refresh?.();
    },
    chatAPI,
});

if (window.VCPAttachmentEditHelper) {
    const unregisterMainActiveTopic = window.VCPAttachmentEditHelper.registerActiveTopicsProvider(() => {
        const selected = currentSelectedItemRef.get();
        const topicId = currentTopicIdRef.get();
        if (!selected?.id || !topicId) return null;
        return { itemType: selected.type || 'agent', itemId: selected.id, topicId };
    });
    const unsubscribeMainAttachmentCommit = window.VCPAttachmentEditHelper.subscribeEditCommitted(async (eventPayload) => {
        if (!eventPayload?.updatedAttachment) return;
        const {
            mode,
            oldHash,
            target = {},
            updatedAttachment,
            persistedInMain = false,
            reboundCount = 0,
            orphanedTarget = false,
            touchedScopes = [],
            backgroundStats,
        } = eventPayload;
        const selected = currentSelectedItemRef.get();
        const topicId = currentTopicIdRef.get();
        const scopeMatchesMain = Boolean(
            selected?.id && topicId
            && (!target.scope?.itemId || target.scope.itemId === selected.id)
            && (!target.scope?.topicId || target.scope.topicId === topicId)
            && (!target.scope?.itemType || target.scope.itemType === (selected.type || 'agent'))
        );
        const currentScopeTouched = Boolean(
            selected?.id && topicId && Array.isArray(touchedScopes) && touchedScopes.some(s =>
                s?.itemId === selected.id && s?.topicId === topicId && (!s.itemType || s.itemType === (selected.type || 'agent'))
            )
        );

        if (persistedInMain) {
            let pendingUpdated = 0;
            if (mode === 'cow-cascade' && oldHash) {
                pendingUpdated = mainChatAttachmentOwner.replaceByHash(oldHash, updatedAttachment);
            }
            if (currentScopeTouched || (mode !== 'cow-cascade' && scopeMatchesMain && reboundCount > 0)) {
                await chatManager?.syncHistoryFromFile?.(selected.id, selected.type, topicId);
            }
            if (mode === 'cow-cascade') {
                const totalTopics = Math.max(backgroundStats?.updatedTopics || 0, touchedScopes.length);
                const totalAtts = (reboundCount || backgroundStats?.updatedAttachments || 0) + pendingUpdated;
                if (totalAtts > 0) {
                    uiHelperFunctions?.showToastNotification?.(
                        `已保存「${updatedAttachment.name}」并联动刷新 ${Math.max(1, totalTopics)} 个话题共 ${totalAtts} 处附件`,
                        'success'
                    );
                } else {
                    uiHelperFunctions?.showToastNotification?.(
                        `已保存「${updatedAttachment.name}」至本地附件库，原关联消息均已移除未绑定到对话`,
                        'info'
                    );
                }
                return;
            }
            if (reboundCount > 0) {
                uiHelperFunctions?.showToastNotification?.(`附件「${updatedAttachment.name}」已保存并刷新上下文提取文本`, 'success');
            } else if (orphanedTarget) {
                if (target?.clientEditUid && mainChatAttachmentOwner.replaceByTarget({ clientEditUid: target.clientEditUid }, updatedAttachment)) {
                    uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                    return;
                }
                uiHelperFunctions?.showToastNotification?.(
                    `已保存「${updatedAttachment.name}」至本地附件库，因原消息已移除未绑定到对话`,
                    'info'
                );
            }
            return;
        }

        if (mode === 'cow-cascade' && oldHash) {
            const pendingUpdated = mainChatAttachmentOwner.replaceByHash(oldHash, updatedAttachment);
            const activeRes = await chatManager?.cascadeRebindHashInCurrentHistory?.(oldHash, updatedAttachment)
                || { updatedMessages: 0, updatedAttachments: 0 };
            const totalTopics = (backgroundStats?.updatedTopics || 0) + (activeRes.updatedAttachments > 0 ? 1 : 0);
            const totalAtts = (backgroundStats?.updatedAttachments || 0) + (activeRes.updatedAttachments || 0) + pendingUpdated;
            if (totalAtts > 0) {
                uiHelperFunctions?.showToastNotification?.(
                    `已保存「${updatedAttachment.name}」并联动刷新 ${Math.max(1, totalTopics)} 个话题共 ${totalAtts} 处附件`,
                    'success'
                );
            }
            return;
        }

        if (target.targetKind === 'composer') {
            const replacedPending = mainChatAttachmentOwner.replaceByTarget(target, updatedAttachment);
            if (replacedPending) {
                uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
                return;
            }
            // 若用户在编辑中途已将消息发送，按 _clientEditUid 无缝续接更新到已发送楼层
            if (scopeMatchesMain && (target.clientEditUid || target.src)) {
                const followRes = await chatManager?.replaceAttachmentInMessage?.(null, target, updatedAttachment);
                if (followRes?.success) {
                    uiHelperFunctions?.showToastNotification?.(`已发送附件「${updatedAttachment.name}」已保存并更新上下文`, 'success');
                    return;
                }
            }
            uiHelperFunctions?.showToastNotification?.(
                `已保存「${updatedAttachment.name}」至本地附件库，因原暂存或消息已移除未绑定到对话`,
                'info'
            );
            return;
        }

        if (target.targetKind === 'message' && scopeMatchesMain) {
            const res = await chatManager?.replaceAttachmentInMessage?.(target.messageId, target, updatedAttachment);
            if (res?.success) {
                uiHelperFunctions?.showToastNotification?.(`附件「${updatedAttachment.name}」已保存并刷新上下文提取文本`, 'success');
            } else if (target.clientEditUid && mainChatAttachmentOwner.replaceByTarget({ clientEditUid: target.clientEditUid }, updatedAttachment)) {
                uiHelperFunctions?.showToastNotification?.(`暂存附件「${updatedAttachment.name}」已保存并热更新`, 'success');
            } else {
                uiHelperFunctions?.showToastNotification?.(
                    `已保存「${updatedAttachment.name}」至本地附件库，因原消息已移除未绑定到对话`,
                    'info'
                );
            }
        }
    }, chatAPI);
    const unregisterMainComposerDropZone = getSharedAttachmentTransferCoordinator().registerDropZone({
        resolveHit(hitEl, { clientX, clientY } = {}) {
            if (!chatInputCard || !hitEl) return null;
            const directHit = chatInputCard.contains(hitEl) || Boolean(attachmentPreviewArea?.contains?.(hitEl));
            let nearHit = false;
            if (!directHit && Number.isFinite(clientX) && Number.isFinite(clientY)) {
                const hostArea = chatInputCard.parentElement;
                if (hostArea?.contains?.(hitEl)) {
                    const rect = chatInputCard.getBoundingClientRect?.();
                    if (rect && (rect.width > 0 || rect.height > 0)) {
                        nearHit = clientX >= rect.left - 24
                            && clientX <= rect.right + 24
                            && clientY >= rect.top - 18
                            && clientY <= rect.bottom + 18;
                    }
                }
            }
            if (!directHit && !nearHit) return null;
            const selected = currentSelectedItemRef.get();
            const topicId = currentTopicIdRef.get();
            const missingScope = !selected?.id || !topicId;
            const btnLocked = Boolean(attachFileBtn?.disabled);
            const locked = missingScope || btnLocked;
            return {
                endpointKey: 'main-composer',
                surface: 'main',
                kind: 'composer',
                scope: {
                    itemType: selected?.type || 'agent',
                    itemId: selected?.id || null,
                    topicId: topicId || null,
                },
                highlightElement: chatInputCard,
                itemsContainer: attachmentPreviewArea,
                itemSelector: '.attachment-preview-item:not([aria-busy])',
                locked,
                lockReason: missingScope ? '请先选择一个会话话题再投递附件' : (btnLocked ? '当前输入区暂不可变更附件' : ''),
                onBlockedToast: msg => uiHelperFunctions?.showToastNotification?.(msg, 'warning'),
                onErrorToast: msg => uiHelperFunctions?.showToastNotification?.(msg, 'error'),
                async acceptTransfer({ mode: transferMode, attachment, sourceIndex, sourceUid, sourceEndpoint, insertIndex }) {
                    const nextEntry = transferMode === 'copy'
                        ? cloneAttachmentForCopy(attachment, { targetShape: 'composer' })
                        : toComposerAttachment(attachment, { preserveUid: true });
                    if (!nextEntry) return false;
                    const inserted = mainChatAttachmentOwner.insertAt(insertIndex, [nextEntry]);
                    if (!inserted) return false;
                    if (transferMode === 'move' && typeof sourceEndpoint?.removeSource === 'function') {
                        const removed = await sourceEndpoint.removeSource({ sourceIndex, sourceUid });
                        if (removed === false) {
                            mainChatAttachmentOwner.removeByUidOrIndex(-1, nextEntry._clientEditUid);
                            return false;
                        }
                    }
                    return true;
                },
            };
        },
    });
    ownedRendererSubscriptions.add({
        dispose() {
            unregisterMainComposerDropZone?.();
            unregisterMainActiveTopic?.();
            unsubscribeMainAttachmentCommit?.();
        },
    });
}
const hasSubstantiveComposerText = () => {
    const trimmed = messageInput.value.trim();
    if (!trimmed) return false;
    if (chatManager?.isCanvasAutoFillActive?.() && trimmed === '{{VCPChatCanvas}}') return false;
    return true;
};
const mainChatSendOwner = createMainChatSendOwner({
    hasDraft: () => ['agent', 'group'].includes(currentSelectedItemRef.get()?.type)
        && Boolean(hasSubstantiveComposerText() || mainChatAttachmentOwner.ref.get().length),
    button: sendMessageBtn,
    inputElement: messageInput,
    messagesRoot: chatMessagesDiv,
    historyRef: mainHistoryRef,
    selectedItemRef: currentSelectedItemRef,
    topicIdRef: currentTopicIdRef,
    streamProjection: streamManager,
    chatAPI,
    interruptHandler,
    getAdapter: () => mainChatAdapter,
    onLocalStreamStop: (id, agentId, topicId) => window.itemListManager?.stopStreamActivity?.(id, agentId, topicId),
    getChatManager: () => chatManager,
    messageRenderer,
    notify: (message, type) => uiHelperFunctions?.showToastNotification?.(message, type),
    isGroupQueueActive: (groupId, topicId) => activeGroupQueueScopes.has(toGroupQueueScopeKey(groupId, topicId)),
    clearGroupQueueActive: (groupId, topicId) => activeGroupQueueScopes.delete(toGroupQueueScopeKey(groupId, topicId)),
    // 发出后多久内按停止算“发错了”，连同提问一起撤回、放回输入框
    getRetractWindowMs: () => {
        const seconds = Number(mainChatSettingsOwner.get()?.stopRetractSeconds);
        return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 3000;
    },
});
const mainChatSettingsPresentationOwner = createMainChatSettingsPresentationOwner({
    documentRef: document,
    settingsOwner: mainChatSettingsOwner,
    listenerOwner: mainChatDomListenerOwner,
    chatAPI,
    elements: {
        leftSidebar,
        rightNotificationsSidebar,
        vcpSidePane,
        vcpLogConnectionStatus: vcpLogConnectionStatusDiv,
        toggleAssistant: toggleAssistantBtn,
        toggleSidebarMode: toggleSidebarModeBtn,
    },
    notificationRenderer: window.notificationRenderer,
    messageRenderer,
    windowRef: window,
    getSettingsManager: () => window.settingsManager,
    getAppearance: () => window.VCPAppearance,
    getPretextBridge: () => window.pretextBridge,
});
ownedRendererSubscriptions.add(mainChatSettingsPresentationOwner);
ownedRendererSubscriptions.add(mainChatDomListenerOwner);
ownedRendererSubscriptions.add(topicListDomListenerOwner);
ownedRendererSubscriptions.add(mainChatAttachmentOwner);
ownedRendererSubscriptions.add(mainChatDraftOwner);
ownedRendererSubscriptions.add(mainChatSendOwner);
mainChatSendOwner.update();
mainChatDomListenerOwner.add(messageInput, 'input', () => {
    mainChatDraftOwner.onInput();
    mainChatSendOwner.update();
});
mainChatDomListenerOwner.add(window, 'beforeunload', () => mainChatDraftOwner.flushChanges());
ownedRendererSubscriptions.add({
    async dispose() {
        const receipt = { promise: Promise.resolve() };
        window.dispatchEvent(new CustomEvent('vcp-appearance-studio-dispose', { detail: receipt }));
        await receipt.promise;
    },
});
window.notificationRenderer?.configureCapabilities?.({
    filterManager: window.filterManager,
    listenerOwner: mainChatDomListenerOwner,
});
window.settingsManager?.configureCapabilities?.({ settings: mainChatSettingsOwner });
window.weatherService?.configureCapabilities?.({ settings: mainChatSettingsOwner });
window.dispatchEvent(new CustomEvent('vcp-appearance-studio-configure', { detail: {
    settings: mainChatSettingsOwner,
    appearance: window.VCPAppearance,
    uiManager: window.uiManager,
    presentation: Object.freeze({ normalize: normalizeChatPresentationMode, apply: applyChatPresentationMode }),
} }));
const mainChatThemeOwner = createMainChatThemeOwner({
    settingsOwner: mainChatSettingsOwner,
    documentRef: document,
    presentationState,
    getUiManager: () => window.uiManager,
    matchMedia: query => window.matchMedia(query),
    saveSettings: settings => chatAPI.saveSettings(settings),
    pretextBridge: window.pretextBridge,
    refreshLayout: () => messageRenderer?.refreshLayoutDependentState?.(),
    syncControls: mainChatSettingsPresentationOwner.syncPresentationControls,
    captureAnchor: mainChatSettingsPresentationOwner.capturePresentationAnchor,
    restoreAnchor: mainChatSettingsPresentationOwner.restorePresentationAnchor,
    scheduleFrame: callback => requestAnimationFrame(callback),
    notify: (message, type) => uiHelperFunctions?.showToastNotification?.(message, type),
});
mainChatSettingsPresentationOwner.configureThemeOwner(mainChatThemeOwner);
ownedRendererSubscriptions.add(mainChatThemeOwner);
let releaseNextUiChatCapabilities = null;
const forwardMessageOwner = createForwardMessageOwner({
    chatAPI,
    chatManager,
    uiHelperFunctions,
    getConversation: () => ({ item: currentSelectedItemRef.get(), topicId: currentTopicIdRef.get() }),
});
ownedRendererSubscriptions.add(forwardMessageOwner);
const showForwardModal = message => forwardMessageOwner.show(message);

function createOwnedInternalChatRenderer({
    root,
    mode = 'readonly',
    handleSendMessage = null,
    conversation = null,
    shouldScrollToBottom = null,
    isMutationBusy = null,
} = {}) {
    if (!root?.querySelector) throw new TypeError('Internal chat renderer requires a Surface root');
    const conversationCapability = createSurfaceConversation({
        selectedItem: conversation?.selectedItem || currentSelectedItemRef.get(),
        topicId: conversation?.topicId ?? currentTopicIdRef.get(),
    });
    let localSettings = getGlobalSettings();
    let disposed = false;
    const syncLocalSettingsFromGlobal = () => {
        if (disposed) return;
        localSettings = getGlobalSettings();
    };
    const syncLocalSettingsFromPatch = (event) => {
        if (disposed) return;
        const patch = event?.detail?.patch;
        if (!patch || typeof patch !== 'object' || Object.keys(patch).length === 0) return;
        localSettings = { ...(localSettings || getGlobalSettings()), ...patch };
    };
    window.addEventListener('global-settings-updated', syncLocalSettingsFromGlobal);
    window.addEventListener('vcp-typed-settings-committed', syncLocalSettingsFromPatch);
    const streamProjection = createStreamProjection();
    const transientStreamHistory = createStreamTransientHistory({
        repository: chatRepository,
        currentHistory: {
            get: () => conversationCapability.historyRef.get(),
            replace: history => conversationCapability.historyRef.set(history),
        },
    });
    const surfacePretextPrefix = `surface-${conversationCapability.id || Date.now().toString(36)}`;
    const createSurfacePretextBridge = (bridge) => {
        if (!bridge) return null;
        const key = id => `${surfacePretextPrefix}:${id}`;
        return Object.freeze({
            isReady: () => bridge.isReady?.() === true,
            getMeasurementOptions: (...args) => bridge.getMeasurementOptions?.(...args),
            estimateHeight: (id, ...args) => bridge.estimateHeight?.(key(id), ...args),
            evict: id => bridge.evict?.(key(id)),
        });
    };
    const surfacePretextBridge = createSurfacePretextBridge(window.pretextBridge);
    const renderer = createMessageRenderer({
        streamManager: streamProjection,
        initializeStreamProjection: mode === 'interactive',
        enableContextMenu: false,
        enableMiddleClick: false,
        exposeGlobalCommands: false,
    });
    const surfaceFeedback = Object.freeze({
        resolveAttachmentFileVisual: uiHelperFunctions.resolveAttachmentFileVisual,
        createLiveReferenceBadgeElement: uiHelperFunctions.createLiveReferenceBadgeElement,
        updateAttachmentPreview: uiHelperFunctions.updateAttachmentPreview,
        getCompiledRegex: uiHelperFunctions.getCompiledRegex,
        regexFromString: uiHelperFunctions.regexFromString,
        showToastNotification: uiHelperFunctions.showToastNotification,
        scrollToBottom() {
            // 宿主可以按自己的贴底状态拒绝滚动（例如用户在辅助对话里往上翻时不被拉回底部）
            if (typeof shouldScrollToBottom === 'function' && shouldScrollToBottom() === false) return;
            const scrollRoot = root.closest('.chat-messages-container') || root;
            scrollRoot.scrollTop = scrollRoot.scrollHeight;
        },
    });
    const checkSideAttachmentLock = (messageId = null) => {
        if (typeof isMutationBusy === 'function' && isMutationBusy()) {
            return {
                locked: true,
                reason: '辅助对话正在生成回复，请等待流结束后再修改历史附件（按住 Ctrl 可复制拖出）',
            };
        }
        if (messageId) {
            const history = conversationCapability.historyRef.get() || [];
            const msg = history.find(m => m?.id === messageId);
            if (msg?.contextCompaction || msg?.vcpContextCheckpoint) {
                return { locked: true, reason: '上下文压缩锚点不支持修改附件' };
            }
            const msgEl = root?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);
            if (msgEl?.classList?.contains('streaming')
                || msgEl?.classList?.contains('thinking')
                || msgEl?.classList?.contains('editing')
                || msgEl?.classList?.contains('message-item-editing')
                || msgEl?.classList?.contains('side-chat-editing')) {
                return { locked: true, reason: '当前消息正在生成或编辑中，暂无法直接变更附件' };
            }
        }
        return { locked: false, reason: '' };
    };
    const insertAttachmentsToSideMessage = async (messageId, incomingAttachments, {
        insertIndex = null,
        preserveUid = false,
        preserveHidden = false,
        toastMessage = null,
    } = {}) => {
        const selected = conversationCapability.selectedItemRef.get();
        const topicId = conversationCapability.topicIdRef.get();
        const history = conversationCapability.historyRef.get();
        if (!selected?.id || !topicId || !Array.isArray(history)) {
            return { success: false, error: '会话状态不可用' };
        }
        const lock = checkSideAttachmentLock(messageId);
        if (lock.locked) {
            surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
            return { success: false, error: lock.reason };
        }
        const targetMsg = history.find(m => m?.id === messageId);
        if (!targetMsg || targetMsg.role !== 'user') {
            return { success: false, error: '未找到目标用户消息' };
        }
        const normalizedList = (Array.isArray(incomingAttachments) ? incomingAttachments : [incomingAttachments])
            .map(item => toMessageAttachment(item, { preserveUid, preserveHidden }))
            .filter(Boolean);
        if (normalizedList.length === 0) {
            return { success: false, error: '没有可添加的有效附件' };
        }
        const commit = await historyMutationAuthority.mutate({
            itemId: selected.id,
            itemType: selected.type || 'agent',
            topicId,
            category: 'side-chat-message-attachments',
        }, latest => latest.map(item => {
            if (item.id !== messageId) return item;
            const existing = Array.isArray(item.attachments) ? [...item.attachments] : [];
            const clamped = Number.isInteger(insertIndex)
                ? Math.max(0, Math.min(existing.length, insertIndex))
                : existing.length;
            existing.splice(clamped, 0, ...normalizedList);
            return { ...item, attachments: existing };
        }));
        if (disposed) return { success: false, error: '视图已销毁' };
        const updated = commit.history.find(m => m.id === messageId);
        if (!updated) return { success: false, error: '消息不存在' };
        conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
            m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
        await renderer.updateMessageUI?.(messageId, updated);
        if (toastMessage !== false) {
            surfaceFeedback.showToastNotification?.(
                typeof toastMessage === 'string' ? toastMessage : `成功添加 ${normalizedList.length} 个附件`,
                'success'
            );
        }
        return { success: true, addedCount: normalizedList.length, message: updated };
    };
    renderer.initializeMessageRenderer({
        chatRepository,
        historyMutationAuthority,
        currentChatHistoryRef: conversationCapability.historyRef,
        currentSelectedItemRef: conversationCapability.selectedItemRef,
        currentTopicIdRef: conversationCapability.topicIdRef,
        transientStreamHistory,
        viewAuthority: {
            isCurrent: context => {
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const itemId = context?.groupId || context?.agentId;
                return Boolean(selected?.id && topicId && itemId === selected.id && context?.topicId === topicId);
            }
        },
        globalSettingsRef: { get: () => localSettings, set: value => { localSettings = value; } },
        chatMessagesDiv: root,
        electronAPI: chatAPI,
        markedInstance,
        morphdom: window.morphdom,
            pretextBridge: surfacePretextBridge,
        flowlockProtocol: window.flowlockProtocol,
        uiHelper: surfaceFeedback,
        interruptHandler: null,
        messageCommands: {
            handleSendMessage,
            isMessageAttachmentLocked: (messageId) => checkSideAttachmentLock(messageId),
            insertAttachmentsToMessage: insertAttachmentsToSideMessage,
            transferAttachmentBetweenMessages: async ({
                sourceMessageId,
                targetMessageId,
                sourceIndex = -1,
                sourceUid = null,
                attachment,
                insertIndex = null,
                mode: transferMode = 'move',
            } = {}) => {
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const history = conversationCapability.historyRef.get();
                if (!selected?.id || !topicId || !Array.isArray(history)) {
                    return { success: false, error: '会话状态不可用' };
                }
                if (!sourceMessageId || !targetMessageId || sourceMessageId === targetMessageId || !attachment) {
                    return { success: false, error: '跨楼层转移参数无效' };
                }
                const targetLock = checkSideAttachmentLock(targetMessageId);
                if (targetLock.locked) {
                    surfaceFeedback.showToastNotification?.(targetLock.reason, 'warning');
                    return { success: false, error: targetLock.reason };
                }
                if (transferMode === 'move') {
                    const sourceLock = checkSideAttachmentLock(sourceMessageId);
                    if (sourceLock.locked) {
                        surfaceFeedback.showToastNotification?.(sourceLock.reason, 'warning');
                        return { success: false, error: sourceLock.reason };
                    }
                }
                const preparedIncoming = transferMode === 'copy'
                    ? cloneAttachmentForCopy(attachment, { targetShape: 'message', preserveHidden: true })
                    : toMessageAttachment(attachment, { preserveUid: true, preserveHidden: true });
                if (!preparedIncoming) return { success: false, error: '附件格式无效' };

                let sourceChanged = false;
                let targetChanged = false;
                let removedAtt = null;
                const fallbackId = attachment.src || attachment.internalPath || attachment.id || attachment.name;
                const commit = await historyMutationAuthority.mutate({
                    itemId: selected.id,
                    itemType: selected.type || 'agent',
                    topicId,
                    category: 'side-chat-message-attachments',
                }, latest => {
                    sourceChanged = false;
                    targetChanged = false;
                    removedAtt = null;
                    const afterRemove = transferMode === 'move'
                        ? latest.map((item) => {
                            if (item.id !== sourceMessageId || !Array.isArray(item.attachments)) return item;
                            const nextAtts = [...item.attachments];
                            let idx = sourceUid
                                ? nextAtts.findIndex(a => (a?._clientEditUid || a?._fileManagerData?._clientEditUid) === sourceUid)
                                : -1;
                            if (idx < 0 && sourceIndex >= 0 && sourceIndex < nextAtts.length) {
                                const cand = nextAtts[sourceIndex];
                                if ((cand?.src || cand?.internalPath || cand?.id || cand?.name) === fallbackId) idx = sourceIndex;
                            }
                            if (idx < 0) {
                                idx = nextAtts.findIndex(a => (a?.src || a?.internalPath || a?.id || a?.name) === fallbackId);
                            }
                            if (idx < 0) return item;
                            [removedAtt] = nextAtts.splice(idx, 1);
                            sourceChanged = true;
                            return { ...item, attachments: nextAtts };
                        })
                        : latest;
                    if (transferMode === 'move' && !sourceChanged) return latest;
                    const finalIncoming = (transferMode === 'move' && removedAtt)
                        ? toMessageAttachment(removedAtt, { preserveUid: true, preserveHidden: true })
                        : preparedIncoming;
                    return afterRemove.map((item) => {
                        if (item.id !== targetMessageId) return item;
                        const existing = Array.isArray(item.attachments) ? [...item.attachments] : [];
                        const clamped = Number.isInteger(insertIndex)
                            ? Math.max(0, Math.min(existing.length, insertIndex))
                            : existing.length;
                        existing.splice(clamped, 0, finalIncoming);
                        targetChanged = true;
                        return { ...item, attachments: existing };
                    });
                });
                if (disposed || !targetChanged) return { success: false, error: '未执行变更' };
                const updatedSource = commit.history.find(m => m.id === sourceMessageId);
                const updatedTarget = commit.history.find(m => m.id === targetMessageId);
                conversationCapability.historyRef.set(conversationCapability.historyRef.get().map((m) => {
                    if (updatedSource && m.id === sourceMessageId) return { ...m, attachments: updatedSource.attachments, content: updatedSource.content };
                    if (updatedTarget && m.id === targetMessageId) return { ...m, attachments: updatedTarget.attachments, content: updatedTarget.content };
                    return m;
                }));
                if (updatedSource && transferMode === 'move') await renderer.updateMessageUI?.(sourceMessageId, updatedSource);
                if (updatedTarget) await renderer.updateMessageUI?.(targetMessageId, updatedTarget);
                surfaceFeedback.showToastNotification?.(
                    transferMode === 'copy' ? '已复制附件到目标楼层' : '已移动附件到目标楼层',
                    'success'
                );
                return { success: true, mode: transferMode };
            },
            removeAttachmentFromMessage: async (messageId, attachmentIndex, clientEditUid = null) => {
                const lock = checkSideAttachmentLock(messageId);
                if (lock.locked) {
                    surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
                    return { success: false, error: lock.reason };
                }
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const history = conversationCapability.historyRef.get();
                if (!selected?.id || !topicId || !Array.isArray(history)) return { success: false };
                const msg = history.find(m => m.id === messageId);
                if (!Array.isArray(msg?.attachments)) return { success: false };
                const byUidIdx = clientEditUid
                    ? msg.attachments.findIndex(a => (a?._clientEditUid || a?._fileManagerData?._clientEditUid) === clientEditUid)
                    : -1;
                const resolvedSlot = byUidIdx >= 0 ? byUidIdx : attachmentIndex;
                const attToRemove = msg.attachments[resolvedSlot];
                if (!attToRemove) return { success: false };
                const targetUid = clientEditUid || attToRemove._clientEditUid || attToRemove._fileManagerData?._clientEditUid || '';
                const fallbackIdentity = attToRemove.src || attToRemove.internalPath || attToRemove.id || attToRemove.name;
                const commit = await historyMutationAuthority.mutate({
                    itemId: selected.id,
                    itemType: selected.type || 'agent',
                    topicId,
                    category: 'side-chat-message-attachments',
                }, latest => latest.map(item => {
                    if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                    const nextAttachments = [...item.attachments];
                    let idx = targetUid
                        ? nextAttachments.findIndex(att => (att?._clientEditUid || att?._fileManagerData?._clientEditUid) === targetUid)
                        : -1;
                    if (idx < 0 && resolvedSlot >= 0 && resolvedSlot < nextAttachments.length) {
                        const cand = nextAttachments[resolvedSlot];
                        if ((cand?.src || cand?.internalPath || cand?.id || cand?.name) === fallbackIdentity) {
                            idx = resolvedSlot;
                        }
                    }
                    if (idx < 0) {
                        idx = nextAttachments.findIndex(att =>
                            (att?.src || att?.internalPath || att?.id || att?.name) === fallbackIdentity);
                    }
                    if (idx < 0) return item;
                    nextAttachments.splice(idx, 1);
                    return { ...item, attachments: nextAttachments };
                }));
                if (disposed) return { success: false };
                const updated = commit.history.find(m => m.id === messageId);
                if (!updated) return { success: false };
                conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                    m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                await renderer.updateMessageUI?.(messageId, updated);
                surfaceFeedback.showToastNotification?.('附件已移除', 'success');
                return { success: true, message: updated };
            },
            toggleAttachmentVisibilityInMessage: async (messageId, attachmentIndex, targetHidden = null, clientEditUid = null) => {
                const lock = checkSideAttachmentLock(messageId);
                if (lock.locked) {
                    surfaceFeedback.showToastNotification?.(lock.reason, 'warning');
                    return { success: false, error: lock.reason };
                }
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const history = conversationCapability.historyRef.get();
                if (!selected?.id || !topicId || !Array.isArray(history)) return { success: false, error: '会话状态不可用' };
                const msg = history.find(m => m.id === messageId);
                if (!Array.isArray(msg?.attachments)) return { success: false, error: '未找到目标附件' };
                const byUidIdx = clientEditUid
                    ? msg.attachments.findIndex(a => (a?._clientEditUid || a?._fileManagerData?._clientEditUid) === clientEditUid)
                    : -1;
                const resolvedSlot = byUidIdx >= 0 ? byUidIdx : attachmentIndex;
                const targetAtt = msg.attachments[resolvedSlot];
                if (!targetAtt) return { success: false, error: '未找到目标附件' };
                const nextHidden = typeof targetHidden === 'boolean' ? targetHidden : targetAtt.hiddenInContext !== true;
                const targetUid = clientEditUid || targetAtt._clientEditUid || targetAtt._fileManagerData?._clientEditUid || '';
                const fallbackIdentity = targetAtt.src || targetAtt.internalPath || targetAtt.id || targetAtt.name;
                const commit = await historyMutationAuthority.mutate({
                    itemId: selected.id,
                    itemType: selected.type || 'agent',
                    topicId,
                    category: 'side-chat-message-attachments',
                }, latest => latest.map(item => {
                    if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                    const nextAttachments = [...item.attachments];
                    let idx = targetUid
                        ? nextAttachments.findIndex(att => (att?._clientEditUid || att?._fileManagerData?._clientEditUid) === targetUid)
                        : -1;
                    if (idx < 0 && resolvedSlot >= 0 && resolvedSlot < nextAttachments.length) {
                        const cand = nextAttachments[resolvedSlot];
                        if ((cand?.src || cand?.internalPath || cand?.id || cand?.name) === fallbackIdentity) {
                            idx = resolvedSlot;
                        }
                    }
                    if (idx < 0) {
                        idx = nextAttachments.findIndex(att =>
                            (att?.src || att?.internalPath || att?.id || att?.name) === fallbackIdentity);
                    }
                    if (idx < 0) return item;
                    const patched = { ...nextAttachments[idx] };
                    if (nextHidden) patched.hiddenInContext = true;
                    else delete patched.hiddenInContext;
                    nextAttachments[idx] = patched;
                    return { ...item, attachments: nextAttachments };
                }));
                if (disposed) return { success: false, error: '视图已销毁' };
                const updated = commit.history.find(m => m.id === messageId);
                if (!updated) return { success: false, error: '消息不存在' };
                conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                    m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                surfaceFeedback.showToastNotification?.(
                    nextHidden ? '附件已从上下文隐藏（再次点击小眼睛可恢复）' : '附件已恢复注入上下文',
                    'info'
                );
                return { success: true, hiddenInContext: nextHidden, message: updated };
            },
            replaceAttachmentInMessage: async (messageId, matcherOrIndex, updatedFileData) => {
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const history = conversationCapability.historyRef.get();
                if (!selected?.id || !topicId || !Array.isArray(history) || !updatedFileData) return { success: false };
                const matches = (att, idx) => {
                    if (typeof matcherOrIndex === 'number') return idx === matcherOrIndex;
                    if (!matcherOrIndex || typeof matcherOrIndex !== 'object') return false;
                    if (matcherOrIndex.clientEditUid && (att._clientEditUid === matcherOrIndex.clientEditUid || att._fileManagerData?._clientEditUid === matcherOrIndex.clientEditUid)) return true;
                    if (matcherOrIndex.attachmentId && (att.id === matcherOrIndex.attachmentId || att._fileManagerData?.id === matcherOrIndex.attachmentId)) return true;
                    if (matcherOrIndex.src && (att.src === matcherOrIndex.src || att.internalPath === matcherOrIndex.src)) return true;
                    if (Number.isInteger(matcherOrIndex.attachmentIndex) && idx === matcherOrIndex.attachmentIndex) return true;
                    return false;
                };
                let targetMsgId = messageId;
                if (!targetMsgId && matcherOrIndex?.clientEditUid) {
                    const hit = history.find(m => Array.isArray(m.attachments) && m.attachments.some(matches));
                    if (hit) targetMsgId = hit.id;
                }
                if (!targetMsgId) return { success: false };
                let changedCount = 0;
                const commit = await historyMutationAuthority.mutate({
                    itemId: selected.id,
                    itemType: selected.type || 'agent',
                    topicId,
                    category: 'side-chat-message-attachments',
                }, latest => latest.map(item => {
                    if (item.id !== targetMsgId || !Array.isArray(item.attachments)) return item;
                    let replaced = false;
                    const nextAttachments = item.attachments.map((att, idx) => {
                        if (!replaced && matches(att, idx)) {
                            replaced = true;
                            changedCount += 1;
                            const isLive = updatedFileData.isLiveReference === true;
                            return {
                                ...att,
                                id: updatedFileData.id || att.id,
                                name: updatedFileData.name || att.name,
                                type: updatedFileData.type || att.type,
                                size: typeof updatedFileData.size === 'number' ? updatedFileData.size : att.size,
                                src: updatedFileData.internalPath || updatedFileData.src || att.src,
                                internalPath: updatedFileData.internalPath || att.internalPath,
                                hash: isLive ? null : (updatedFileData.hash ?? att.hash ?? null),
                                isLiveReference: isLive,
                                extractedText: updatedFileData.extractedText ?? null,
                                imageFrames: updatedFileData.imageFrames ?? null,
                                pdfMeta: updatedFileData.pdfMeta ?? null,
                                _fileManagerData: {
                                    ...updatedFileData,
                                    ...(att._clientEditUid ? { _clientEditUid: att._clientEditUid } : {}),
                                },
                            };
                        }
                        return att;
                    });
                    return replaced ? { ...item, attachments: nextAttachments } : item;
                }));
                if (disposed) return { success: false };
                const updated = commit.history.find(m => m.id === targetMsgId);
                if (!updated || changedCount === 0) return { success: false };
                conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                    m.id === targetMsgId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                await renderer.updateMessageUI?.(targetMsgId, updated);
                return { success: true, replacedCount: changedCount, message: updated };
            },
            reorderAttachmentsInMessage: async (messageId, { fromIndex = -1, toIndex = -1, orderedUids = [] } = {}) => {
                const lock = checkSideAttachmentLock(messageId);
                if (lock.locked) {
                    return { success: false, error: lock.reason };
                }
                const selected = conversationCapability.selectedItemRef.get();
                const topicId = conversationCapability.topicIdRef.get();
                const history = conversationCapability.historyRef.get();
                if (!selected?.id || !topicId || !Array.isArray(history) || !messageId) {
                    return { success: false, error: '会话状态不可用' };
                }
                const memoryMsg = history.find(m => m.id === messageId);
                if (!memoryMsg || !Array.isArray(memoryMsg.attachments) || memoryMsg.attachments.length < 2) {
                    return { success: false, error: '无可调序附件' };
                }
                memoryMsg.attachments.forEach(att => ensureAttachmentClientEditUid(att));
                const memoryBefore = [...memoryMsg.attachments];
                let didChange = false;
                const commit = await historyMutationAuthority.mutate({
                    itemId: selected.id,
                    itemType: selected.type || 'agent',
                    topicId,
                    category: 'side-chat-message-attachments',
                }, latest => latest.map(item => {
                    if (item.id !== messageId || !Array.isArray(item.attachments)) return item;
                    const reconciled = seedAndReconcileMessageAttachments(
                        item.attachments,
                        memoryBefore,
                        { orderedUids, fromIndex, toIndex }
                    );
                    if (!reconciled.changed) return item;
                    didChange = true;
                    return { ...item, attachments: reconciled.attachments };
                }));
                if (disposed) return { success: false, error: '视图已销毁' };
                const updated = commit.history.find(m => m.id === messageId);
                if (!updated) return { success: false, error: '消息不存在' };
                if (didChange) {
                    conversationCapability.historyRef.set(conversationCapability.historyRef.get().map(m =>
                        m.id === messageId ? { ...m, attachments: updated.attachments, content: updated.content } : m));
                }
                return { success: true, changed: didChange, message: updated };
            },
        },
        summarizeTopicFromMessages: async () => '',
        handleCreateBranch: async () => false,
    });
    return Object.freeze({
        renderer,
        mode,
        conversation: conversationCapability,
        insertAttachmentsToMessage: insertAttachmentsToSideMessage,
        async dispose() {
            if (disposed) return;
            disposed = true;
            window.removeEventListener('global-settings-updated', syncLocalSettingsFromGlobal);
            window.removeEventListener('vcp-typed-settings-committed', syncLocalSettingsFromPatch);
            await streamProjection.dispose();
            await renderer.disposeRootResources(root);
            renderer.disposeRendererResources();
            conversationCapability.dispose();
            localSettings = null;
        },
    });
}

const startupThemeGate = new StartupThemeGate({
    document,
    applyTheme: applyInitialThemeClass,
    statusElement: document.getElementById('startupInitializationStatus'),
});
mainChatSettingsPresentationOwner.configureStartup({
    loadSettings: loadSettingsWithTimeout,
    startupThemeGate,
});
 
 // --- Initialization ---
 mainChatDomListenerOwner.add(document, 'DOMContentLoaded', async () => {
    window.notificationRenderer?.configureCapabilities?.({
        filterManager: window.filterManager,
        listenerOwner: mainChatDomListenerOwner,
    });
    // Initialize Emoticon Manager
    if (window.emoticonManager) {
        window.emoticonManager.initialize({
            emoticonPanel: document.getElementById('emoticonPanel'),
            messageInput: document.getElementById('messageInput'),
        });
    } else {
        console.error('[RENDERER_INIT] emoticonManager module not found!');
    }

    // Initialize App Tray Manager
    if (window.trayManager) {
        window.trayManager.init();
    } else {
        console.error('[RENDERER_INIT] trayManager module not found!');
    }

    // 通知面板分组、待审批横幅与筛选（卡片仍由 notificationRenderer 生成）
    // 有工作区侧栏时铃铛隐藏，待审批角标挂到侧栏按钮上
    window.notificationCenter?.mount?.({ document, bellButton: document.getElementById('toggleSidePaneChatBtn') || undefined });

    if (window.topTabManager) {
        window.topTabManager.init();
    } else {
        console.error('[RENDERER_INIT] topTabManager module not found!');
    }

    // 确保在GroupRenderer初始化之前，其容器已准备好
    uiHelperFunctions.prepareGroupSettingsDOM();
    inviteAgentButtonsContainerElement = document.getElementById('inviteAgentButtonsContainer'); // 新增：获取容器引用

    // Initialize ItemListManager first as other modules might depend on the item list
    if (window.itemListManager) {
        window.itemListManager.init({
            elements: {
                itemListUl: itemListUl,
            },
            electronAPI: chatAPI,
            refs: {
                currentSelectedItemRef,
            },
            mainRendererFunctions: {
                selectItem: (itemId, itemType, itemName, itemAvatarUrl, itemFullConfig) => {
                    // Delayed binding - chatManager will be available when this is called
                    if (chatManager) {
                        return chatManager.selectItem(itemId, itemType, itemName, itemAvatarUrl, itemFullConfig);
                    } else {
                        console.error('[ItemListManager] chatManager not available for selectItem');
                    }
                },
            },
            uiHelper: uiHelperFunctions // Pass the entire uiHelper object
        });
    } else {
        console.error('[RENDERER_INIT] itemListManager module not found!');
    }


    if (window.GroupRenderer) {
        const mainRendererElementsForGroupRenderer = {
            topicListUl: document.getElementById('topicList'),
            messageInput: messageInput,
            sendMessageBtn: sendMessageBtn,
            attachFileBtn: attachFileBtn,
            currentChatNameH3: currentChatNameH3,
            currentItemActionBtn: currentItemActionBtn,
            clearCurrentChatBtn: clearCurrentChatBtn,
            agentSettingsContainer: agentSettingsContainer,
            groupSettingsContainer: document.getElementById('groupSettingsContainer'),
            selectItemPromptForSettings: selectItemPromptForSettings, // 这个是我们关心的
            selectedItemNameForSettingsSpan: selectedItemNameForSettingsSpan, // 新增：传递这个引用
            itemListUl: itemListUl,
        };
        console.log('[Renderer PRE-INIT GroupRenderer] mainRendererElements to be passed:', mainRendererElementsForGroupRenderer);
        console.log('[Renderer PRE-INIT GroupRenderer] selectItemPromptForSettings within that object:', mainRendererElementsForGroupRenderer.selectItemPromptForSettings);

        window.GroupRenderer.init({
            electronAPI: chatAPI,
            globalSettingsRef: mainChatSettingsOwner.ref,
            currentSelectedItemRef,
            currentTopicIdRef,
            currentChatHistoryRef: mainHistoryRef,
            messageRenderer, // Explicit provider; initialized below
            uiHelper: uiHelperFunctions,
            mainRendererElements: mainRendererElementsForGroupRenderer, // 使用构造好的对象
            mainRendererFunctions: { // Pass shared functions with delayed binding
                loadItems: () => window.itemListManager ? window.itemListManager.loadItems() : console.error('[GroupRenderer] itemListManager not available'),
                selectItem: (itemId, itemType, itemName, itemAvatarUrl, itemFullConfig) => {
                    if (chatManager) {
                        return chatManager.selectItem(itemId, itemType, itemName, itemAvatarUrl, itemFullConfig);
                    } else {
                        console.error('[GroupRenderer] chatManager not available for selectItem');
                    }
                },
                highlightActiveItem: (itemId, itemType) => window.itemListManager ? window.itemListManager.highlightActiveItem(itemId, itemType) : console.error('[GroupRenderer] itemListManager not available'),
                displaySettingsForItem: () => window.settingsManager ? window.settingsManager.displaySettingsForItem() : console.error('[GroupRenderer] settingsManager not available'),
                loadTopicList: () => window.topicListManager ? window.topicListManager.loadTopicList() : console.error('[GroupRenderer] topicListManager not available'),
                getAttachedFiles: mainChatAttachmentOwner.get,
                clearAttachedFiles: mainChatAttachmentOwner.clear,
                updateAttachmentPreview: mainChatAttachmentOwner.syncPreview,
                setCroppedFile: uiHelperFunctions.setCroppedFile,
                getCroppedFile: uiHelperFunctions.getCroppedFile,
                setCurrentChatHistory: history => mainHistoryRef.set(history),
                displayTopicTimestampBubble: (itemId, itemType, topicId) => {
                    if (chatManager) {
                        return chatManager.displayTopicTimestampBubble(itemId, itemType, topicId);
                    } else {
                        console.error('[GroupRenderer] chatManager not available for displayTopicTimestampBubble');
                    }
                },
                switchToTab: (tab) => window.uiManager ? window.uiManager.switchToTab(tab) : console.error('[GroupRenderer] uiManager not available'),
                // saveItemOrder is now in itemListManager
            },
            inviteAgentButtonsContainerRef: { get: () => inviteAgentButtonsContainerElement }, // 新增：传递引用
        });
        console.log('[Renderer POST-INIT GroupRenderer] window.GroupRenderer.init has been called.');
    } else {
        console.error('[RENDERER_INIT] GroupRenderer module not found!');
    }

    // Initialize other modules after GroupRenderer, in case they depend on its setup
    if (messageRenderer) {
        interruptHandler.initialize(chatAPI);

        const historyPersistence = createChatHistoryPersistence(chatRepository);
        const transientStreamHistory = createStreamTransientHistory({
            repository: chatRepository,
            currentHistory: { get: mainHistoryRef.get, replace: mainHistoryRef.set },
        });
        const renderDependencies = {
            chatRepository,
            historyMutationAuthority,
            currentChatHistoryRef: mainHistoryRef,
            transientStreamHistory,
            currentSelectedItemRef,
            currentTopicIdRef,
            globalSettingsRef: mainChatSettingsOwner.ref,
            chatMessagesDiv,
            electronAPI: chatAPI,
            markedInstance,
            morphdom: window.morphdom,
        pretextBridge: window.pretextBridge,
            flowlockProtocol: window.flowlockProtocol,
            uiHelper: uiHelperFunctions,
            showForwardModal,
            ensureAudioContext: ttsSurfaceOwner.ensureAudioContext,
            interruptHandler,
            messageCommands: {
                processFilesData: (...args) => chatManager.processFilesData(...args),
                addAttachmentsToMessage: (...args) => chatManager.addAttachmentsToMessage(...args),
                insertAttachmentsToMessage: (...args) => chatManager.insertAttachmentsToMessage(...args),
                transferAttachmentBetweenMessages: (...args) => chatManager.transferAttachmentBetweenMessages(...args),
                isMessageAttachmentLocked: (...args) => chatManager.isMessageAttachmentLocked(...args),
                removeAttachmentFromMessage: (...args) => chatManager.removeAttachmentFromMessage(...args),
                toggleAttachmentVisibilityInMessage: (...args) => chatManager.toggleAttachmentVisibilityInMessage(...args),
                replaceAttachmentInMessage: (...args) => chatManager.replaceAttachmentInMessage(...args),
                reorderAttachmentsInMessage: (...args) => chatManager.reorderAttachmentsInMessage(...args),
                syncNextUiEmptyStateWithMessages: (...args) => chatManager.syncNextUiEmptyStateWithMessages(...args),
                handleSendMessage: (...args) => chatManager.handleSendMessage(...args),
                updateSendButtonState: mainChatSendOwner.update,
            },
            summarizeTopicFromMessages: (messages, agentName) => {
                if (typeof window.summarizeTopicFromMessages === 'function') return window.summarizeTopicFromMessages(messages, agentName);
                console.error('[MessageRenderer] summarizeTopicFromMessages function not found on window scope.');
                return null;
            },
            handleCreateBranch: selectedMessage => chatManager?.handleCreateBranch(selectedMessage),
        };
        const mainComposition = createMainChatComposition({
            root: chatMessagesDiv,
            messageInput,
            messageRenderer,
            streamProjection: streamManager,
            chatRepository,
            historyPersistence,
            presentationState,
            renderDependencies,
            chatManager,
            flowlockManager: window.flowlockManager,
            currentSelection: currentSelectedItemRef.get,
            currentTopicId: currentTopicIdRef.get,
            chatWindow: window,
            interrupt: mainChatSendOwner.interrupt,
            dispatchTerminal: detail => window.dispatchEvent(new CustomEvent('vcp-chat-stream-terminal', { detail })),
            notifySendStateChanged: (...args) => {
                mainChatSendOwner.update(...args);
                composerContextPressureController?.refresh?.();
            },
            onLiveStreamPressure: payload => composerContextPressureController?.setLiveStream?.(payload),

            showForwardModal,
            provideCapabilities: window.VCPNextShellController?.provideChatCapabilities,
            capabilitySnapshot: () => Object.freeze({
                selectedItem: currentSelectedItemRef.get(),
                topicId: currentTopicIdRef.get(),
            }),
            settings: mainChatSettingsOwner,
            createInternalRenderer: createOwnedInternalChatRenderer,
            disposeCapabilities: async () => {
                activeGroupQueueScopes.clear();
                await mainChatEventBridge?.dispose?.();
                mainChatEventBridge = null;
                await nonStreamingEventConsumer?.dispose?.();
                nonStreamingEventConsumer = null;
                releaseNextUiChatCapabilities?.();
                releaseNextUiChatCapabilities = null;
                const subscriptions = [...ownedRendererSubscriptions].reverse();
                ownedRendererSubscriptions.clear();
                for (const subscription of subscriptions) {
                    try {
                        await subscription.dispose();
                    } catch (error) {
                        console.error('[Renderer] Owned capability disposal failed:', error);
                    }
                }
            },
        });
        mainChatAdapter = mainComposition.adapter;
        mainChatSurface = mainChatAdapter.surface;
        mainChatDomRenderer = mainChatAdapter.domRenderer;
        nonStreamingEventConsumer = createNonStreamingEventConsumer({
            renderTarget: mainChatDomRenderer,
            messageRenderer,
            viewAuthority: { isCurrent: isContextForCurrentChat },
            disposeStream: (messageId, reason) => mainChatAdapter?.disposeStream?.(messageId, reason),
            streamProjection: streamManager,
            onGroupQueueStateChange: ({ groupId, topicId, active }) => {
                const key = toGroupQueueScopeKey(groupId, topicId);
                if (!key) return;
                if (active) activeGroupQueueScopes.add(key);
                else activeGroupQueueScopes.delete(key);
            },
            notifySendStateChanged: mainChatSendOwner.update,
        });
        releaseNextUiChatCapabilities = mainComposition.releaseCapabilities;

    } else {
        console.error('[RENDERER_INIT] messageRenderer module not found!');
    }

    if (window.inputEnhancer) {
        window.inputEnhancer.initializeInputEnhancer({
            messageInput: messageInput,
            dropTargetElement: chatInputCard,
            electronAPI: chatAPI,
            attachedFiles: mainChatAttachmentOwner.ref,
            updateAttachmentPreview: mainChatAttachmentOwner.syncPreview,
            getCurrentAgentId: () => currentSelectedItemRef.get()?.id,
            getConversationOwner: () => {
                const item = currentSelectedItemRef.get();
                return item ? { type: item.type, id: item.id } : null;
            },
            getCurrentTopicId: currentTopicIdRef.get,
            uiHelper: uiHelperFunctions,
            listenerOwner: mainChatDomListenerOwner,
        });
        ownedRendererSubscriptions.add({ dispose: () => window.inputEnhancer.dispose?.() });
    } else {
        console.error('[RENDERER_INIT] inputEnhancer module not found!');
    }

    if (window.ComposerModelSelect) {
        const composerModelSelect = window.ComposerModelSelect.init({
            electronAPI: window.electronAPI || chatAPI,
            selectedItemRef: currentSelectedItemRef,
            nameObserveTarget: currentChatNameH3,
            sendMessageBtn,
            chatManager,
        });
        ownedRendererSubscriptions.add({ dispose: () => composerModelSelect.dispose?.() });
    }

    const inputOptimization = mountInputOptimization({
        button: document.getElementById('optimizeInputBtn'),
        input: messageInput,
        getSettings: getGlobalSettings,
        getAttachments: mainChatAttachmentOwner.get,
        getScope: () => ['agent', 'group'].includes(currentSelectedItemRef.get()?.type)
            ? mainChatStateAuthority.getConversationRevision() : null,
        electronAPI: chatAPI,
        notify: (message, type) => uiHelperFunctions.showToastNotification(message, type),
    });
    inputOptimizationController = inputOptimization;
    ownedRendererSubscriptions.add(inputOptimization);

    composerContextPressureController = mountComposerContextPressure({
        button: document.getElementById('contextPressureBtn'),
        composerCard: chatInputCard,
        input: messageInput,
        getSelectedItem: currentSelectedItemRef.get,
        getTopicId: currentTopicIdRef.get,
        getHistory: mainHistoryRef.get,
        getSettings: getGlobalSettings,
        getAttachments: mainChatAttachmentOwner.get,
        isCompactionBusy: () => chatManager?.isContextCompacting?.() === true,
        getCompactionBlockReason: () => chatManager?.getContextCompactionBlockReason?.(),
        onCompact: () => chatManager?.compactContext?.(),
        watchConversationCurrent,
        followConversationSelection: callback => followConversationSelection(chatManager, callback),
        onExternalSettingsUpdated: chatAPI.onSettingsExternalUpdated,
        notify: (message, type) => uiHelperFunctions.showToastNotification(message, type),
    });
    ownedRendererSubscriptions.add(composerContextPressureController);

    // 「显示提问导航条」设置：关掉时整个卸载（不留观察器），设置加载或保存后按新值挂上或卸下
    let conversationTurnNavigator = null;
    const syncConversationTurnNavigator = () => {
        const enabled = getGlobalSettings().enableTurnNavigator !== false;
        if (enabled === (conversationTurnNavigator !== null)) return;
        if (!enabled) {
            conversationTurnNavigator.dispose();
            conversationTurnNavigator = null;
            return;
        }
        conversationTurnNavigator = createConversationTurnNavigator({
            document,
            messagesRoot: chatMessagesDiv,
            outlineScope: () => [currentSelectedItemRef.get()?.id, currentTopicIdRef.get()],
            readOutline: (...args) => chatAPI.getTopicOutline(...args),
            releaseFollow: () => uiHelperFunctions.releaseChatScrollFollow?.(),
            bookmarkIO: chatAPI.setTurnMark && {
                type: () => currentSelectedItemRef.get()?.type,
                read: scope => chatAPI.getTurnMarks(scope),
                write: (scope, id, color) => chatAPI.setTurnMark(scope, id, color),
                error: () => uiHelperFunctions.showToastNotification('楼层标记读写失败，请检查话题目录和 bookmarks.json。', 'error'),
            },
            onJumpUnavailable: () => uiHelperFunctions.showToastNotification('目标楼层尚未就绪或已变更，请稍后重试。', 'info'),
            onJump: ({ id, assistantIds }) => {
                const selected = currentSelectedItemRef.get();
                if (selected?.type !== 'agent') return;
                const topicId = currentTopicIdRef.get();
                const conversationKey = selected.id && topicId ? `${selected.id}__${topicId}` : '';
                window.VCPContributions?.commands?.execute?.('sidepane.sync-trajectory-turn', {
                    userMessageId: id,
                    assistantIds,
                    conversationKey,
                });
            },
        });
        conversationTurnNavigator.mount();
    };
    syncConversationTurnNavigator();
    if (chatAPI.onTopicActivityChanged) {
        ownedRendererSubscriptions.add(createOwnedPreloadSubscription({
            subscribe: chatAPI.onTopicActivityChanged,
            consume: ({ itemType, itemId, topicId }) => {
                const selected = currentSelectedItemRef.get();
                if (selected?.type === itemType && selected.id === itemId && currentTopicIdRef.get() === topicId) {
                    conversationTurnNavigator?.invalidateOutline();
                }
            },
        }));
    }
    window.addEventListener('global-settings-updated', syncConversationTurnNavigator);
    const handleTypedSettingsCommitted = event => {
        const committedPatch = event?.detail?.patch;
        if (!committedPatch || typeof committedPatch !== 'object' || Object.keys(committedPatch).length === 0) return;
        mainChatSettingsOwner.merge(committedPatch);
        if ('enableInputOptimization' in committedPatch || 'inputOptimizationModel' in committedPatch) inputOptimization.sync();
        if ('enableTurnNavigator' in committedPatch) {
            syncConversationTurnNavigator();
        }
    };
    window.addEventListener('vcp-typed-settings-committed', handleTypedSettingsCommitted);
    ownedRendererSubscriptions.add({ dispose: () => {
        window.removeEventListener('global-settings-updated', syncConversationTurnNavigator);
        window.removeEventListener('vcp-typed-settings-committed', handleTypedSettingsCommitted);
        conversationTurnNavigator?.dispose();
        conversationTurnNavigator = null;
    } });
    const chatBackToBottom = createChatBackToBottom({ document, uiHelper: uiHelperFunctions, messagesRoot: chatMessagesDiv });
    chatBackToBottom.mount();
    ownedRendererSubscriptions.add({ dispose: () => chatBackToBottom.dispose() });
    const chatComposerInset = createChatComposerInset({ document, uiHelper: uiHelperFunctions });
    chatComposerInset.mount();
    ownedRendererSubscriptions.add({ dispose: () => chatComposerInset.dispose() });
    ownedRendererSubscriptions.add(registerComposerCommands({
        win: window,
        messageInput,
        selectedItemRef: currentSelectedItemRef,
        topicIdRef: currentTopicIdRef,
        uiHelper: uiHelperFunctions,
        chatAPI,
        attachedFilesRef: mainChatAttachmentOwner.ref,
        updateAttachmentPreview: mainChatAttachmentOwner.syncPreview,
        getSidePaneController: () => workspaceSidePaneController,
    }));
    if (typeof chatAPI?.onSourceChatHandoff === 'function') {
        ownedRendererSubscriptions.add(createOwnedPreloadSubscription({
            subscribe: chatAPI.onSourceChatHandoff,
            consume: async (envelope) => {
                const requestId = envelope?.requestId;
                let result;
                try {
                    const commands = window.VCPContributions?.commands;
                    const cmd = commands?.get?.('composer.accept-code-context');
                    result = cmd
                        ? await commands.execute('composer.accept-code-context', envelope)
                        : { ok: false, code: 'NO_HANDLER', error: '主窗口尚未就绪。' };
                } catch (error) {
                    result = { ok: false, code: 'HANDLER_ERROR', error: error?.message || String(error) };
                }
                if (requestId && typeof chatAPI.sourceChatHandoffAck === 'function') {
                    await chatAPI.sourceChatHandoffAck(requestId, result).catch(() => {});
                }
            },
        }));
    }

    const insertSharedText = (sharedText, append = false) => {
        if (!messageInput || typeof sharedText !== 'string' || !sharedText) return false;
        const draft = messageInput.value;
        const start = !append && Number.isInteger(messageInput.selectionStart) ? messageInput.selectionStart : draft.length;
        const end = !append && Number.isInteger(messageInput.selectionEnd) ? messageInput.selectionEnd : start;
        const before = draft.slice(0, start);
        const separator = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
        messageInput.setRangeText(`${separator}${sharedText}`, start, end, 'end');
        messageInput.dispatchEvent(new Event('input', { bubbles: true }));
        messageInput.focus();
        uiHelperFunctions?.showToastNotification?.('Loom 页面文本已加入输入框。', 'success');
        return true;
    };
    const createBrowserShareDelivery = () => {
        const item = currentSelectedItemRef.get();
        const topicId = currentTopicIdRef.get();
        if (!item?.id || !topicId || !['agent', 'group'].includes(item.type)) return null;
        return text => {
            const current = currentSelectedItemRef.get();
            return current?.id === item.id && current.type === item.type && currentTopicIdRef.get() === topicId &&
                insertSharedText(text, true);
        };
    };
    const auxiliaryEventOwner = createMainChatAuxiliaryEventOwner({
        subscriptions: {
            loomShareText: chatAPI?.onLoomShareTextToInput,
            logStatus: chatAPI?.onVCPLogStatus,
            logMessage: chatAPI?.onVCPLogMessage,
            groupTopicUpdated: chatAPI?.onVCPGroupTopicUpdated,
        },
        insertSharedText: text => insertSharedText(text),
        consumeLogStatus: statusUpdate => window.notificationRenderer?.updateVCPLogStatus(statusUpdate, vcpLogConnectionStatusDiv),
        consumeLogMessage: logData => {
            if (!window.notificationRenderer) return;
            const computedStyle = getComputedStyle(document.body);
            const themeColors = {
                notificationBg: computedStyle.getPropertyValue('--notification-bg').trim(),
                accentBg: computedStyle.getPropertyValue('--accent-bg').trim(),
                highlightText: computedStyle.getPropertyValue('--highlight-text').trim(),
                borderColor: computedStyle.getPropertyValue('--border-color').trim(),
                primaryText: computedStyle.getPropertyValue('--primary-text').trim(),
                secondaryText: computedStyle.getPropertyValue('--secondary-text').trim()
            };
            // 修复：只传递一个 logData 参数，第二个参数显式传递 null，以匹配 preload 定义
            window.notificationRenderer.renderVCPLogNotification(logData, null, notificationsListUl, themeColors);
        },
        consumeGroupTopicUpdate: async ({ groupId, topicId, newTitle, topics }, lifecycle) => {
            const selectedItem = currentSelectedItemRef.get();
            if (selectedItem?.id !== groupId || selectedItem.type !== 'group') return;
            const config = selectedItem.config || selectedItem;
            if (config) {
                const nextConfig = { ...config };
                const topicIndex = Array.isArray(config.topics)
                    ? config.topics.findIndex(topic => topic.id === topicId)
                    : -1;
                if (topicIndex >= 0) {
                    nextConfig.topics = config.topics.map((topic, index) => (
                        index === topicIndex ? { ...topic, name: newTitle } : topic
                    ));
                } else {
                    nextConfig.topics = topics;
                }
                currentSelectedItemRef.set(selectedItem.config
                    ? { ...selectedItem, config: nextConfig }
                    : { ...selectedItem, ...nextConfig });
            }
            const topicsTabEl = document.getElementById('tabContentTopics');
            const existingRow = topicsTabEl?.querySelector?.(`.topic-item[data-item-type="group"][data-item-id="${groupId}"][data-topic-id="${topicId}"]`);
            if (existingRow) {
                if (existingRow.__topicData && typeof existingRow.__topicData === 'object') {
                    existingRow.__topicData.name = newTitle;
                }
                const isInlineEditing = Boolean(existingRow.querySelector('.topic-title-edit-input'));
                if (!isInlineEditing) {
                    const titleEl = existingRow.querySelector('.topic-title-display, .topic-name');
                    if (titleEl) titleEl.textContent = newTitle;
                    const avatarEl = existingRow.querySelector('img.avatar');
                    if (avatarEl && selectedItem.name) avatarEl.alt = `${selectedItem.name} - ${newTitle}`;
                }
            } else if (topicsTabEl && (topicsTabEl.classList.contains('active') || topicsTabEl.classList.contains('compact-drawer-open'))) {
                const isDragging = Boolean(topicsTabEl.querySelector('.sortable-drag-topic, .sortable-chosen-topic'));
                if (!isDragging) {
                    await window.topicListManager?.loadTopicList?.();
                    if (!lifecycle.isActive()) return;
                }
            }
        },
    });
    auxiliaryEventOwner.mount();
    ownedRendererSubscriptions.add(auxiliaryEventOwner);

    mainChatEventBridge = createMainChatEventBridge({
        chatAPI,
        acceptStreamEvent: eventData => {
            // 侧栏说话状态必须先于当前会话路由更新，后台 Agent/群聊也能保持可见。
            window.itemListManager?.consumeStreamActivityEvent?.(eventData);
            try {
                composerContextPressureController?.acceptPressureEvent(eventData);
            } catch (error) {
                console.warn('[ContextPressure] 更新读数失败', error);
            }
            return mainChatAdapter?.acceptStreamEvent(eventData) === true;
        },
        consumeNonStreamingEvent: eventData => nonStreamingEventConsumer?.consume(eventData),
    });

    // Initialize TopicListManager
    if (window.topicListManager) {
        window.topicListManager.init({
            elements: {
            topicListContainer: tabContentTopics,
            },
            electronAPI: chatAPI,
            chatRepository: chatRepository,
            refs: {
                currentSelectedItemRef,
                currentTopicIdRef,
            },
            topicSelectionReadiness,
            listenerOwner: topicListDomListenerOwner,
            uiManager: window.uiManager,
            itemListManager: window.itemListManager,
            uiHelper: uiHelperFunctions,
            mainRendererFunctions: {
                updateCurrentItemConfig: (newConfig) => {
                    const selectedItem = currentSelectedItemRef.get();
                    currentSelectedItemRef.set(selectedItem?.config
                        ? { ...selectedItem, config: newConfig }
                        : { ...selectedItem, ...newConfig });
                },
                handleTopicDeletion: (remainingTopics, deletionContext) => {
                    if (chatManager) {
                        return chatManager.handleTopicDeletion(remainingTopics, deletionContext);
                    } else {
                        console.error('[TopicListManager] chatManager not available for handleTopicDeletion');
                    }
                },
                // 侧栏晚于话题列表初始化，删话题时再取
                onTopicsDeleted: (deletion) => {
                    mainChatDraftOwner.deleteTopics(deletion);
                    void workspaceSidePaneController?.discardTabsOfDeletedTopics(deletion)
                        .catch(error => console.error('[RENDERER] Failed to drop side pane tabs of deleted topics:', error));
                },
                selectTopic: (topicId) => {
                    if (chatManager) {
                        return chatManager.selectTopic(topicId);
                    } else {
                        console.error('[TopicListManager] chatManager not available for selectTopic');
                    }
                },
            }
        });
    } else {
        console.error('[RENDERER_INIT] topicListManager module not found!');
    }

    // Initialize ChatManager
    if (chatManager) {
        chatManager.init({
            chatContext,
            chatRepository,
            historyMutationAuthority,
            flowlockManager: window.flowlockManager,
            streamConsumerRegistry: mainChatAdapter?.streamRoutes,
            chatDomRenderer: mainChatDomRenderer,
            electronAPI: chatAPI,
            uiHelper: uiHelperFunctions,
            modules: {
                messageRenderer,
                itemListManager: window.itemListManager,
                topicListManager: window.topicListManager,
                groupRenderer: window.GroupRenderer,
                streamManager,
                interruptHandler,
            },
            refs: {
                currentSelectedItemRef,
                currentTopicIdRef,
                currentChatHistoryRef: mainHistoryRef,
                attachedFilesRef: mainChatAttachmentOwner.ref,
                globalSettingsRef: mainChatSettingsOwner.ref,
            },
            elements: {
                chatMessagesDiv: chatMessagesDiv,
                currentChatNameH3: currentChatNameH3,
                currentItemActionBtn: currentItemActionBtn,
                clearCurrentChatBtn: clearCurrentChatBtn,
                messageInput: messageInput,
                sendMessageBtn: sendMessageBtn,
                attachFileBtn: attachFileBtn,
            },
            mainRendererFunctions: {
                displaySettingsForItem: () => window.settingsManager.displaySettingsForItem(),
                updateAttachmentPreview: mainChatAttachmentOwner.syncPreview,
                updateInactiveDraft: mainChatDraftOwner.updateInactiveDraft,
                // This is no longer needed as chatManager will call messageRenderer's summarizer
            },
            notifySendStateChanged: (...args) => {
                mainChatSendOwner.update(...args);
                composerContextPressureController?.refresh?.();
            }
        });
        messageRenderer.setContextMenuDependencies({
            compactContext: options => chatManager.compactContext(options),
            isContextCompacting: () => chatManager.isContextCompacting(),
        });
        ownedRendererSubscriptions.add(chatManager);
        ownedRendererSubscriptions.add({ dispose: chatManager.onSelectionIntent(scope => mainChatDraftOwner.syncScope(scope)) });
        ownedRendererSubscriptions.add({ dispose: chatManager.onSelectionChange(scope => mainChatDraftOwner.syncScope(scope)) });
        ownedRendererSubscriptions.add({ dispose: () => window.topicListManager.dispose?.() });
        window.dispatchEvent(new CustomEvent('vcp-main-chat-commands-configure', { detail: {
            chatManager,
            capabilities: {
                uiHelper: uiHelperFunctions,
                uiManager: window.uiManager,
                itemListManager: window.itemListManager,
                filterManager: window.filterManager,
                notificationRenderer: window.notificationRenderer,
                appearanceStudio: window.VCPAppearanceStudio,
                topTabManager: window.topTabManager,
                closeGuard: async () => {
                    const hasRendererActive = Boolean(
                        chatManager.hasActiveWork?.()
                        || workspaceSidePaneController?.hasActiveChatWork?.()
                        || (streamManager?.getStreamDiagnostics?.()?.activeMessageIds?.length > 0)
                        || activeGroupQueueScopes.size > 0
                    );
                    const result = await chatAPI.requestMainWindowClose(hasRendererActive ? 'busy' : 'idle');
                    if (result === 'hidden' || result === 'quitting') return true;
                    if (result !== 'confirm') throw new Error('主窗口关闭请求未获批准。');
                    const modal = window.VCPCloseConfirmModal;
                    if (typeof modal?.promptActiveChatCloseConfirm !== 'function') throw new Error('关闭确认窗尚未就绪。');
                    const choice = await modal.promptActiveChatCloseConfirm({
                        allowMinimizeToTray: typeof chatAPI?.minimizeToTray === 'function',
                    });
                    if (choice === 'minimize-to-tray') {
                        chatAPI.minimizeToTray();
                        return true;
                    }
                    if (choice !== 'close') return false;
                    const confirmed = await chatAPI.requestMainWindowClose('confirmed');
                    if (confirmed !== 'quitting') throw new Error('主窗口退出请求未获批准。');
                    return true;
                },
            },
        } }));
    } else {
        console.error('[RENDERER_INIT] chatManager module not found!');
    }


    // Initialize Settings Manager
    if (window.settingsManager) {
        window.settingsManager.init({
            electronAPI: chatAPI,
            uiHelper: uiHelperFunctions,
            messageRenderer,
            refs: {
                currentSelectedItemRef,
                currentTopicIdRef,
                currentChatHistoryRef: mainHistoryRef,
            },
            elements: {
                agentSettingsContainer: document.getElementById('agentSettingsContainer'),
                groupSettingsContainer: document.getElementById('groupSettingsContainer'),
                selectItemPromptForSettings: document.getElementById('selectAgentPromptForSettings'),
                itemSettingsContainerTitle: document.getElementById('agentSettingsContainerTitle'),
                selectedItemNameForSettingsSpan: document.getElementById('selectedAgentNameForSettings'),
                deleteItemBtn: document.getElementById('deleteAgentBtn'),
                agentSettingsForm: document.getElementById('agentSettingsForm'),
                editingAgentIdInput: document.getElementById('editingAgentId'),
                agentNameInput: document.getElementById('agentNameInput'),
                agentAvatarInput: document.getElementById('agentAvatarInput'),
                agentAvatarPreview: document.getElementById('agentAvatarPreview'),
                // agentSystemPromptTextarea removed - now using PromptManager
                agentModelInput: document.getElementById('agentModel'),
                agentTemperatureInput: document.getElementById('agentTemperature'),
                agentContextTokenLimitInput: document.getElementById('agentContextTokenLimit'),
                agentMaxOutputTokensInput: document.getElementById('agentMaxOutputTokens'),
                // Model selection elements
                openModelSelectBtn: openModelSelectBtn,
                modelSelectModal: modelSelectModal,
                modelList: modelList,
                modelSearchInput: modelSearchInput,
                refreshModelsBtn: refreshModelsBtn,
                topicSummaryModelInput: document.getElementById('topicSummaryModel'),
                openTopicSummaryModelSelectBtn: document.getElementById('openTopicSummaryModelSelectBtn'),
                // TTS Elements
                agentTtsVoiceSelect: document.getElementById('agentTtsVoice'),
                refreshTtsModelsBtn: document.getElementById('refreshTtsModelsBtn'),
                agentTtsSpeedSlider: document.getElementById('agentTtsSpeed'),
                ttsSpeedValueSpan: document.getElementById('ttsSpeedValue'),
            },
            mainRendererFunctions: {
                setCroppedFile: uiHelperFunctions.setCroppedFile,
                getCroppedFile: uiHelperFunctions.getCroppedFile,
                updateChatHeader: (text) => {
                    if (!currentChatNameH3) return;
                    if (window.vcpChatHeader && typeof text === 'string') window.vcpChatHeader.setTitle({ classic: text });
                    else currentChatNameH3.textContent = text;
                },
                onItemDeleted: async (deletedItem) => {
                    if (deletedItem) mainChatDraftOwner.deleteItem(deletedItem);
                    chatManager.displayNoItemSelected();
                    await window.itemListManager.loadItems();
                }
            }
        });

        // Pre-warm PromptManager to avoid first-click delay (Singleton Pattern)
        if (window.settingsManager.prewarmPromptManager) {
            window.settingsManager.prewarmPromptManager();
        }
    } else {
        console.error('[RENDERER_INIT] settingsManager module not found!');
    }

    try {
        setupChatPresentationQuickSwitcher();
        try {
            await loadAndApplyGlobalSettings();
        } catch (error) {
            // Do not leave the startup gate closed if settings IPC fails.
            console.error('[RENDERER_INIT] Failed to load global settings:', error);
            startupThemeGate.release({ mode: 'system', message: error?.message || '设置加载失败，已使用系统主题' });
        }
        await window.itemListManager.loadItems(); // Load both agents and groups
        await mainChatDraftOwner.hydrate();
        await chatManager.restoreLastOpenState(getGlobalSettings());

        // Initialize UI Manager after settings are loaded to ensure correct theme, widths, etc.
        if (window.uiManager) {
            ownedRendererSubscriptions.add({ dispose: () => window.uiManager.dispose?.() });
            await window.uiManager.init({
                electronAPI: chatAPI,
                refs: {
            globalSettingsRef: mainChatSettingsOwner.ref,
                },
                listenerOwner: mainChatDomListenerOwner,
                settingsManager: window.settingsManager,
                itemListManager: window.itemListManager,
                uiHelper: uiHelperFunctions,
                elements: {
                    leftSidebar: document.querySelector('.sidebar'),
                    rightNotificationsSidebar: document.getElementById('notificationsSidebar'),
                    vcpSidePane,
                    resizerLeft: document.getElementById('resizerLeft'),
                    resizerRight: document.getElementById('resizerRight'),
                    sidebarTabButtons: sidebarTabButtons,
                    sidebarTabContents: sidebarTabContents,
                }
            });
        } else {
            console.error('[RENDERER_INIT] uiManager module not found!');
        }

        // 右侧工作区侧栏：通知 + 辅助对话
        // 侧栏起不来只影响侧栏：后面的过滤器、事件绑定（发送按钮等）照常初始化
        try {
            workspaceSidePaneController = initWorkspaceSidePane({
                document,
                window,
                elements: {
                    root: vcpSidePane,
                    resizerHandle: resizerRight,
                    tabList: sidePaneTabs,
                    contentContainer: sidePaneContentContainer,
                    toggleNotificationsBtn,
                    notificationsPanel: notificationsSidebar,
                    toggleChatBtn: toggleSidePaneChatBtn,
                    closeBtn: closeSidePaneBtn,
                    addBtn: addSidePaneChatBtn,
                },
                chatAPI,
                chatRepository,
                chatManager,
                uiHelper: uiHelperFunctions,
                createRenderer: createOwnedInternalChatRenderer,
                createBrowserShareDelivery,
                settingsRef: mainChatSettingsOwner.ref,
                selectedItemRef: currentSelectedItemRef,
                topicIdRef: currentTopicIdRef,
                historyRef: mainHistoryRef,
                subscriptions: ownedRendererSubscriptions,
            });
        } catch (error) {
            console.error('[RENDERER_INIT] Failed to initialize the side pane:', error);
            uiHelperFunctions?.showToastNotification?.(`侧栏初始化失败：${error?.message || '未知错误'}`, 'error');
        }

        // Initialize Filter Manager
        if (window.filterManager) {
            window.filterManager.init({
                electronAPI: chatAPI,
                uiHelper: uiHelperFunctions,
                refs: {
                    globalSettingsRef: mainChatSettingsOwner.ref,
                }
            });
        } else {
            console.error('[RENDERER_INIT] filterManager module not found!');
        }

        setupEventListeners({
            chatMessagesDiv, sendMessageBtn, messageInput, attachFileBtn, globalSettingsBtn,
            globalSettingsForm, userAvatarInput,
            currentItemActionBtn, toggleNotificationsBtn,
            notificationsSidebar, agentSearchInput, leftSidebar,
            openTranslatorBtn: document.getElementById('openTranslatorBtn'),
            openNotesBtn: document.getElementById('openNotesBtn'),
            openMusicBtn: document.getElementById('openMusicBtn'),
            openCanvasBtn: document.getElementById('openCanvasBtn'),
            toggleAssistantBtn, toggleSidebarModeBtn,
            voiceChatBtn: document.getElementById('voiceChatBtn'),
            enableContextSanitizerCheckbox: document.getElementById('enableContextSanitizer'),
            contextSanitizerDepthContainer: document.getElementById('contextSanitizerDepthContainer'),
            addNetworkPathBtn: document.getElementById('addNetworkPathBtn'),
            refs: {
                currentSelectedItem: currentSelectedItemRef,
                currentTopicId: currentTopicIdRef,
                globalSettings: mainChatSettingsOwner.ref,
                attachedFiles: mainChatAttachmentOwner.ref,
                currentChatHistory: mainHistoryRef,
            },
            uiHelperFunctions,
            chatManager,
            messageRenderer,
            historyMutationAuthority,
            itemListManager: window.itemListManager,
            settingsManager: window.settingsManager,
            uiManager: window.uiManager,
            topicListManager: window.topicListManager,
            getCroppedFile: uiHelperFunctions.getCroppedFile,
            setCroppedFile: uiHelperFunctions.setCroppedFile,
            updateAttachmentPreview: mainChatAttachmentOwner.syncPreview,
            filterAgentList: uiHelperFunctions.filterAgentList,
            addNetworkPathInput: uiHelperFunctions.addNetworkPathInput,
            sendButtonAction: mainChatSendOwner.handleAction,
            notifySendStateChanged: mainChatSendOwner.update,
            normalizeChatPresentationMode,
            applyChatPresentationMode,
            applyChatBubbleLayoutSettings,
            syncSettingsToUI: mainChatSettingsPresentationOwner.syncSettingsToUI,
            getAppearance: () => window.VCPAppearance,
            listenerOwner: mainChatDomListenerOwner
        });

        // A visible DOM shell is not enough to call the desktop interactive:
        // template-backed modals and settings actions depend on the listeners
        // registered above.  Expose one explicit readiness point for startup
        // diagnostics and isolated Electron smoke tests.
        document.documentElement.dataset.vcpRendererReady = 'true';
        window.dispatchEvent(new CustomEvent('vcp-renderer-ready'));
        // 同一时刻通知主进程，作为启动标记里的 renderer-ready（lifecycle:get-main-snapshot.launch）
        window.electronAPI?.markRendererReady?.();

        // Emoticon panel event listener
        if (attachFileBtn && emoticonTriggerBtn && window.emoticonManager) {
            const syncEmoticonTriggerButton = () => {
                emoticonTriggerBtn.disabled = attachFileBtn.disabled;
            };

            const openEmoticonPanel = (e) => {
                e.preventDefault();
                if (emoticonTriggerBtn.disabled) return;
                window.emoticonManager.togglePanel(emoticonTriggerBtn);
            };

            mainChatDomListenerOwner.add(emoticonTriggerBtn, 'click', openEmoticonPanel);
            mainChatDomListenerOwner.add(emoticonTriggerBtn, 'contextmenu', openEmoticonPanel);

            const emoticonTriggerObserver = mainChatDomListenerOwner.own(new MutationObserver(syncEmoticonTriggerButton));
            emoticonTriggerObserver.observe(attachFileBtn, {
                attributes: true,
                attributeFilter: ['disabled']
            });

            syncEmoticonTriggerButton();
        }

        window.topicListManager.setupTopicSearch(); // Ensure this is called after DOM for topic search input is ready
        if(messageInput) uiHelperFunctions.autoResizeTextarea(messageInput);

        if (quickNewTopicBtn) {
            mainChatDomListenerOwner.add(quickNewTopicBtn, 'click', () => {
                if (window.TavernManager?.togglePopover) {
                    window.TavernManager.togglePopover(quickNewTopicBtn);
                }
            });
        }

        // Set default view if no item is selected
        if (!currentSelectedItemRef.get()?.id) {
            chatManager.displayNoItemSelected();
        }
 
        // Initialize Search Manager
        if (searchManager) {
            searchManager.init({
                electronAPI: chatAPI,
                chatRepository,
                uiHelper: uiHelperFunctions,
                refs: {
                    currentSelectedItemRef,
                    currentTopicIdRef,
                },
                modules: {
                    chatManager,
                }
            });
        } else {
            console.error('[RENDERER_INIT] searchManager module not found!');
        }

       // Emoticon URL fixer is now initialized within messageRenderer
        topicSelectionReadiness.setReady(true);

        const pendingTopicSelection = topicSelectionReadiness.takePending();
        if (pendingTopicSelection && chatManager) {
            const pending = pendingTopicSelection;
            const selectedItem = currentSelectedItemRef.get();
            const matchesCurrentItem =
                selectedItem &&
                selectedItem.id === pending.itemId &&
                selectedItem.type === pending.itemType;

            if (matchesCurrentItem) {
                Promise.resolve(chatManager.selectTopic(pending.topicId)).catch((error) => {
                    console.error('[Renderer] Failed to replay pending topic selection:', error);
                });
            }
        }
    } catch (error) {
        topicSelectionReadiness.setReady(false);
        console.error('Error during DOMContentLoaded initialization:', error);
        startupThemeGate.release({
            mode: 'system',
            message: `初始化失败，已使用系统主题：${error?.message || '未知错误'}`,
        });
        if (chatMessagesDiv) {
            chatMessagesDiv.innerHTML = `<div class="message-item system">初始化失败: ${error?.message || '未知错误'}</div>`;
        }
    }

    // --- Agent Settings Reload Listener ---
    if (chatAPI?.onReloadAgentSettings) {
        ownedRendererSubscriptions.add(createOwnedPreloadSubscription({
            subscribe: chatAPI.onReloadAgentSettings,
            consume: async ({ agentId }, lifecycle) => {
            console.log('[Renderer] Received reload-agent-settings event for agent:', agentId);
            if (window.settingsManager && typeof window.settingsManager.reloadAgentSettings === 'function') {
                const result = await window.settingsManager.reloadAgentSettings(agentId);
                if (!lifecycle.isActive()) return;
                if (result.success && !result.skipped) {
                    console.log('[Renderer] Agent settings reloaded successfully');
                    uiHelperFunctions.showToastNotification('设置已自动更新', 'success');
                } else if (result.skipped) {
                    console.log('[Renderer] Agent settings reload skipped (not currently editing)');
                }
            }
            },
        }));
        console.log('[Renderer] Agent settings reload listener initialized');
    }
    
    // --- TTS Audio Playback and Visuals ---
    ttsSurfaceOwner.mount();
    ownedRendererSubscriptions.add({ dispose: () => ttsSurfaceOwner.dispose() });
    // --- File Watcher Listener ---
    ownedRendererSubscriptions.add(createOwnedPreloadSubscription({
        subscribe: chatAPI.onHistoryFileUpdated,
        consume: async ({ agentId, topicId, path }, lifecycle) => {
        const selectedItem = currentSelectedItemRef.get();
        if (selectedItem?.id === agentId && currentTopicIdRef.get() === topicId) {
            console.log('[Renderer] Active chat history was modified externally. Syncing...');
            if (!lifecycle.isActive()) return;
            uiHelperFunctions.showToastNotification("聊天记录已同步。", "info");
            if (chatManager && typeof chatManager.syncHistoryFromFile === 'function') {
                await chatManager.syncHistoryFromFile(agentId, selectedItem.type, topicId);
                if (lifecycle.isActive() && currentSelectedItemRef.get()?.id === agentId && currentTopicIdRef.get() === topicId) {
                    conversationTurnNavigator?.invalidateOutline();
                }
            }
        }
        },
    }));

    const admissionQueueView = createTopicAdmissionQueueView({
        parent: chatInputCard,
        before: chatInputCard.firstChild,
        api: chatAPI,
        getScope: () => {
            const selected = currentSelectedItemRef.get();
            return selected?.id && currentTopicIdRef.get() ? {
                itemType: selected.type, itemId: selected.id, topicId: currentTopicIdRef.get(),
            } : null;
        },
        notify: (message, type) => uiHelperFunctions.showToastNotification(message, type),
    });
    const returnedMessages = createReturnedMessageReceiver({
        api: chatAPI, restore: chatManager.restoreSentDrafts, flush: mainChatDraftOwner.flushChanges,
    });
    const syncAdmissionHistory = async (scope, syncOptions = undefined) => {
        const selected = currentSelectedItemRef.get();
        if (selected?.id === scope.itemId && selected.type === scope.itemType
            && currentTopicIdRef.get() === scope.topicId) {
            await chatManager.syncHistoryFromFile(scope.itemId, scope.itemType, scope.topicId, syncOptions);
        }
    };
    const stopAdmissionCommitted = chatAPI.onTopicAdmissionCommitted(({ scope, message }) => {
        // 气泡已经在了，用主进程带回的那条核对即可。
        if (chatManager.confirmOptimisticSend(scope, message)) return;
        syncAdmissionHistory(scope).catch(error => console.error('[Admission] sync failed', error));
    });
    const stopAdmissionOptimistic = chatAPI.onTopicAdmissionChanged(chatManager.reconcileOptimisticSends);
    const stopAdmissionAdvance = chatAPI.onTopicAdmissionAdvance(request => {
        void (async () => {
            let acknowledged = false;
            let placeholder = null;
            let streaming = false;
            const isVisible = () => {
                const selected = currentSelectedItemRef.get();
                return selected?.id === request.scope.itemId && selected.type === request.scope.itemType
                    && currentTopicIdRef.get() === request.scope.topicId;
            };
            const removeThinking = async () => {
                if (placeholder && isVisible()
                    && mainHistoryRef.get().some(message => message.id === placeholder.id && message.isThinking)) {
                    await messageRenderer.removeMessageById(placeholder.id, false);
                }
            };
            try {
                const operation = await prepareTopicAdmissionSingleChat({
                    request, api: chatAPI, settings: mainChatSettingsOwner.get(),
                    createRequestTextOptions: chatManager.createRequestTextOptions,
                    persistAssistant: async (scope, message) => {
                        const result = await chatRepository.persistAssistant(scope, message);
                        if (!result?.success) throw new Error(result?.error || '终稿保存失败');
                        return result;
                    },
                    onStarting: async value => {
                        placeholder = value.message;
                        streaming = value.streaming;
                        // 要回的那条已在界面上时，不为它重读整份历史。
                        if (!mainHistoryRef.get().some(message => message.id === request.messageId)) {
                            await syncAdmissionHistory(request.scope);
                        }
                        if (streaming) {
                            await mainChatAdapter.startStream({ ...placeholder, streamOperationId: placeholder.id });
                        } else if (isVisible()) {
                            mainHistoryRef.set([...mainHistoryRef.get(), placeholder]);
                            const item = await messageRenderer.renderMessage(placeholder);
                            if (!isVisible()) item?.remove?.();
                        }
                        mainChatSendOwner.update();
                    },
                    onCommitted: async scope => {
                        if (!streaming) await removeThinking();
                        await syncAdmissionHistory(scope, (!streaming && placeholder?.id)
                            ? { autoRepairMessageId: placeholder.id }
                            : undefined);
                    },
                    onFinalized: event => window.flowlockManager?.handleFinalizedMessage?.(event),
                });
                const receipt = await chatAPI.topicAdmissionAck(request.token);
                if (!receipt?.success) return;
                acknowledged = true;
                window.flowlockManager?.adoptRelayMessage?.(
                    request.scope.itemId, request.scope.topicId, operation.messageId, request.relayFrom);
                await operation.start();
            } catch (error) {
                const detail = error.message || String(error);
                if (placeholder) {
                    if (streaming) {
                        mainChatAdapter.acceptStreamEvent({
                            type: 'error', messageId: placeholder.id, context: placeholder.context, error: detail,
                        });
                    } else {
                        await removeThinking();
                    }
                    mainChatSendOwner.update();
                }
                // ACK transfers execution ownership; rejection after this point is not proof of no dispatch.
                if (acknowledged) await chatAPI.topicAdmissionUncertain(request.scope, request.token, detail);
                else await chatAPI.topicAdmissionAck(request.token, detail);
                console.error('[Admission] advance paused', error);
            }
        })().catch(error => console.error('[Admission] failure reporting failed', error));
    });
    const stopAdmissionSelection = chatManager.onSelectionChange(() => admissionQueueView.selectionChanged());
    ownedRendererSubscriptions.add({
        dispose() {
            stopAdmissionSelection();
            stopAdmissionCommitted();
            stopAdmissionOptimistic?.();
            stopAdmissionAdvance();
            admissionQueueView.dispose();
            returnedMessages.dispose();
        },
    });
    admissionQueueView.refresh().catch(error => console.error('[Admission] queue load failed', error));
    returnedMessages.refresh().catch(error => console.error('[Admission] returned messages', error));

    // --- Initialize Flowlock Module ---
    if (window.initializeFlowlockIntegration) {
        window.initializeFlowlockIntegration({
            chatManager,
            historyMutationAuthority,
            settings: mainChatSettingsOwner,
            listenerOwner: mainChatDomListenerOwner,
        });
        console.log('[Renderer] Flowlock integration initialized.');
    } else {
        console.warn('[Renderer] Flowlock integration function not found.');
    }

    // Flowlock command/request ownership is provided by MainChatFlowlockOwner.


    const flowlockOwner = createMainChatFlowlockOwner({
        subscriptions: { command: chatAPI?.onFlowlockCommand, request: chatAPI?.onFlowlockRequest },
        flowlockManager: window.flowlockManager,
        getSelectedItem: currentSelectedItemRef.get,
        messageInput,
        uiHelperFunctions: window.uiHelperFunctions,
        sendResponse: (commandData, responseData) => {
            if (!commandData?.requestId || !chatAPI?.sendFlowlockRpcResponse) return;
            chatAPI.sendFlowlockRpcResponse({ requestId: commandData.requestId, ok: responseData?.success !== false, data: responseData?.success === false ? undefined : responseData, error: responseData?.success === false ? responseData.error : undefined });
        },
    });
    flowlockOwner.mount();
    ownedRendererSubscriptions.add(flowlockOwner);

});

function loadAndApplyGlobalSettings() { return mainChatSettingsPresentationOwner.loadAndApply(); }


function applyInitialThemeClass(mode) { mainChatThemeOwner.applyInitialTheme(mode); }


function normalizeChatPresentationMode(mode) { return mainChatSettingsPresentationOwner.normalizePresentation(mode); }
function applyChatPresentationMode(mode, options = {}) { return mainChatSettingsPresentationOwner.applyPresentation(mode, options); }
function setupChatPresentationQuickSwitcher() { return mainChatSettingsPresentationOwner.setupPresentationQuickSwitcher(); }
function applyChatBubbleLayoutSettings(settings = getGlobalSettings()) { return mainChatSettingsPresentationOwner.applyLayoutSettings(settings); }
function syncGlobalSettingsToUI() { return mainChatSettingsPresentationOwner.syncSettingsToUI(); }

// --- Chat Functionality ---
// --- UI Event Listeners & Helpers ---
// These functions have been moved to modules/ui-helpers.js

// This function has been moved to modules/ui-helpers.js
 
let markedInstance;
if (window.marked && typeof window.marked.Marked === 'function') { // Ensure Marked is a constructor
    try {
        markedInstance = new window.marked.Marked({
            gfm: true,              // 启用 GitHub Flavored Markdown
            tables: true,           // 启用表格支持
            breaks: true,          // 🟢 自动将换行符转换为 <br>
            pedantic: false,        // 不使用严格的 Markdown 规则
            sanitize: false,        // 不清理 HTML（允许内嵌 HTML）
            smartLists: true,       // 使用更智能的列表行为
            smartypants: false      // 不使用智能标点符号
        });
        // Optional: Add custom processing like quote spans if needed
    } catch (err) {
        console.warn("Failed to initialize marked, using basic fallback.", err);
        markedInstance = { parse: (text) => `<p>${String(text || '').replace(/\n/g, '<br>')}</p>` };
    }
} else {
    console.warn("Marked library not found or not in expected format, Markdown rendering will be basic.");
    markedInstance = { parse: (text) => `<p>${String(text || '').replace(/\n/g, '<br>')}</p>` };
}

// Helper to get a centrally stored cropped file (agent, group, or user)
// These functions are now part of modules/ui-helpers.js and are accessed via uiHelperFunctions

// Forward modal ownership is provided by ForwardMessageOwner.
