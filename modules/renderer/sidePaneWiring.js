import { createSidePaneController } from '../ui-system/side-pane/side-pane-controller.js';
import { createSideChatWiring } from './sideChatWiring.js';
import { createFloatingSelectionButton } from './floatingSelectionButton.js';
import { createSidePaneLauncherWiring } from './sidePaneLauncherWiring.js';
import { createSidePaneWorkspaceServices } from './sidePaneWorkspaceServices.js';
import { createSidePaneHostBindings } from './sidePaneHostBindings.js';
import { registerSidePaneCommands } from './sidePaneCommands.js';
import { defineNotificationsTabType } from '../ui-system/side-pane/tab-types/notifications.js';
import { defineChatTabType } from '../ui-system/side-pane/tab-types/chat.js';
import { defineCodeViewerTabType } from '../ui-system/side-pane/tab-types/code-viewer.js';
import { defineBrowserTabType } from '../ui-system/side-pane/tab-types/browser.js';
import { defineTerminalTabType } from '../ui-system/side-pane/tab-types/terminal.js';
import { createTerminalPoolEntries } from '../ui-system/side-pane/terminalPoolEntries.js';
import { defineToolOutputTabType } from '../ui-system/side-pane/tab-types/tool-output.js';
import { definePlanDetailTabType } from '../ui-system/side-pane/tab-types/plan-detail.js';
import { defineModelTrajectoryTabType } from '../ui-system/side-pane/tab-types/model-trajectory.js';
import { defineAppearanceTabType, registerAppearanceStudioOpener } from '../ui-system/side-pane/tab-types/appearance.js';

