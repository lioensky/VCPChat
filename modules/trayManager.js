/**
 * TrayManager - VChat 主界面右下角应用托盘管理器
 * 负责：
 *  1. 渲染底部 4 个常用应用按钮
 *  2. 渲染点击 "更多" 后出现的抽屉，包含所有系统级 App
 *  3. 提供设置界面，允许用户自定义优先显示的 4 个应用
 *  4. 持久化用户选择
 */

'use strict';

const trayManager = (function () {
    const desktopApi = window.chatAPI || window.electronAPI;

    // 常用应用 ID 列表（默认 4 个）
    let pinnedAppIds = ['vchat-app-translator', 'vchat-app-notes', 'vchat-app-music', 'vchat-app-canvas'];
    const pinnedListeners = new Set();
    let outsideClickListenerBound = false;
    let outsideClickBindTimer = null;
    let drawerKeydownListenerBound = false;
    let drawerCloseTimer = null;

    // VChat 系统应用注册表 (从 vchatApps.js 复制的核心定义)
    const VCHAT_APPS = [
        { id: 'vchat-app-mijia', name: '米家', icon: 'mijia', action: 'open-mijia-window' },
        { id: 'vchat-app-news', name: '新闻', icon: 'news', action: 'open-news-window' },
        { id: 'vchat-app-browser', name: '浏览器', icon: 'browser', action: 'open-browser-window' },
        { id: 'vchat-app-game', name: '游戏', icon: 'game', action: 'open-game-window' },
        { id: 'vchat-app-notes', name: '笔记', icon: 'notes', action: 'open-notes-window' },
        { id: 'vchat-app-note-mini', name: '便签', icon: 'noteMini', action: 'open-note-mini-window' },
        { id: 'vchat-app-translator', name: '翻译', icon: 'translator', action: 'open-translator-window' },
        { id: 'vchat-app-music', name: '音乐', icon: 'music', action: 'open-music-window' },
        { id: 'vchat-app-canvas', name: '协同', icon: 'canvas', action: 'open-canvas-window' },
        { id: 'vchat-app-chart', name: '图表', icon: 'chart', action: 'open-chart-window' },
        { id: 'vchat-app-scriptorium', name: '文坊', icon: 'scriptorium', action: 'open-scriptorium-window' },
        { id: 'vchat-app-main', name: 'VChat', icon: 'chat', action: 'show-main-window' },
        { id: 'vchat-app-memo', name: '记忆', icon: 'memo', action: 'open-memo-window' },
        { id: 'vchat-app-forum', name: '论坛', icon: 'forum', action: 'open-forum-window' },
        { id: 'vchat-app-topic-library', name: '话题库', icon: 'topic-library', action: 'open-topic-library' },
        { id: 'vchat-app-scholar', name: '学术', icon: 'scholar', action: 'open-scholar' },
        { id: 'vchat-app-log', name: '日志', icon: 'log', action: 'open-log-window' },
        { id: 'vchat-app-dice', name: '骰子', icon: 'dice', action: 'open-dice-window' },
        { id: 'vchat-app-rag-observer', name: '监听', icon: 'rag', action: 'open-rag-observer-window' },
        { id: 'vchat-app-themes', name: '主题', icon: 'themes', action: 'open-themes-window' },
        { id: 'vchat-app-loom-manager', name: 'Loom', icon: 'loom', action: 'open-loom-manager' },
        { id: 'vchat-app-toolbox', name: '工具', icon: 'toolbox', action: 'launch-human-toolbox' },
        { id: 'vchat-app-dbmanager', name: '数据', icon: 'database', action: 'launch-vchat-manager' },
        { id: 'vchat-app-task', name: '任务', icon: 'task', action: 'open-task-window' },
        { id: 'vchat-app-plugin-manager', name: '插件', icon: 'plugin', action: 'open-plugin-manager-window' },
        { id: 'vchat-app-project-forge', name: '工程', icon: 'forge', action: 'open-project-forge-window' },
        { id: 'vchat-app-terminal', name: '终端', icon: 'terminal', action: 'open-powershell-executor-terminal' },
        { id: 'vchat-app-desktop', name: '桌面', icon: 'desktop', action: 'open-desktop-window' }
    ];

    // SVG 图标定义 (Lucide 风格)
    const SVG_ICONS = {
        'topic-library': `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 16H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v1"/><path d="M9 7h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 3v-3H7a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2Z"/><path d="M9 12h8m-8 3h5"/></svg>`,
        scholar: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v4M7.5 7h8m-8 4h3"/><circle cx="16" cy="15" r="4"/><path d="m19 18 3 3"/></svg>`,
        mijia: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 16a4 4 0 0 1 6 0M12 19h.01"/></svg>`,
        news: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 4h16v15a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9h3v10M8 8h10M8 12h10M8 16h6"/></svg>',
        browser: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2.5"/><path d="M2 8h20M6 5.5h.01M9 5.5h.01"/><circle cx="12" cy="14.5" r="4"/><path d="M8.2 14.5h7.6M12 10.5c1.3 1.2 1.3 6.8 0 8M12 10.5c-1.3 1.2-1.3 6.8 0 8"/></svg>`,
        game: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 7h12c3 0 4 4 4 9s-3 4-6 0H8c-3 4-6 5-6 0s1-9 4-9Z"/><path d="M6 10v4m-2-2h4m8-1h.01m3 3h.01"/></svg>`,
        chat: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-message-square"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
        notes: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-notebook-pen"><path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"/><path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/></svg>`,
        noteMini: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-sticky-note"><path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>`,
        memo: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-brain"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .52 8.208 4 4 0 0 0 6.503 2.046 4 4 0 0 0 6.503-2.046 4 4 0 0 0 .52-8.208 4 4 0 0 0-2.526-5.77A3 3 0 1 0 12 5Z"/><path d="M9 13a4.5 4.5 0 0 0 3 4"/><path d="M15 13a4.5 4.5 0 0 1-3 4"/><path d="M12 17v4"/></svg>`,
        forum: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-layout-grid"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>`,
        rag: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-activity"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>`,
        log: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-scroll-text"><path d="M15 12H9"/><path d="M15 8H9"/><path d="M19 17V5a2 2 0 0 0-2-2H5"/><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"/></svg>`,
        dice: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-dice-5"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><path d="M16 8h.01"/><path d="M8 8h.01"/><path d="M8 16h.01"/><path d="M16 16h.01"/><path d="M12 12h.01"/></svg>`,
        canvas: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-code-xml"><path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/></svg>`,
        chart: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chart-no-axes-combined"><path d="M3 3v18h18"/><path d="m7 16 4-5 4 3 5-7"/></svg>`,
        translator: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-languages"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`,
        music: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-list-music"><path d="M16 5H3"/><path d="M11 12H3"/><path d="M11 19H3"/><path d="M21 16V5"/><circle cx="18" cy="16" r="3"/></svg>`,
        themes: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-palette"><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.5-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H17c2.8 0 5-2.2 5-5 0-3.9-4.5-7-10-7Z"/></svg>`,
        loom: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-network"><rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/></svg>`,
        toolbox: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-wrench"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z"/></svg>`,
        database: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-database"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>`,
        task: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-clipboard-list"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/></svg>`,
        desktop: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-monitor"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`,
        terminal: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-terminal-square"><path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/></svg>`,
        scriptorium: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-feather"><path d="M14.086 18.412A2 2 0 0112.67 19H5v-7.672a2 2 0 01.586-1.414L11.75 3.75a6 6 0 118.49 8.49z"/><path d="M16 8 2 22"/><path d="M17.488 15H9"/></svg>`,
        plugin: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-puzzle"><path d="M15.39 4.39a1.5 1.5 0 1 0-2.78 1.12A2 2 0 0 1 10.76 8H5a1 1 0 0 0-1 1v5.76a2 2 0 0 0 2.49 1.85 1.5 1.5 0 1 1 1.12 2.78A2 2 0 0 0 9.24 22H15a1 1 0 0 0 1-1v-5.76a2 2 0 0 1 2.49-1.85 1.5 1.5 0 1 0 1.12-2.78A2 2 0 0 1 22 9.24V5a1 1 0 0 0-1-1h-4.24a2 2 0 0 1-1.37.39Z"/></svg>`,
        forge: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-git-branch"><line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`
    };

    /**
     * 初始化托盘
     */
    function init() {
        console.log('[TrayManager] Initializing...');
        loadSettings();
        renderPinnedApps();
        renderDrawerGrid();
        setupEventListeners();
    }

    /**
     * 加载持久化设置
     */
    function loadSettings() {
        const saved = localStorage.getItem('vcp-tray-pinned-apps');
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    pinnedAppIds = parsed;
                }
            } catch (e) {
                console.warn('[TrayManager] Failed to load saved tray settings:', e);
            }
        }
    }

    /**
     * 保存设置
     */
    function saveSettings() {
        localStorage.setItem('vcp-tray-pinned-apps', JSON.stringify(pinnedAppIds));
    }

    /**
     * 渲染底部固定按钮
     */
    function renderPinnedApps() {
        const container = document.getElementById('appTrayPinnedApps');
        if (!container) return;

        container.innerHTML = '';
        pinnedAppIds.forEach(id => {
            const app = VCHAT_APPS.find(a => a.id === id);
            // 过滤掉主界面图标 (原地 TP 问题)
            if (!app || app.id === 'vchat-app-main') return;

            const btn = document.createElement('button');
            // 托盘按钮不属于页面 Header，避免被全局 .header-button 主题规则覆盖，
            // 确保其普通态与 Hover 态始终和“更多”按钮使用同一套 Dock 配色。
            btn.className = 'capsule-button';
            btn.type = 'button';
            btn.setAttribute('aria-label', app.name);
            btn.dataset.tooltip = app.name;
            btn.innerHTML = `
                ${SVG_ICONS[app.icon] || ''}
                <span class="notes-button-label" aria-hidden="true">${app.name}</span>
            `;
            bindAppButton(btn, app);
            container.appendChild(btn);
        });
    }

    /**
     * 渲染抽屉内的所有应用
     */
    function renderDrawerGrid() {
        const grid = document.getElementById('appTrayDrawerGrid');
        if (!grid) return;

        grid.innerHTML = '';
        // 过滤逻辑：1. 去掉主界面 2. 去掉已经固定在底栏的图标
        const drawerApps = VCHAT_APPS.filter(app => 
            app.id !== 'vchat-app-main' && !pinnedAppIds.includes(app.id)
        );

        drawerApps.forEach(app => {
            const item = document.createElement('button');
            item.className = 'capsule-button app-tray-drawer-item';
            item.title = app.name;
            item.innerHTML = `
                ${SVG_ICONS[app.icon] || ''}
                <span class="notes-button-label">${app.name}</span>
            `;
            bindAppButton(item, app, () => toggleDrawer(false));
            grid.appendChild(item);
        });
    }

    function bindAppButton(button, app, afterLaunch) {
        button.addEventListener('click', event => {
            if (afterLaunch) event.stopPropagation();
            const shell = window.VCPNextShellController;
            if (app.action === 'open-notes-window' && isEmbeddable(app) && shell?.openEmbeddedApp) {
                void shell.openEmbeddedApp({ ...app, embed: true });
            } else {
                void launchApp(app);
            }
            afterLaunch?.();
        });
        button.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            void launchApp(app);
            afterLaunch?.();
        });
    }

    /**
     * 启动应用的独立窗口；不按标签页偏好分流。
     */
    async function launchApp(app) {
        console.log(`[TrayManager] Launching app: ${app.name} (${app.action})`);
        
        // 动态获取最新的 API 引用
        const currentApi = window.chatAPI || window.electronAPI;

        if (app.action === 'open-scholar') {
            currentApi?.openScholar?.();
        } else if (app.action === 'open-topic-library') {
            if (window.topicListManager?.openLibrary) window.topicListManager.openLibrary();
            else currentApi?.openTopicLibrary?.();
        } else if (app.action === 'open-loom-manager' && currentApi?.loomOpenManager) {
            try {
                const result = await currentApi.loomOpenManager();
                if (!result?.success) {
                    console.error('[TrayManager] Loom manager launch failed:', result?.error);
                }
            } catch (err) {
                console.error('[TrayManager] Loom manager IPC error:', err);
            }
        } else if (currentApi?.desktopLaunchVchatApp) {
            try {
                const result = await currentApi.desktopLaunchVchatApp(app.action);
                if (!result?.success) {
                    console.error('[TrayManager] Launch failed:', result?.error);
                }
            } catch (err) {
                console.error('[TrayManager] IPC Error:', err);
            }
        } else {
            console.warn('[TrayManager] chatAPI.desktopLaunchVchatApp not available');
            // 回流方案：尝试直接在 window 上找
            if (window.electronAPI?.desktopLaunchVchatApp) {
                window.electronAPI.desktopLaunchVchatApp(app.action);
            }
        }
    }

    /**
     * 切换抽屉显示状态
     */
    function toggleDrawer(force) {
        const drawer = document.getElementById('appTrayDrawer');
        const btn = document.getElementById('appTrayMoreBtn');
        if (!drawer || !btn) return;

        const isActive = force !== undefined ? force : !drawer.classList.contains('active');
        
        if (isActive) {
            if (drawerCloseTimer) {
                clearTimeout(drawerCloseTimer);
                drawerCloseTimer = null;
            }
            drawer.classList.remove('is-closing');
            drawer.classList.add('active');
            drawer.style.removeProperty('right');
            drawer.setAttribute('aria-hidden', 'false');
            drawer.inert = false;
            // The notification rail can extend beyond the viewport when the
            // window is narrow. Clamp the absolute drawer back inside the
            // visible viewport after layout while preserving its rail anchor.
            requestAnimationFrame(() => {
                if (!drawer.classList.contains('active')) return;
                const rect = drawer.getBoundingClientRect();
                const overflow = rect.right - window.innerWidth;
                if (overflow > 0) {
                    const currentRight = parseFloat(getComputedStyle(drawer).right) || 0;
                    drawer.style.right = `${currentRight + overflow + 16}px`;
                }
            });
            btn.classList.add('active');
            btn.setAttribute('aria-expanded', 'true');

            // 防止重复打开时叠加全局点击监听
            if (!outsideClickListenerBound) {
                outsideClickListenerBound = true;
                outsideClickBindTimer = setTimeout(() => {
                    outsideClickBindTimer = null;
                    if (!outsideClickListenerBound) return;
                    document.addEventListener('click', closeOnOutsideClick, true);
                }, 0);
            }
            if (!drawerKeydownListenerBound) {
                document.addEventListener('keydown', closeDrawerOnEscape, true);
                drawerKeydownListenerBound = true;
            }
        } else {
            if (!drawer.classList.contains('active') && !drawer.classList.contains('is-closing')) return;
            drawer.classList.add('is-closing');
            drawer.classList.remove('active');
            drawer.setAttribute('aria-hidden', 'true');
            // Keep the exit transition visual, but remove the drawer from
            // keyboard and assistive-technology navigation immediately.
            drawer.inert = true;
            btn.classList.remove('active');
            btn.setAttribute('aria-expanded', 'false');
            if (outsideClickListenerBound) {
                if (outsideClickBindTimer) {
                    clearTimeout(outsideClickBindTimer);
                    outsideClickBindTimer = null;
                }
                document.removeEventListener('click', closeOnOutsideClick, true);
                outsideClickListenerBound = false;
            }
            if (drawerKeydownListenerBound) {
                document.removeEventListener('keydown', closeDrawerOnEscape, true);
                drawerKeydownListenerBound = false;
            }

            // Keep the notification rail unclipped for the entire exit motion.
            // Without a separate closing state, removing `.active` restores the
            // rail's overflow immediately and visibly chops the popover first.
            if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
            drawerCloseTimer = setTimeout(() => {
                drawer.classList.remove('is-closing');
                drawerCloseTimer = null;
            }, 320);
        }
    }

    function closeDrawerOnEscape(event) {
        if (event.key !== 'Escape') return;
        const btn = document.getElementById('appTrayMoreBtn');
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleDrawer(false);
        btn?.focus();
    }

    function closeOnOutsideClick(e) {
        const drawer = document.getElementById('appTrayDrawer');
        const btn = document.getElementById('appTrayMoreBtn');
        if (drawer && !drawer.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
            toggleDrawer(false);
        }
    }

    /**
     * 事件监听初始化
     */
    function setupEventListeners() {
        const moreBtn = document.getElementById('appTrayMoreBtn');
        if (moreBtn) {
            moreBtn.setAttribute('aria-expanded', 'false');
            moreBtn.onclick = (e) => {
                e.stopPropagation();
                toggleDrawer();
            };
        }

        const settingsBtn = document.getElementById('appTraySettingsBtn');
        if (settingsBtn) {
            // 使用捕获阶段 (true) 确保事件优先被捕获，不被其他层拦截
            settingsBtn.addEventListener('click', (e) => {
                console.log('[TrayManager] Settings button clicked (Capture Phase)');
                e.stopPropagation();
                e.preventDefault();
                toggleDrawer(false);
                showSettingsModal();
            }, true);
        }
    }

    /**
     * 显示设置模态窗
     */
    function showSettingsModal() {
        const modalId = 'appTraySettingsModal';
        if (document.getElementById(modalId)) return;

        const modal = document.createElement('div');
        modal.id = modalId;
        // 保留该旧版动态弹窗原有的主题继承；不要套用整窗 vcp-ui-scope，
        // 否则新版 token 会覆盖正文与列表的既有配色。
        modal.className = 'modal active';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'appTraySettingsTitle');
        modal.tabIndex = -1;
        modal.style.zIndex = '20001'; 
        modal.innerHTML = `
            <div class="modal-content" style="max-width: 400px;">
                <button type="button" class="close-button tray-settings-close-button" data-tray-settings-close aria-label="关闭" title="关闭">×</button>
                <h2 id="appTraySettingsTitle" style="margin-top: 0; font-size: 1.2em;">优先显示的按钮</h2>
                <p style="font-size: 0.85em; opacity: 0.7; margin-bottom: 15px;">请选择 4 个要在底栏直接显示的应用：</p>
                <div class="settings-app-list" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; max-height: 400px; overflow-y: auto; padding: 5px;">
                    ${VCHAT_APPS.map(app => `
                        <label class="tray-settings-item" style="display: flex; align-items: center; gap: 8px; background: rgba(255,255,255,0.05); padding: 8px; border-radius: 8px; cursor: pointer;">
                            <input type="checkbox" name="tray-app" value="${app.id}" ${pinnedAppIds.includes(app.id) ? 'checked' : ''} style="width: 16px; height: 16px;">
                            <span style="font-size: 0.9em; display: flex; align-items: center; gap: 5px;">${SVG_ICONS[app.icon] || ''} ${app.name}</span>
                        </label>
                    `).join('')}
                </div>
                <div class="modal-actions" style="margin-top: 20px; display: flex; justify-content: flex-end; gap: 10px;">
                    <button type="button" class="vcp-btn" data-tray-settings-close style="background: rgba(255,255,255,0.1); color: var(--primary-text);">取消</button>
                    <button id="saveTraySettingsBtn" class="vcp-btn vcp-btn-success">保存修改</button>
                </div>
            </div>
        `;
        const container = document.getElementById('modal-container') || document.body;
        const focusReturnTarget = document.activeElement instanceof HTMLElement
            ? document.activeElement
            : document.getElementById('appTraySettingsBtn');
        const overlayOwner = Symbol('app-tray-settings-overlay');
        let closed = false;
        let overlayAcquired = false;
        const focusable = () => [...modal.querySelectorAll('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])')]
            .filter(node => !node.disabled && node.offsetParent !== null);
        const handleKeydown = event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                closeModal();
                return;
            }
            if (event.key !== 'Tab') return;
            const nodes = focusable();
            if (!nodes.length) return;
            const first = nodes[0];
            const last = nodes[nodes.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };
        const closeModal = () => {
            if (closed) return;
            closed = true;
            document.removeEventListener('keydown', handleKeydown, true);
            modal.remove();
            if (overlayAcquired) window.topTabManager?.releaseOverlay?.(overlayOwner);
            focusReturnTarget?.focus();
        };
        Promise.resolve(window.topTabManager?.acquireOverlay?.(overlayOwner)).then(() => {
            overlayAcquired = true;
            if (closed) {
                window.topTabManager?.releaseOverlay?.(overlayOwner);
                overlayAcquired = false;
            }
        }).catch(error => {
            console.warn('[TrayManager] Failed to hide embedded app for tray settings:', error);
        });
        container.appendChild(modal);
        document.addEventListener('keydown', handleKeydown, true);
        modal.querySelectorAll('[data-tray-settings-close]').forEach(button => {
            button.addEventListener('click', closeModal);
        });
        modal.addEventListener('click', event => {
            if (event.target === modal) closeModal();
        });
        requestAnimationFrame(() => focusable()[0]?.focus() || modal.focus());

        // 限制选择数量为 4
        const checkboxes = modal.querySelectorAll('input[type="checkbox"]');
        checkboxes.forEach(cb => {
            cb.onchange = () => {
                const checked = modal.querySelectorAll('input[name="tray-app"]:checked');
                if (checked.length > 4) {
                    cb.checked = false;
                    if (window.uiHelperFunctions?.showToastNotification) {
                        window.uiHelperFunctions.showToastNotification('最多只能选择 4 个常用应用', 'warning');
                    } else {
                        alert('最多只能选择 4 个常用应用');
                    }
                }
            };
        });

        modal.querySelector('#saveTraySettingsBtn').onclick = () => {
            const checked = modal.querySelectorAll('input[name="tray-app"]:checked');
            if (checked.length === 0) {
                if (window.uiHelperFunctions?.showToastNotification) {
                    window.uiHelperFunctions.showToastNotification('请至少选择一个应用', 'warning');
                }
                return;
            }
            pinnedAppIds = Array.from(checked).map(c => c.value);
            saveSettings();
            renderPinnedApps();
            renderDrawerGrid();
            pinnedListeners.forEach(listener => {
                try {
                    listener(pinnedAppIds.slice());
                } catch (err) {
                    console.warn('[TrayManager] Pinned apps listener failed:', err);
                }
            });
            closeModal();
            if (window.uiHelperFunctions?.showToastNotification) {
                window.uiHelperFunctions.showToastNotification('常用应用设置已保存', 'success');
            }
        };
    }

    const isEmbeddable = app => window.VCPEmbeddedAppAllowlist?.isEmbeddable?.(app.action) === true;

    return {
        init: init,
        getApps: () => VCHAT_APPS.map(app => ({
            ...app,
            embed: isEmbeddable(app),
        })),
        getIcon: (iconName) => SVG_ICONS[iconName] || '',
        launchApp: launchApp,
        // 常用应用也显示在 Next 侧栏新标签页的「推荐」里
        getPinnedAppIds: () => pinnedAppIds.slice(),
        openSettings: () => showSettingsModal(),
        onPinnedChange: (listener) => {
            pinnedListeners.add(listener);
            return () => pinnedListeners.delete(listener);
        }
    };
})();

// 导出到全局
window.trayManager = trayManager;
