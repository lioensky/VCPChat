/* Compose the current assistant profile and the app/recommendation sources. */
import { createEmotionDirector } from '../emotion/emotionDirector.js';
import { hasPortraitVariants } from '../emotion/portraitVariants.js';
import { createAgentEmotionFeed } from './agentEmotionFeed.js';
import { PORTRAIT_EXPRESSIONS_ENABLED, visiblePortraits } from '../ui-system/side-pane/portrait-features.js';

export function createSidePaneLauncherWiring({ doc, win, chatAPI, chatManager, uiHelper, selectedItemRef, controller, openNewsUrl, openBrowserTab }) {
    const owners = [];
    let disposed = false;
    const subscriptions = { add: owner => owners.push(owner) };
    // 新标签页顶部显示当前助手：点头像去设置页换头像（群组只显示），点名字直接改名
    const renameSelectedItem = async (item, name) => {
        const api = chatAPI || win.electronAPI;
        const save = item.type === 'group' ? api?.saveAgentGroupConfig : api?.saveAgentConfig;
        if (typeof save !== 'function') return { error: 'unsupported' };
        const result = await save.call(api, item.id, { name });
        if (!result?.success) {
            uiHelper?.showToastNotification?.(`改名失败: ${result?.error || '未知错误'}`, 'error');
            return { error: result?.error || 'save-failed' };
        }
        const latest = selectedItemRef.get();
        if (latest?.id === item.id) {
            const next = { ...latest, name };
            if (latest.config) next.config = { ...latest.config, name };
            selectedItemRef.set(next);
            const header = doc.getElementById('currentChatAgentName');
            if (header && item.name && !window.vcpChatHeader?.renameItem?.(item.name, name)
                && header.textContent.includes(item.name)) {
                header.textContent = header.textContent.replace(item.name, name);
            }
        }
        // 设置页正开着这一项时同步名称框，免得之后保存设置又把旧名字写回去
        const [idField, nameField] = item.type === 'group'
            ? ['editingGroupId', 'groupNameInput']
            : ['editingAgentId', 'agentNameInput'];
        if (doc.getElementById(idField)?.value === item.id) {
            const input = doc.getElementById(nameField);
            if (input) input.value = name;
        }
        await win.itemListManager?.loadItems?.();
        controller.setLauncherProfileProvider(getLauncherProfile);
        return result;
    };
    // 立绘按助手现取：主进程只看 Agent 目录里有没有 portrait 图。查过的助手记住结果，切回来马上就是立绘、
    // 不先闪一下圆头像；每次选中或回到新标签页时后台再查一次（距上次查过 1 秒以上），换了或删了立绘文件也能跟上。
    // 设置里改了立绘时 force：不等间隔、不管正在进行的查询，后发的查询为准
    const portraitCache = new Map();
    const PORTRAIT_RECHECK_MS = 1000;
    const loadPortraits = (item, { refresh = false, force = false } = {}) => {
        const id = item?.type === 'agent' ? item.id : null;
        const api = chatAPI || win.electronAPI;
        if (!id || typeof api?.getAgentPortraits !== 'function') return;
        const entry = portraitCache.get(id) || { portraits: null, known: false, loading: null, checkedAt: 0 };
        portraitCache.set(id, entry);
        if (!force && (entry.loading || (entry.known && (!refresh || Date.now() - entry.checkedAt < PORTRAIT_RECHECK_MS)))) return;
        const loading = Promise.resolve(api.getAgentPortraits(id)).then((portraits) => {
            if (disposed || entry.loading !== loading) return;
            const next = portraits?.default ? portraits : null;
            const changed = JSON.stringify(next) !== JSON.stringify(entry.portraits);
            Object.assign(entry, { portraits: next, known: true, checkedAt: Date.now() });
            if (changed && selectedItemRef.get()?.id === id) controller.setLauncherProfileProvider(getLauncherProfile);
        }).catch((error) => {
            console.warn('[SidePane] Failed to read agent portraits:', error);
        }).finally(() => {
            if (entry.loading === loading) entry.loading = null;
        });
        entry.loading = loading;
    };
    const getLauncherProfile = () => {
        const item = selectedItemRef.get();
        if (!item?.id) return null;
        loadPortraits(item, { refresh: true });
        return {
            name: item.name || '',
            avatarUrl: item.avatarUrl || '',
            portraits: item.type === 'agent' ? visiblePortraits(portraitCache.get(item.id)?.portraits) : null,
            portraitDisplay: item.config?.portraitDisplay ?? item.portraitDisplay ?? null,
            onEditAvatar: item.type === 'agent' ? () => {
                win.uiManager?.switchToTab?.('settings');
                doc.getElementById('agentAvatarInput')?.click();
            } : null,
            onRename: item.type === 'agent' || item.type === 'group' ? (name) => renameSelectedItem(item, name) : null
        };
    };
    // 差分立绘：当前助手有情绪或状态立绘时，跟着它的回复换图。情绪源只看这个助手的流，
    // 换了助手就清空回到默认立绘；没有差分的助手完全不读流。差分暂时关着（portrait-features.js），
    // 这时立绘不跟情绪换
    const emotionDirector = createEmotionDirector({
        onFrame: frame => { if (PORTRAIT_EXPRESSIONS_ENABLED) controller.setLauncherPortraitFrame?.(frame); },
    });
    let emotionAgentId = null;
    // 回复的情绪过去以后回到这个助手的长期心情（主进程按聊天记着，其他助手形象用的是同一份）
    const moodApi = chatAPI || win.electronAPI;
    let moodSeq = 0;
    const applyMood = (mood) => {
        if (disposed || !mood?.agentId || mood.agentId !== emotionAgentId) return;
        // 先发的查询晚到时不能盖掉已经推过来的新心情；按主进程的广播序号比（系统时间可能被往回调）
        const seq = Number(mood.seq) || 0;
        if (seq < moodSeq) return;
        moodSeq = seq;
        emotionDirector.setBaseline(mood);
    };
    const syncEmotionAgent = () => {
        const item = selectedItemRef.get();
        const id = item?.type === 'agent' ? item.id : null;
        if (id === emotionAgentId) return;
        emotionAgentId = id;
        moodSeq = 0;
        emotionDirector.reset();
        if (id && typeof moodApi?.getAgentMood === 'function') {
            Promise.resolve(moodApi.getAgentMood(id)).then(applyMood).catch((error) => {
                console.warn('[SidePane] Failed to read agent mood:', error);
            });
        }
    };
    if (typeof moodApi?.onAgentMoodChanged === 'function') {
        const unbindMood = moodApi.onAgentMoodChanged(applyMood);
        if (typeof unbindMood === 'function') subscriptions.add({ dispose: unbindMood });
        else if (unbindMood?.dispose) subscriptions.add(unbindMood);
    }
    const emotionFeed = createAgentEmotionFeed({
        director: emotionDirector,
        coreEvents: win,
        getAgentId: () => emotionAgentId,
        isActive: () => PORTRAIT_EXPRESSIONS_ENABLED && hasPortraitVariants(portraitCache.get(emotionAgentId)?.portraits),
    });
    subscriptions.add(emotionFeed);
    subscriptions.add({ dispose: () => emotionDirector.dispose() });

    syncEmotionAgent();
    controller.setLauncherProfileProvider(getLauncherProfile);
    const unbindLauncherProfile = chatManager?.onSelectionChange?.(() => {
        syncEmotionAgent();
        loadPortraits(selectedItemRef.get(), { refresh: true });
        controller.setLauncherProfileProvider(getLauncherProfile);
    });
    if (unbindLauncherProfile) subscriptions.add({ dispose: unbindLauncherProfile });
    // 助手设置里改了立绘（文件或焦点、高度）：当前助手就重新取一次再重画
    const onPortraitChanged = (event) => {
        const item = selectedItemRef.get();
        if (!item?.id || event?.detail?.agentId !== item.id) return;
        loadPortraits(item, { force: true });
        controller.setLauncherProfileProvider(getLauncherProfile);
    };
    win.addEventListener?.('vcp-agent-portrait-changed', onPortraitChanged);
    subscriptions.add({ dispose: () => win.removeEventListener?.('vcp-agent-portrait-changed', onPortraitChanged) });

    const mijiaKind = 'mijia';
    const openMijiaTab = async () => {
        controller.setVisible(true);
        return controller.openTab({ kind: mijiaKind, id: 'side-pane-mijia', title: '米家',
            scopeMode: 'global', closable: true });
    };
    const unregisterMijia = controller.registerTabType({
        kind: mijiaKind, label: '米家', icon: 'home', searchHint: '米家 智能家居 设备',
        load: async () => {
            const { mountMijiaPanel } = await import('../../Mijiamodules/panel.js');
            return {
                mountTab(_tab, view) {
                    return mountMijiaPanel(view, chatAPI || win.electronAPI);
                },
            };
        },
    });
    subscriptions.add({ dispose: unregisterMijia });
    const openNewsTab = () => {
        controller.setVisible(true);
        return controller.openTab({ kind: 'news', id: 'side-pane-news', title: '新闻', scopeMode: 'global', closable: true });
    };
    subscriptions.add({ dispose: controller.registerTabType({
        kind: 'news', label: '新闻', icon: 'newspaper', searchHint: '新闻 今日热榜 热点',
        entry: { label: '新闻热点', order: 45, open: openNewsTab },
        load: async () => {
            const { mountNewsPanel } = await import('../../Newsmodules/panel.js');
            return { mountTab: (_tab, view) => mountNewsPanel(view, chatAPI || win.electronAPI, false, openNewsUrl) };
        },
    }) });
    const paneActions = new Map([
        ['open-mijia-window', openMijiaTab],
        ['open-news-window', openNewsTab],
        ...(typeof openBrowserTab === 'function' ? [['open-browser-window', openBrowserTab]] : []),
    ]);

    // 「应用」列表复用托盘目录，米家在右侧工作区内打开。
    // 应用页和「推荐」各自一套动态图标，重画一处不会把另一处的画布停掉
    const createLauncherIconSet = () => {
        let icons = null;
        return {
            reset() {
                icons?.dispose?.();
                icons = null;
                const Icons = win.VCPNextShell?.LaunchpadIcons;
                if (!Icons) return;
                try {
                    icons = new Icons({ document: doc });
                    icons.setActive(true);
                } catch (error) {
                    console.warn('[SidePane] Failed to create launcher icons:', error);
                    icons = null;
                }
            },
            mount: (key, fallbackSvg) => (button, host) => {
                if (fallbackSvg) host.innerHTML = fallbackSvg;
                icons?.attach?.(button, host, key);
            },
            dispose() {
                icons?.dispose?.();
                icons = null;
            }
        };
    };
    const toLauncherApp = (app, iconSet) => {
        const shell = win.VCPNextShellController;
        const tray = win.trayManager;
        const inSidePane = paneActions.get(app.action);
        return {
            id: app.id,
            label: app.name,
            title: inSidePane ? `${app.name}（在右侧栏打开）`
                : app.embed ? `${app.name}（在标签页中打开）` : `${app.name}（在独立窗口中打开）`,
            mountIcon: iconSet.mount(app.icon, tray?.getIcon?.(app.icon) || ''),
            open: inSidePane ? inSidePane
                : () => (app.embed && shell?.openEmbeddedApp ? shell.openEmbeddedApp(app) : tray?.launchApp?.(app)),
            openWindow: () => tray?.launchApp?.(app),
        };
    };
    const appIcons = createLauncherIconSet();
    const getLauncherApps = () => {
        const shell = win.VCPNextShellController;
        appIcons.reset();
        const external = (win.trayManager?.getApps?.() || [])
            .filter(app => app.id !== 'vchat-app-main')
            .map(app => toLauncherApp(app, appIcons));
        const internal = (win.nextUiApps?.list?.() || []).filter(app => app.discoverable !== false).map(app => ({
            id: `internal:${app.id}`,
            label: app.title,
            title: app.title,
            mountIcon: appIcons.mount(app.id === 'ui-component-library' ? 'widgets' : app.launchpadIcon, app.iconSvg || ''),
            open: () => shell?.openInternalApp?.(app.id),
            openWindow: app.openWindow,
        }));
        return [...external, ...internal];
    };
    // 工具页下方的「推荐」：托盘的常用应用（最多 4 个，一排放得下），齿轮里改
    const RECOMMENDED_LIMIT = 4;
    const recommendedIcons = createLauncherIconSet();
    const getLauncherRecommended = () => {
        const tray = win.trayManager;
        recommendedIcons.reset();
        const apps = new Map((tray?.getApps?.() || []).map(app => [app.id, app]));
        return (tray?.getPinnedAppIds?.() || [])
            .map(id => apps.get(id))
            .filter(app => app && app.id !== 'vchat-app-main')
            .slice(0, RECOMMENDED_LIMIT)
            .map(app => toLauncherApp(app, recommendedIcons));
    };
    const refreshApps = () => controller.setLauncherAppsProvider(getLauncherApps);
    refreshApps();
    win.addEventListener('next-ui-apps-changed', refreshApps);
    subscriptions.add({ dispose: () => win.removeEventListener('next-ui-apps-changed', refreshApps) });
    if (win.trayManager?.getApps) {
        controller.setLauncherRecommendedProvider(getLauncherRecommended, {
            onSettings: win.trayManager.openSettings ? () => win.trayManager.openSettings() : null
        });
        const unbindPinned = win.trayManager.onPinnedChange?.(() => controller.refreshLauncherRecommended());
        if (unbindPinned) subscriptions.add({ dispose: unbindPinned });
        subscriptions.add({ dispose: () => appIcons.dispose() });
        subscriptions.add({ dispose: () => recommendedIcons.dispose() });
    }

    return Object.freeze({
        dispose() {
            disposed = true;
            owners.splice(0).forEach(owner => owner.dispose?.());
        }
    });
}
