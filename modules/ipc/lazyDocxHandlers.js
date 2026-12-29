'use strict';

function createLazyDocxHandlers(ipcMain) {
    const windowService = require('../services/windowService');
    const WINDOW_APP_IDS = require('../services/windowAppIds');
    let docxHandlersModule = null;
    let docxHandlersLoadPromise = null;
    let docxHandlersInitializeOptions = null;
    let docxOpenBootstrapRegistered = false;

    function loadDocxHandlers() {
        if (docxHandlersModule) return Promise.resolve(docxHandlersModule);
        if (docxHandlersLoadPromise) return docxHandlersLoadPromise;
        if (!docxHandlersInitializeOptions) {
            return Promise.reject(new Error('[Main] docxHandlers 尚未配置。'));
        }

        docxHandlersLoadPromise = new Promise((resolve, reject) => {
            // 将同步 CommonJS 模块解析移出当前初始化调用栈，避免阻塞主窗口创建。
            setImmediate(() => {
                try {
                    // 初始化真实模块前移除临时打开桥接，避免重复注册同名 IPC。
                    if (docxOpenBootstrapRegistered) {
                        ipcMain.removeHandler('open-docx-window');
                        docxOpenBootstrapRegistered = false;
                    }
                    const handlers = require('./docxHandlers');
                    handlers.initialize(docxHandlersInitializeOptions);
                    docxHandlersModule = handlers;
                    console.log('[Main] docxHandlers loaded asynchronously.');
                    resolve(handlers);
                } catch (error) {
                    // 允许后续按需调用重试，同时恢复临时打开入口。
                    docxHandlersLoadPromise = null;
                    registerDocxOpenBootstrap();
                    console.error('[Main] Failed to load docxHandlers:', error);
                    reject(error);
                }
            });
        });
        return docxHandlersLoadPromise;
    }

    function registerDocxOpenBootstrap() {
        if (docxOpenBootstrapRegistered || docxHandlersModule) return;
        ipcMain.handle('open-docx-window', async (_event, options = {}) => {
            const handlers = await loadDocxHandlers();
            return handlers.openDocxWindow(options);
        });
        docxOpenBootstrapRegistered = true;
    }

    function configureDocxHandlers(options) {
        docxHandlersInitializeOptions = options;
        registerDocxOpenBootstrap();
        // V 桌面等入口通过 windowService 打开文坊，不经过 open-docx-window IPC。
        // 预先登记轻量占位；真实模块 initialize() 时会以同一 appId 覆盖 open/getWindow。
        windowService.register(WINDOW_APP_IDS.DOCX, {
            owner: 'main:docx-lazy',
            getWindow: () => docxHandlersModule?.getDocxWindow() || null,
            open: async (openOptions = {}) => {
                const handlers = await loadDocxHandlers();
                return handlers.openDocxWindow(openOptions);
            },
            readyTimeoutMs: 20000,
        });
    }

    // 提供稳定对象给控制服务；异步方法在真实模块就绪前自动等待。
    const docxHandlers = {
        openDocxWindow: (...args) =>
            loadDocxHandlers().then((handlers) => handlers.openDocxWindow(...args)),
        requestAgentOperation: (...args) =>
            loadDocxHandlers().then((handlers) => handlers.requestAgentOperation(...args)),
        writeProjectArtifact: (...args) =>
            loadDocxHandlers().then((handlers) => handlers.writeProjectArtifact(...args)),
        getSystemFonts: (...args) =>
            loadDocxHandlers().then((handlers) => handlers.getSystemFonts(...args)),
        getDocxWindow: () => docxHandlersModule?.getDocxWindow() || null,
    };

    return { configureDocxHandlers, docxHandlers };
}

module.exports = { createLazyDocxHandlers };
