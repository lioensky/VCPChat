import { mountMainChatCore } from './modules/renderer/mainChatCoreSubscription.js';
import { mountAttachmentInteractions } from './modules/renderer/mainAttachmentInteractions.js';
import { toTopic } from './modules/renderer/chatCoreClient.js';
import { createInternalChatRendererFactory } from './modules/renderer/internalChatRenderer.js';
import { createChatHistoryMutationAuthority } from './modules/chat/chatHistoryMutationAuthority.js';
import { createStreamTransientHistory } from './modules/chat/streamTransientHistory.js';
import { createMessageRenderer } from './modules/messageRenderer.js';
import { createStreamProjection } from './modules/renderer/streamManager.js';
import { unconfirmedSubmits } from './modules/renderer/unconfirmedSubmits.js';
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
} from './modules/renderer/attachmentSortable.js';
import { getSharedAttachmentTransferCoordinator } from './modules/renderer/attachmentTransferCoordinator.js';
import { mountInputOptimization } from './modules/renderer/inputOptimization.js';
import { mountComposerContextPressure } from './modules/renderer/composerContextPressure.js';
import { createMainChatSendOwner } from './modules/renderer/mainChatSendOwner.js';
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
    subscribeHistoryChange: watchConversationHistory,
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
        onSelectionChange: () => {
            composerContextPressureController?.refresh?.();
            reportViewedTopic();
        },
    }
);
// 主进程只用它判断“这条回复的系统通知是否多余”：把正在看的话题报上去，变了才报。
let reportedViewedTopic = '';
function reportViewedTopic() {
    const scope = currentChatScope();
    const topic = scope ? toTopic(scope) : null;
    const key = JSON.stringify(topic);
    if (key === reportedViewedTopic) return;
    reportedViewedTopic = key;
    (window.chatAPI || window.electronAPI)?.chatCoreViewing?.(topic);
}
const currentSelectedItemRef = mainChatStateAuthority.selectedItemRef;
const currentTopicIdRef = mainChatStateAuthority.topicIdRef;
const mainHistoryRef = mainChatStateAuthority.historyRef;
const topicSelectionReadiness = createTopicSelectionReadiness();
const chatAPI = window.chatAPI || window.electronAPI;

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
    agentModelInput, agentTemperatureInput,
    agentContextTokenLimitInput, agentMaxOutputTokensInput,
    selectItemPromptForSettings, deleteItemBtn, currentItemActionBtn,
    clearCurrentChatBtn, toggleNotificationsBtn, notificationsSidebar,
    vcpLogConnectionStatusDiv, notificationsListUl, sidebarTabButtons,
    sidebarTabContents, tabContentTopics,
    leftSidebar, rightNotificationsSidebar, resizerLeft, resizerRight,
    agentSearchInput, toggleAssistantBtn, toggleSidebarModeBtn, openModelSelectBtn,
    vcpSidePane, sidePaneTabs, sidePaneContentContainer,
    toggleSidePaneChatBtn, closeSidePaneBtn, addSidePaneChatBtn,
} = createMainChatDomBindings(document);
let inviteAgentButtonsContainerElement;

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
    watchConversationHistory,
} from './modules/ui-system/sources/conversation-current.js';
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
let chatCoreClient = null;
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
    // 草稿清空后，它带着的“没等到答复的提交”记录不再用：之后再写的是新消息
    onDraftCleared: scope => unconfirmedSubmits().forget(toTopic(scope)),
    autoResize: () => uiHelperFunctions?.autoResizeTextarea?.(messageInput),
    notifySendStateChanged: () => mainChatSendOwner?.update?.(),
    syncInputOptimization: () => {
        inputOptimizationController?.sync?.();
        composerContextPressureController?.refresh?.();
    },
    chatAPI,
});