export function initWorkspaceSidePane({
    document: doc,
    window: win,
    elements,
    chatAPI,
    chatRepository,
    chatManager,
    uiHelper,
    createRenderer,
    createBrowserShareDelivery,
    settingsRef,
    selectedItemRef,
    topicIdRef,
    historyRef,
    subscriptions,
}) {
    const { root, resizerHandle, tabList, contentContainer, toggleNotificationsBtn, notificationsPanel, toggleChatBtn, closeBtn, addBtn } = elements;
    if (!root) return null;


    const sideChat = createSideChatWiring({ doc, win, chatAPI, chatRepository, chatManager, uiHelper, createRenderer, selectedItemRef, topicIdRef, historyRef, settingsRef, getController: () => controller });
    const controller = createSidePaneController({
        root,
        resizerHandle,
        tabListElement: tabList,
        contentContainer,
        toggleNotificationsBtn,
        notificationsPanel,
        notificationState: win.notificationCenter?.getStateChannel?.() || null,
        onNotificationsShown: () => win.notificationRenderer?.dismissFloatingToasts?.(),
        expandButton: toggleChatBtn,
        closeSidePaneBtn: closeBtn,
        addTabButton: addBtn,
        settingsRef,
        electronAPI: chatAPI,
        persistence: { storage: win.localStorage }
    });
    subscriptions.add(controller);
    const releaseDiagnostics = win.VCPLifecycleInspector?.setSidePaneDiagnosticsProvider?.(() => controller.getDiagnostics());
    if (typeof releaseDiagnostics === 'function') subscriptions.add({ dispose: releaseDiagnostics });

    subscriptions.add(sideChat);
    // 带工程号时让 V工程 页打开后直接定位到这个工程
    const openProjectForge = (projectId) => win.VCPContributions?.commands?.execute?.('projectforge.open', { projectId });

    const deps = { document: doc, window: win, chatAPI, sidePaneController: controller, uiHelper };
    const codeViewer = defineCodeViewerTabType(deps);
    const browser = defineBrowserTabType({ ...deps, createShareDelivery: createBrowserShareDelivery });
    const toolOutput = defineToolOutputTabType(deps);
    const planDetail = definePlanDetailTabType({ ...deps, historyRef, openProjectForge });
    const modelTrajectory = defineModelTrajectoryTabType({ ...deps, selectedItemRef, topicIdRef, chatManager });
    const appearance = defineAppearanceTabType(deps);
    subscriptions.add(registerAppearanceStudioOpener({ window: win, provider: appearance.provider }));
    // 消息右键「查看调用轨迹」、代码块「副屏」、通知开关、打开 V工程 都走命令（sidePaneCommands.js）
    subscriptions.add(registerSidePaneCommands({
        win,
        chatAPI,
        controller,
        openModelTrajectory: (options = {}) => modelTrajectory.provider.openModelTrajectoryTab(options),
        syncModelTrajectoryTurn: (options = {}) => (
            modelTrajectory.provider.isLoaded()
                ? modelTrajectory.provider.syncTrajectoryTurn(options)
                : false
        )
    }));
    const terminalPool = createTerminalPoolEntries({ chatAPI });
    subscriptions.add(terminalPool);
    const terminal = defineTerminalTabType({
        ...deps, terminalPool,
        onOpenUrl: url => browser.provider.openBrowserTab({ url, forceNew: true }),
    });
    for (const definition of [defineNotificationsTabType(), defineChatTabType({ provider: sideChat.provider, openSideChat: sideChat.openSideChat, onClosed: sideChat.onTabClosed, requestClose: sideChat.requestTabClose, canOpen: () => controller.getSnapshot().parent?.itemType === 'agent' }), codeViewer, browser, terminal, toolOutput, planDetail, modelTrajectory, appearance]) {
        controller.registerTabType(definition);
    }
    const offTerminalView = chatAPI?.onTerminalViewRequest?.(async request => {
        try {
            const data = await terminal.provider.handleRequest(request);
            await chatAPI.terminalViewResponse({ requestId: request.requestId, success: true, data });
        } catch (error) {
            await chatAPI.terminalViewResponse({ requestId: request.requestId, success: false, error: error.message });
        }
    });
    if (typeof offTerminalView === 'function') {
        subscriptions.add({ dispose: offTerminalView });
        // 激活轻量 IPC 桥并绑定主窗口；不会加载执行器或启动 shell。
        chatAPI.terminalViewResponse({}).catch(error => console.warn('[SideTerminal] Bridge activation failed:', error));
    }
    const offBrowserReceive=chatAPI?.onBrowserReceive?.(async rows=>{
        controller.setVisible(true);
        for(const row of rows) await controller.openTab(row);
    });
    if(typeof offBrowserReceive==='function') subscriptions.add({dispose:offBrowserReceive});
    const offBrowserAgent = chatAPI?.onBrowserAgentRequest?.(async request => {
        try {
            const data = await browser.provider.handleAgentRequest(request);
            await chatAPI.browserAgentResponse({ requestId: request.requestId, success: true, data });
        } catch (error) {
            await chatAPI.browserAgentResponse({ requestId: request.requestId, success: false, error: error.message });
        }
    });
    if (typeof offBrowserAgent === 'function') subscriptions.add({ dispose: offBrowserAgent });
    // 焦点在侧栏网页里时按键到不了这个窗口，主进程截下副屏快捷键转过来
    const unsubscribeBrowserShortcut = chatAPI?.onBrowserSidePaneShortcut?.((shortcut) => {
        if (shortcut?.action === 'toggle') controller.toggleFromUser();
        else if (shortcut?.action === 'cycle') controller.cycleTab(shortcut.delta);
    });
    if (typeof unsubscribeBrowserShortcut === 'function') subscriptions.add({ dispose: unsubscribeBrowserShortcut });
    subscriptions.add(createSidePaneWorkspaceServices({ doc, win, chatAPI, chatManager, uiHelper, historyRef, controller, codeViewerProvider: codeViewer.provider, toolOutputProvider: toolOutput.provider, planDetailProvider: planDetail.provider }));
    const openNewsUrl = async url => {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('无效新闻链接');
        controller.setVisible(true);
        const handle = await browser.provider.openBrowserTab({ url: parsed.href, forceNew: true });
        if (!handle) throw new Error('浏览器不可用');
        return true;
    };
    const offNews = chatAPI?.onNewsOpenArticle?.(url => {
        void openNewsUrl(url).catch(() => uiHelper?.showToastNotification?.('无法在侧栏打开新闻', 'warning'));
    });
    if (typeof offNews === 'function') subscriptions.add({ dispose: offNews });
    subscriptions.add(createSidePaneLauncherWiring({
        doc, win, chatAPI, chatManager, uiHelper, selectedItemRef, controller, openNewsUrl,
        openBrowserTab: () => {
            controller.setVisible(true);
            return browser.provider.openBrowserTab();
        },
    }));
    subscriptions.add(createSidePaneHostBindings({ win, terminalPool, chatAPI, uiHelper, chatManager, selectedItemRef, topicIdRef, toggleChatBtn, controller, restoreSessions: sideChat.restoreSessions }));
    // 标签类型都登记完才能认出存档里的标签；放在宿主同步 setParent 之后，存档直接按当前对话投影，
    // 不会先展开、挂上上次话题的激活标签，再被 setParent 收起
    controller.restoreLayout();
    subscriptions.add(createFloatingSelectionButton({ doc, win, notify: (message, type) => uiHelper?.showToastNotification?.(message, type) }));
    return controller;
}