mountAttachmentInteractions({
    currentSelectedItemRef, currentTopicIdRef, mainChatAttachmentOwner,
    chatManager, uiHelperFunctions, chatAPI, chatInputCard,
    attachmentPreviewArea, attachFileBtn, ownedRendererSubscriptions
});
const hasSubstantiveComposerText = () => {
    const trimmed = messageInput.value.trim();
    if (!trimmed) return false;
    if (chatManager?.isCanvasAutoFillActive?.() && trimmed === '{{VCPChatCanvas}}') return false;
    return true;
};
function currentChatScope() {
    const selected = currentSelectedItemRef.get();
    const topicId = currentTopicIdRef.get();
    return selected?.id && topicId ? { itemType: selected.type, itemId: selected.id, topicId } : null;
}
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
    getChatManager: () => chatManager,
    notify: (message, type) => uiHelperFunctions?.showToastNotification?.(message, type),
    // 群聊进行中的一轮（聊天核心的 queues.round）：两位成员之间没有回复在流时，按钮仍是“停止”
    getGroupRound: (groupId, topicId) => chatCoreClient?.roundOf({ itemType: 'group', itemId: groupId, topicId }) || null,
    // 发出后多久内按停止算“发错了”，连同提问一起撤回、放回输入框
    getRetractWindowMs: () => {
        const seconds = Number(mainChatSettingsOwner.get()?.stopRetractSeconds);
        return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 3000;
    },
    // 主动停止后空输入框点发送，走现有续写；心流锁开着时不续写，按普通发送处理
    continueReply: () => {
        if (window.flowlockManager?.isAgentLocked?.(currentSelectedItemRef.get()?.id)) return false;
        return window.handleContinueWriting?.('') ?? false;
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

const createOwnedInternalChatRenderer = createInternalChatRendererFactory({
    currentSelectedItemRef, currentTopicIdRef, getGlobalSettings, chatRepository,
    historyMutationAuthority, uiHelperFunctions, chatAPI, getMarked: () => markedInstance,
});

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
            messageInput,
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
                unconfirmedSubmits: unconfirmedSubmits(),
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
    } else {
        console.error('[RENDERER_INIT] GroupRenderer module not found!');
    }

    // Initialize other modules after GroupRenderer, in case they depend on its setup
    if (messageRenderer) {
        interruptHandler.initialize(chatAPI);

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
            // 主窗口的话题命名在主进程（topicAutoTitle）；这一项只为满足渲染依赖的形状。
            summarizeTopicFromMessages: async () => null,
            handleCreateBranch: selectedMessage => chatManager?.handleCreateBranch(selectedMessage),
        };
        const mainComposition = createMainChatComposition({
            root: chatMessagesDiv,
            messageInput,
            messageRenderer,
            streamProjection: streamManager,
            chatRepository,
            presentationState,
            renderDependencies,
            chatManager,
            currentSelection: currentSelectedItemRef.get,
            currentTopicId: currentTopicIdRef.get,
            chatWindow: window,
            interrupt: mainChatSendOwner.interrupt,
            showForwardModal,
            provideCapabilities: window.VCPNextShellController?.provideChatCapabilities,
            capabilitySnapshot: () => Object.freeze({
                selectedItem: currentSelectedItemRef.get(),
                topicId: currentTopicIdRef.get(),
            }),
            settings: mainChatSettingsOwner,
            createInternalRenderer: createOwnedInternalChatRenderer,
            disposeCapabilities: async () => {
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
        mainChatDomRenderer = mainComposition.domRenderer;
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
                subscribe: chatAPI.onTurnMarksChanged,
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
                        || (streamManager.getDiagnostics().activeMessageIds.length > 0)
                        || Boolean(chatCoreClient?.roundOf(currentChatScope()))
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
                agentSettingsContainer,
                groupSettingsContainer: document.getElementById('groupSettingsContainer'),
                selectItemPromptForSettings,
                itemSettingsContainerTitle,
                selectedItemNameForSettingsSpan,
                deleteItemBtn,
                agentSettingsForm,
                editingAgentIdInput,
                agentNameInput,
                agentAvatarInput,
                agentAvatarPreview,
                // agentSystemPromptTextarea removed - now using PromptManager
                agentModelInput,
                agentTemperatureInput,
                agentContextTokenLimitInput,
                agentMaxOutputTokensInput,
                // Model selection elements
                openModelSelectBtn: openModelSelectBtn,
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

    // 聊天核心的视图订阅、排队行与回复后的附带效果。在恢复上次话题之前调用：
    // 这样选中话题的那一刻就能订阅，进行中的回复不用等整段历史渲染完。
    const startChatCore = () => {
        chatCoreClient = mountMainChatCore({
            chatInputCard, chatAPI, currentChatScope, currentSelectedItemRef,
            currentTopicIdRef, uiHelperFunctions, chatManager, chatMessagesDiv,
            ownedRendererSubscriptions, messageInput, messageRenderer, mainHistoryRef,
            mainChatSendOwner, streamManager, mainChatDraftOwner, chatRepository,
            composerContextPressureController,
        });
    };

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
        startChatCore();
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
                    leftSidebar,
                    rightNotificationsSidebar,
                    vcpSidePane,
                    resizerLeft,
                    resizerRight,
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

    // 订阅在恢复上次话题之前就开始了；那一步失败时在这里补上。
    if (!chatCoreClient) startChatCore();
    // 到这里侧栏页签、话题列表等都已接好才公开：外部（验收脚本、插件）把它当作“窗口启动完成”的标志。
    window.chatCoreClient = chatCoreClient;

    // --- Initialize Flowlock Module ---
    if (window.initializeFlowlockIntegration) {
        window.initializeFlowlockIntegration({
            chatManager,
            listenerOwner: mainChatDomListenerOwner,
        });
        console.log('[Renderer] Flowlock integration initialized.');
    } else {
        console.warn('[Renderer] Flowlock integration function not found.');
    }

    // 插件对输入框的远程指令由 MainChatFlowlockOwner 处理；心流锁的启停在主进程。


    const flowlockOwner = createMainChatFlowlockOwner({
        subscriptions: { command: chatAPI?.onFlowlockCommand, request: chatAPI?.onFlowlockRequest },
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
