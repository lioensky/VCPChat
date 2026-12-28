// modules/ipc/fileDialogHandlers.js
const { ipcMain, dialog, shell, clipboard, net, nativeImage, BrowserWindow, Menu, app, screen, nativeTheme } = require('electron');
const { spawn } = require('child_process');
const { fileURLToPath } = require('url');
const fs = require('fs-extra');
const path = require('path');
const fileManager = require('../fileManager');
const { PRELOAD_ROLES, resolveAppPreload } = require('../services/preloadPaths');
const { readSavedBounds, writeSavedBounds, restoreBounds } = require('../musicWindowBounds');
const { AttachmentEditSessionManager } = require('../services/attachmentEditSessionManager');
const attachmentReferenceIndex = require('../services/attachmentReferenceIndex');
const { readFileAsBase64Frames } = require('../services/attachmentFrames');
const { isApplicationPageUrl, createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
const { getToolRecordReader } = require('../toolRecordReader');
const {
    FLOOR_SHIFT_NOTICE,
    createReaderScope,
    readHistorySafely,
    getFloorIndex,
    resolveNavigationAnchor,
    validateFallbackPayload,
    buildFloorDTO,
    buildFallbackFloorDTO,
} = require('../services/textViewerSession');
const TOOL_RECORD_ID_RE = /^tcr-[a-zA-Z0-9_-]{1,124}$/;
const {
    createTextViewerRestoreStore,
    resolveRestoredWindowBounds,
    sanitizeBounds,
    sanitizeScrollY,
} = require('../services/textViewerRestoreStore');
// sharp is now lazy-loaded

/**
 * Initializes file and dialog related IPC handlers.
 * @param {BrowserWindow} mainWindow The main window instance.
 * @param {object} context - An object containing necessary context.
 * @param {function} context.getSelectionListenerStatus - Function to get the current status of the selection listener.
 * @param {function} context.stopSelectionListener - Function to stop the selection listener.
 * @param {function} context.startSelectionListener - Function to start the selection listener.
 * @param {Array<BrowserWindow>} context.openChildWindows - Array of open child windows.
 */
let ipcHandlersRegistered = false;
let attachmentEditSessionManager = null;
let activeTextViewerLifecycle = null;

function disposeAttachmentEditSessions() {
    if (attachmentEditSessionManager) {
        return attachmentEditSessionManager.disposeAllSessions();
    }
    return Promise.resolve();
}

function disposeAttachmentEditSessionsSync() {
    if (attachmentEditSessionManager) {
        attachmentEditSessionManager.disposeAllSessionsSync();
    } else {
        attachmentReferenceIndex.closeAllIndexStores();
    }
}

function initialize(mainWindow, context) {
    let { openChildWindows } = context;

    if (ipcHandlersRegistered) {
        return;
    }

    attachmentEditSessionManager = new AttachmentEditSessionManager({
        userDataDir: context.USER_DATA_DIR,
        appDataDir: context.APP_DATA_ROOT_IN_PROJECT,
        agentDir: context.AGENT_DIR || null,
        groupDir: context.GROUP_DIR || null,
        historyMutationQueue: context.historyMutationQueue || null,
        topicAdmission: context.topicAdmission || null,
        shell,
        onCommitted: (commitPayload) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('attachment-edit-committed', commitPayload);
            }
        },
    });
    // 启动后延迟 1.5s 在后台分片预热纯内存附件引用倒排索引（无额外磁盘数据库，清理旧测试数据库）
    if (context.USER_DATA_DIR) {
        attachmentReferenceIndex.scheduleBackgroundIndexWarmup({
            userDataDir: context.USER_DATA_DIR,
            appDataDir: context.APP_DATA_ROOT_IN_PROJECT,
            agentDir: context.AGENT_DIR || null,
            groupDir: context.GROUP_DIR || null,
            delayMs: 1500,
        });
    }

    ipcMain.handle('select-avatar', async () => {
        const listenerWasActive = context.getSelectionListenerStatus();
        if (listenerWasActive) {
            context.stopSelectionListener();
            console.log('[Main] Temporarily stopped selection listener for avatar dialog.');
        }

        const result = await dialog.showOpenDialog(mainWindow, {
            title: '选择头像文件',
            properties: ['openFile'],
            filters: [
                { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif'] }
            ]
        });

        if (listenerWasActive) {
            context.startSelectionListener();
            console.log('[Main] Restarted selection listener after avatar dialog.');
        }

        if (!result.canceled && result.filePaths.length > 0) {
            return result.filePaths[0];
        }
        return null;
    });

    ipcMain.handle('read-image-from-clipboard-main', async () => {
        console.log('[Main Process] Received request to read image from clipboard.');
        try {
            const nativeImg = clipboard.readImage();
            if (nativeImg && !nativeImg.isEmpty()) {
                console.log('[Main Process] NativeImage is not empty.');
                const buffer = nativeImg.toPNG();
                if (buffer && buffer.length > 0) {
                    console.log('[Main Process] Conversion to PNG successful.');
                    return { success: true, data: buffer.toString('base64'), extension: 'png' };
                } else {
                    console.warn('[Main Process] Conversion to PNG resulted in empty buffer.');
                    return { success: false, error: 'Conversion to PNG resulted in empty buffer.' };
                }
            } else if (nativeImg && nativeImg.isEmpty()) {
                console.warn('[Main Process] NativeImage is empty. No image on clipboard or unsupported format.');
                return { success: false, error: 'No image on clipboard or unsupported format.' };
            } else {
                console.warn('[Main Process] clipboard.readImage() returned null or undefined.');
                return { success: false, error: 'Failed to read image from clipboard (readImage returned null/undefined).' };
            }
        } catch (error) {
            console.error('[Main Process] Error reading image from clipboard:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('read-text-from-clipboard-main', async () => {
        console.log('[Main Process] Received request to read text from clipboard.');
        try {
            const text = clipboard.readText();
            return { success: true, text: text };
        } catch (error) {
            console.error('[Main Process] Error reading text from clipboard:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('get-text-content', async (event, filePath, fileType) => {
        try {
            return await fileManager.getTextContent(filePath, fileType);
        } catch (error) {
            console.error(`[Main Process] Error reading text content for ${filePath}:`, error);
            throw error;
        }
    });

    ipcMain.handle('read-live-reference', async (_event, attachmentData) => {
        try {
            return await fileManager.readLiveReferenceSnapshot(attachmentData);
        } catch (error) {
            console.error('[Main Process] Error reading live reference snapshot:', error);
            return { status: 'missing', text: null, resolvedPath: null, error: error.message };
        }
    });

    ipcMain.handle('get-file-as-base64', (_event, filePath) => readFileAsBase64Frames(filePath));

    ipcMain.on('open-external-link', (event, url) => {
        if (typeof url === 'string') {
            if (url.includes('\0') || /%00/i.test(url)) {
                console.warn('[Main Process] Blocked external link with null byte:', url);
                return;
            }
            if (url.toLowerCase().startsWith('file:')) {
                try {
                    const localPath = fileURLToPath(url);
                    if (localPath.includes('\0') || path.extname(localPath).toLowerCase() === '.py') {
                        console.warn('[Main Process] Blocked Python file from generic system-associated opening:', localPath);
                        return;
                    }
                    try {
                        const realPath = fs.realpathSync(localPath);
                        if (realPath.includes('\0') || path.extname(realPath).toLowerCase() === '.py') {
                            console.warn('[Main Process] Blocked symlink pointing to Python file:', localPath, '->', realPath);
                            return;
                        }
                    } catch (realErr) {
                        if (realErr?.code !== 'ENOENT') {
                            console.warn('[Main Process] Blocked local file URL with realpath error:', localPath, realErr?.code);
                            return;
                        }
                    }
                } catch (error) {
                    console.warn('[Main Process] Received invalid local file URL, ignoring:', url);
                    return;
                }
            }
        }

        if (url && (url.startsWith('http:') || url.startsWith('https:') || url.startsWith('file:') || url.startsWith('magnet:'))) {
            shell.openExternal(url).catch(err => {
                console.error('Failed to open external link:', err);
            });
        } else {
            console.warn(`[Main Process] Received request to open non-standard link externally, ignoring: ${url}`);
        }
    });

    // Python 附件不能经过系统文件关联打开：在部分 Windows 环境中，打开 .py
    // 会直接交给 Python 解释器执行。此接口只接受本地 .py 普通文件，并显式启动记事本。
    ipcMain.handle('open-python-attachment-in-text-editor', async (event, fileUrl) => {
        try {
            if (process.platform !== 'win32') {
                return { success: false, error: '当前安全文本编辑器接口仅支持 Windows。' };
            }
            if (typeof fileUrl !== 'string' || !fileUrl.toLowerCase().startsWith('file:')) {
                return { success: false, error: '只允许打开本地 Python 附件。' };
            }

            let filePath;
            try {
                filePath = fileURLToPath(fileUrl);
            } catch (error) {
                return { success: false, error: '无效的本地附件地址。' };
            }

            if (path.extname(filePath).toLowerCase() !== '.py') {
                return { success: false, error: '该接口只允许打开 .py 文件。' };
            }

            const stat = await fs.stat(filePath);
            if (!stat.isFile()) {
                return { success: false, error: '附件路径不是普通文件。' };
            }

            const editorProcess = spawn('notepad.exe', [filePath], {
                detached: true,
                stdio: 'ignore',
                windowsHide: false
            });
            editorProcess.unref();
            return { success: true };
        } catch (error) {
            console.error('[Main Process] Failed to open Python attachment in Notepad:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('query-attachment-references', async (_event, payload = {}) => {
        try {
            if (!attachmentEditSessionManager) {
                return { success: false, error: '附件编辑服务尚未初始化' };
            }
            return await attachmentEditSessionManager.queryReferencesAndState(payload);
        } catch (error) {
            console.error('[Main Process] query-attachment-references error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('open-attachment-for-edit', async (_event, payload = {}) => {
        try {
            if (!attachmentEditSessionManager) {
                return { success: false, error: '附件编辑服务尚未初始化' };
            }
            return await attachmentEditSessionManager.openAttachmentForEdit(payload);
        } catch (error) {
            console.error('[Main Process] open-attachment-for-edit error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('commit-image-viewer-attachment-edit', async (_event, payload = {}) => {
        try {
            if (!attachmentEditSessionManager) {
                return { success: false, error: '附件编辑服务尚未初始化' };
            }
            return await attachmentEditSessionManager.commitEditedBuffer(payload);
        } catch (error) {
            console.error('[Main Process] commit-image-viewer-attachment-edit error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.on('show-image-context-menu', (event, imageUrl) => {
        console.log(`[Main Process] Received show-image-context-menu for URL: ${imageUrl}`);
        const template = [
            {
                label: '复制图片',
                click: async () => {
                    console.log(`[Main Process] Context menu: "复制图片" clicked for ${imageUrl}`);
                    if (!imageUrl || (!imageUrl.startsWith('http:') && !imageUrl.startsWith('https:') && !imageUrl.startsWith('file:'))) {
                        console.error('[Main Process] Invalid image URL for copying:', imageUrl);
                        dialog.showErrorBox('复制错误', '无效的图片URL。');
                        return;
                    }

                    try {
                        if (imageUrl.startsWith('file:')) {
                            const filePath = decodeURIComponent(imageUrl.substring(7));
                            const image = nativeImage.createFromPath(filePath);
                            if (!image.isEmpty()) {
                                clipboard.writeImage(image);
                                console.log('[Main Process] Local image copied to clipboard successfully.');
                            } else {
                                 console.error('[Main Process] Failed to create native image from local file path or image is empty.');
                                 dialog.showErrorBox('复制失败', '无法从本地文件创建图片对象。');
                            }
                        } else { // http or https
                            const request = net.request(imageUrl);
                            let chunks = [];
                            request.on('response', (response) => {
                                response.on('data', (chunk) => chunks.push(chunk));
                                response.on('end', () => {
                                    if (response.statusCode === 200) {
                                        const buffer = Buffer.concat(chunks);
                                        const image = nativeImage.createFromBuffer(buffer);
                                        if (!image.isEmpty()) {
                                            clipboard.writeImage(image);
                                            console.log('[Main Process] Image copied to clipboard successfully.');
                                        } else {
                                            dialog.showErrorBox('复制失败', '无法从URL创建图片对象。');
                                        }
                                    } else {
                                        dialog.showErrorBox('复制失败', `下载图片失败，服务器状态: ${response.statusCode}`);
                                    }
                                });
                                response.on('error', (error) => dialog.showErrorBox('复制失败', `下载图片响应错误: ${error.message}`));
                            });
                            request.on('error', (error) => dialog.showErrorBox('复制失败', `请求图片失败: ${error.message}`));
                            request.end();
                        }
                    } catch (e) {
                        dialog.showErrorBox('复制失败', `复制过程中发生意外错误: ${e.message}`);
                    }
                }
            },
            { type: 'separator' },
            {
                label: '在新标签页中打开图片',
                click: () => {
                    shell.openExternal(imageUrl);
                }
            }
        ];
        const menu = Menu.buildFromTemplate(template);
        if (mainWindow) {
            menu.popup({ window: mainWindow });
        }
    });

    ipcMain.on('open-image-in-new-window', async (event, imageUrl, imageTitle) => {
        const imageViewerWindow = new BrowserWindow({
            width: 1000, height: 800, minWidth: 600, minHeight: 500,
            title: imageTitle || '图片预览',
            modal: false, show: false,
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            backgroundColor: '#28282c', // Default to dark, will be updated by JS
            icon: path.join(__dirname, '..', 'assets', 'icon.png'),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true, nodeIntegration: false, devTools: true
            }
        });

        const viewerUrl = `file://${path.join(__dirname, '..', 'image-viewer.html')}?src=${encodeURIComponent(imageUrl)}&title=${encodeURIComponent(imageTitle || '图片预览')}`;
        imageViewerWindow.loadURL(viewerUrl);
        openChildWindows.push(imageViewerWindow);
        
        imageViewerWindow.setMenu(null);

        imageViewerWindow.once('ready-to-show', () => imageViewerWindow.show());

        imageViewerWindow.on('closed', () => {
            context.openChildWindows = openChildWindows.filter(win => win !== imageViewerWindow);
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
        });
    });

    const textViewerPayloads = new Map();
    const viewerSessions = new Map();
    const projectRoot = path.resolve(__dirname, '../..');
    const getMainWindow = typeof context?.getMainWindow === 'function' ? context.getMainWindow : () => mainWindow;
    const getHistoryMutationQueue = typeof context?.getHistoryMutationQueue === 'function'
        ? context.getHistoryMutationQueue
        : () => context?.historyMutationQueue || null;
    const isQuitting = typeof context?.isQuitting === 'function'
        ? context.isQuitting
        : () => Boolean(app.isQuitting);
    const isAllowedMainChatSender = createApplicationSenderGuard({
        pages: ['main.html'],
        projectRoot,
        getWebContents: () => resolveWindowWebContents(getMainWindow),
    });

    const restoreStore = createTextViewerRestoreStore({
        appDataRoot: context?.APP_DATA_ROOT_IN_PROJECT || app.getPath('userData'),
    });
    const SCROLL_CAPTURE_TIMEOUT_MS = 150;
    let launchRestoreStarted = false;
    let quitPersistPromise = null;
    let activeRestoreTheme = null;

    const normalizeMessageId = (value) => (
        value !== null && value !== undefined && String(value) !== '' ? String(value) : null
    );

    if (nativeTheme && typeof nativeTheme.on === 'function') {
        nativeTheme.on('updated', () => {
            if (typeof nativeTheme.shouldUseDarkColors !== 'boolean') return;
            const nextTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
            if (activeRestoreTheme !== null) activeRestoreTheme = nextTheme;
            for (const session of viewerSessions.values()) {
                session.theme = nextTheme;
            }
        });
    }

    async function resolveLiveThemeAsync(fallbackTheme = 'dark') {
        const fallback = fallbackTheme === 'light' ? 'light' : 'dark';
        const systemTheme = typeof nativeTheme?.shouldUseDarkColors === 'boolean'
            ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
            : fallback;
        try {
            const settings = await context?.settingsManager?.readSettings?.();
            const mode = settings?.currentThemeMode;
            if (mode === 'light' || mode === 'dark') return mode;
            if (mode === 'system') return systemTheme;
        } catch {
            // Fall back to system/default theme
        }
        return systemTheme;
    }

    function captureWindowBounds(win, prevBounds = null, { preservePendingMaximize = false } = {}) {
        if (!win || win.isDestroyed?.()) return prevBounds ? { ...prevBounds } : null;
        const raw = typeof win.getNormalBounds === 'function'
            ? win.getNormalBounds()
            : (typeof win.getBounds === 'function' ? win.getBounds() : null);
        const clean = sanitizeBounds(raw);
        if (!clean) return prevBounds ? { ...prevBounds } : null;
        const rawMaximized = typeof win.isMaximized === 'function'
            ? Boolean(win.isMaximized())
            : Boolean(prevBounds?.maximized);
        return {
            ...clean,
            maximized: preservePendingMaximize ? (rawMaximized || Boolean(prevBounds?.maximized)) : rawMaximized,
        };
    }

    const speakerDeps = {
        AGENT_DIR: context?.AGENT_DIR,
        APP_DATA_ROOT_IN_PROJECT: context?.APP_DATA_ROOT_IN_PROJECT,
        USER_AVATAR_FILE: context?.USER_AVATAR_FILE,
        settingsManager: context?.settingsManager,
        agentConfigManager: context?.agentConfigManager,
    };

    const openExternalIfHttp = (rawUrl) => {
        if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.includes('\0') || /%00/i.test(rawUrl)) return;
        try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                shell.openExternal(rawUrl).catch(err => {
                    console.error('[Main Process] Failed to open external link:', err);
                });
            }
        } catch {
            // Ignore malformed URLs (fail-closed)
        }
    };

    ipcMain.handle('text-viewer:consume-payload', (event) => {
        const sender = event.sender;
        const payload = textViewerPayloads.get(sender);
        if (!payload || event.senderFrame !== sender.mainFrame) return null;
        textViewerPayloads.delete(sender);
        const session = viewerSessions.get(sender);
        if (payload.mode === 'chat' && session?.theme) {
            payload.theme = session.theme;
        }
        return payload;
    });

    const getTextViewerBoundsFile = () => {
        const baseDir = context?.APP_DATA_ROOT_IN_PROJECT || app.getPath('userData');
        return path.join(baseDir, 'text-viewer-window-bounds.json');
    };

    function createTextViewerWindow({
        initialPayload,
        title,
        theme,
        openerWindow,
        isChatReader = false,
        sessionInit = null,
        mode = null,
        restoreMode = false,
        initialBounds = null,
    }) {
        const boundsFile = getTextViewerBoundsFile();
        let targetBounds = null;
        if (restoreMode) {
            targetBounds = initialBounds || null;
        } else {
            const workAreas = screen.getAllDisplays().map((display) => display.workArea);
            targetBounds = restoreBounds(readSavedBounds(boundsFile), workAreas, { minWidth: 500, minHeight: 400 });
        }

        const hasExplicitPos = targetBounds && Number.isFinite(targetBounds.x) && Number.isFinite(targetBounds.y);
        const textViewerWindow = new BrowserWindow({
            width: targetBounds?.width || 800,
            height: targetBounds?.height || 700,
            ...(hasExplicitPos ? { x: targetBounds.x, y: targetBounds.y } : {}),
            minWidth: 500, minHeight: 400,
            title: title || '阅读模式',
            modal: false, show: false,
            frame: false, // 移除原生窗口框架
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }), // 隐藏标题栏
            minimizable: true, // 确保窗口可以最小化到任务栏
            icon: path.join(__dirname, '..', 'assets', 'icon.png'),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true, nodeIntegration: false, devTools: true
            }
        });

        let boundsSaveTimer = null;
        let boundsTrackingTimer = null;
        let pendingMaximizeTimer = null;
        let boundsTrackingReady = false;
        let sessionCleaned = false;
        let hasCommittedInitialPage = false;
        let sessionRecord = null;

        const updateTrackedBounds = ({ forceMaximized = null } = {}) => {
            if (!sessionRecord || isQuitting() || textViewerWindow.isDestroyed?.()) return;
            const next = captureWindowBounds(textViewerWindow, sessionRecord.lastKnownBounds, {
                preservePendingMaximize: sessionRecord.pendingInitialMaximize,
            });
            if (next) {
                if (typeof forceMaximized === 'boolean') {
                    next.maximized = forceMaximized;
                }
                sessionRecord.lastKnownBounds = next;
            }
        };

        const saveViewerBounds = () => {
            if (isQuitting() || textViewerWindow.isDestroyed()) return;
            writeSavedBounds(boundsFile, textViewerWindow, 'TextViewer');
        };
        const scheduleBoundsSave = () => {
            if (!boundsTrackingReady || isQuitting() || textViewerWindow.isDestroyed()) return;
            updateTrackedBounds();
            if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
            boundsSaveTimer = setTimeout(() => {
                boundsSaveTimer = null;
                saveViewerBounds();
            }, 250);
        };

        const activeMainForZoom = () => {
            const win = typeof getMainWindow === 'function' ? getMainWindow() : mainWindow;
            return (win && !win.isDestroyed()) ? win : null;
        };
        const zoomSource = activeMainForZoom() || openerWindow;
        const getTargetZoomFactor = () => {
            if (!zoomSource || zoomSource.isDestroyed()) return null;
            const z = zoomSource.webContents?.getZoomFactor?.();
            return Number.isFinite(z) && z >= 0.25 && z <= 5 ? z : null;
        };
        const syncViewerZoom = () => {
            if (textViewerWindow.isDestroyed()) return;
            const targetZoom = getTargetZoomFactor();
            if (targetZoom !== null) {
                textViewerWindow.webContents.setZoomFactor(targetZoom);
            }
        };

        const viewerContents = textViewerWindow.webContents;
        // Synchronously claim window-open handling before main.js setImmediate runs
        viewerContents.__vcpOwnWindowOpenHandler = true;
        if (mode === 'canvas-html') {
            viewerContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            viewerContents.on('will-frame-navigate', (navigation) => {
                if (navigation.url !== 'about:srcdoc') navigation.preventDefault();
            });
        } else {
            viewerContents.setWindowOpenHandler(({ url }) => {
                openExternalIfHttp(url);
                return { action: 'deny' };
            });
        }
        viewerContents.on('will-navigate', (event, url) => {
            event.preventDefault();
            if (mode !== 'canvas-html') {
                openExternalIfHttp(url);
            }
        });
        if (isChatReader) {
            viewerContents.on('before-input-event', (event, input) => {
                if (
                    input.type === 'keyDown' &&
                    (input.key === 'F5' || ((input.control || input.meta) && !input.alt && String(input.key || '').toLowerCase() === 'r'))
                ) {
                    event.preventDefault();
                }
            });
        }

        const cleanupViewerSession = () => {
            if (sessionCleaned) return;
            sessionCleaned = true;
            textViewerPayloads.delete(viewerContents);
            viewerSessions.delete(viewerContents);
        };

        textViewerPayloads.set(viewerContents, initialPayload);
        if (sessionInit) {
            sessionRecord = {
                window: textViewerWindow,
                viewerContents,
                scope: sessionInit.scope || null,
                cursorIndex: Number.isInteger(sessionInit.cursorIndex) ? sessionInit.cursorIndex : 0,
                anchorMessageId: sessionInit.anchorMessageId ?? null,
                fallbackOnly: Boolean(sessionInit.fallbackOnly),
                theme: theme === 'light' ? 'light' : 'dark',
                lastKnownBounds: sanitizeBounds(targetBounds),
                lastKnownScrollY: sanitizeScrollY(sessionInit.initialScrollY),
                pendingInitialMaximize: Boolean(targetBounds?.maximized),
                cleanup: cleanupViewerSession,
            };
            viewerSessions.set(viewerContents, sessionRecord);
        }

        viewerContents.on('did-navigate', (_event, url) => {
            if (!hasCommittedInitialPage && isApplicationPageUrl(url, ['modules/text-viewer.html'], projectRoot)) {
                hasCommittedInitialPage = true;
                return;
            }
            cleanupViewerSession();
        });
        viewerContents.on('render-process-gone', () => cleanupViewerSession());
        viewerContents.once('destroyed', () => cleanupViewerSession());
        viewerContents.on('did-finish-load', syncViewerZoom);
        textViewerWindow.loadFile(path.join(__dirname, '..', 'text-viewer.html'), {
            query: { payload: 'ipc', title: title || '阅读模式', theme: theme || 'dark' },
        }).catch(err => {
            cleanupViewerSession();
            if (!textViewerWindow.isDestroyed()) textViewerWindow.close();
            console.error('[Main Process] Failed to load text viewer', err);
        });

        openChildWindows.push(textViewerWindow);
        textViewerWindow.setMenu(null);

        const armPendingMaximizeGuard = () => {
            clearTimeout(pendingMaximizeTimer);
            pendingMaximizeTimer = setTimeout(() => {
                pendingMaximizeTimer = null;
                if (sessionRecord) sessionRecord.pendingInitialMaximize = false;
            }, 600);
        };

        const handleMaximizeStateChange = (maximized) => {
            clearTimeout(pendingMaximizeTimer);
            pendingMaximizeTimer = null;
            if (sessionRecord) sessionRecord.pendingInitialMaximize = false;
            if (!isQuitting()) {
                updateTrackedBounds({ forceMaximized: maximized });
                if (boundsTrackingReady) scheduleBoundsSave();
            }
        };

        textViewerWindow.once('ready-to-show', () => {
            if (isQuitting() || textViewerWindow.isDestroyed()) return;
            syncViewerZoom();
            if (restoreMode) {
                (textViewerWindow.showInactive || textViewerWindow.show).call(textViewerWindow);
                if (targetBounds?.maximized) textViewerWindow.maximize?.();
            } else {
                if (targetBounds?.maximized) textViewerWindow.maximize();
                textViewerWindow.show();
            }
            if (targetBounds?.maximized) {
                armPendingMaximizeGuard();
            } else {
                updateTrackedBounds();
            }
            boundsTrackingTimer = setTimeout(() => {
                boundsTrackingTimer = null;
                boundsTrackingReady = true;
                if (!isQuitting() && sessionRecord && !sessionRecord.pendingInitialMaximize) {
                    updateTrackedBounds();
                }
            }, 250);
        });

        textViewerWindow.on('resize', scheduleBoundsSave);
        textViewerWindow.on('move', scheduleBoundsSave);
        textViewerWindow.on('maximize', () => handleMaximizeStateChange(true));
        textViewerWindow.on('unmaximize', () => handleMaximizeStateChange(false));
        textViewerWindow.on('close', () => {
            clearTimeout(boundsSaveTimer);
            boundsSaveTimer = null;
            if (boundsTrackingReady && !isQuitting()) saveViewerBounds();
        });

        textViewerWindow.on('closed', () => {
            clearTimeout(boundsSaveTimer);
            clearTimeout(boundsTrackingTimer);
            clearTimeout(pendingMaximizeTimer);
            boundsSaveTimer = null;
            boundsTrackingTimer = null;
            pendingMaximizeTimer = null;
            cleanupViewerSession();
            if (Array.isArray(openChildWindows)) {
                const index = openChildWindows.indexOf(textViewerWindow);
                if (index >= 0) openChildWindows.splice(index, 1);
            }
            if (!isQuitting()) {
                const focusTarget = (openerWindow && !openerWindow.isDestroyed()) ? openerWindow : activeMainForZoom();
                if (focusTarget && !focusTarget.isDestroyed()) focusTarget.focus();
            }
        });

        return textViewerWindow;
    }

    ipcMain.handle('display-text-content-in-viewer', async (event, textContent, windowTitle, theme, assistantSegments, mode) => {
        if (typeof textContent !== 'string') throw new TypeError('Text viewer requires a string body');
        const openerWindow = BrowserWindow.fromWebContents(event.sender);
        createTextViewerWindow({
            initialPayload: {
                text: textContent,
                ...(mode === 'canvas-html' ? { mode } : {}),
                ...(Array.isArray(assistantSegments) ? { assistantSegments } : {}),
            },
            title: windowTitle || '阅读模式',
            theme: theme || 'dark',
            openerWindow,
            isChatReader: false,
            sessionInit: null,
            mode: mode === 'canvas-html' ? mode : null,
        });
    });

    ipcMain.handle('text-viewer:open-message', async (event, request = {}) => {
        try {
            if (!isAllowedMainChatSender(event)) {
                return { ok: false, code: 'FORBIDDEN', error: '当前窗口不允许直接打开楼层阅读会话' };
            }
            if (!request || typeof request !== 'object') {
                return { ok: false, code: 'INVALID_REQUEST', error: '无效的打开请求' };
            }

            let scope;
            try {
                scope = createReaderScope({
                    itemId: request.itemId,
                    itemType: request.itemType,
                    topicId: request.topicId,
                });
            } catch {
                return { ok: false, code: 'INVALID_PATH', error: '非法的话题标识' };
            }

            const theme = request.theme === 'light' ? 'light' : 'dark';
            const messageId = (request.messageId !== undefined && request.messageId !== null && String(request.messageId) !== '')
                ? String(request.messageId)
                : null;

            const resolveFallbackDto = async () => {
                if (request.fallback === undefined || request.fallback === null) return null;
                const check = validateFallbackPayload(request.fallback);
                if (!check.ok) return { error: check };
                const fallbackDto = await buildFallbackFloorDTO({
                    fallback: check.value,
                    scope,
                    theme,
                    messageId,
                    deps: speakerDeps,
                });
                return { dto: fallbackDto };
            };

            const queue = getHistoryMutationQueue();
            const histResult = await readHistorySafely({
                queue,
                scope,
                userDataDir: context?.USER_DATA_DIR,
            });

            let dto = null;
            let sessionInit = null;

            if (!histResult.ok) {
                // Only degrade to fallback when the topic history is genuinely missing; never swallow permission/corrupt/IO errors
                if (histResult.code !== 'TOPIC_MISSING') {
                    return { ok: false, code: histResult.code, error: histResult.error };
                }
                const fb = await resolveFallbackDto();
                if (!fb) {
                    return { ok: false, code: histResult.code, error: histResult.error };
                }
                if (fb.error) {
                    return { ok: false, code: fb.error.code, error: fb.error.error };
                }
                dto = fb.dto;
                sessionInit = { scope: null, cursorIndex: 0, anchorMessageId: null, fallbackOnly: true };
            } else {
                const index = await getFloorIndex(histResult.history);
                const foundIndex = messageId !== null ? index.byMessageId.get(messageId) : undefined;
                if (foundIndex === undefined) {
                    const fb = await resolveFallbackDto();
                    if (!fb) {
                        return { ok: false, code: 'MESSAGE_NOT_FOUND', error: '未在话题历史中找到该消息' };
                    }
                    if (fb.error) {
                        return { ok: false, code: fb.error.code, error: fb.error.error };
                    }
                    dto = fb.dto;
                    sessionInit = { scope: null, cursorIndex: 0, anchorMessageId: null, fallbackOnly: true };
                } else {
                    const item = index.items[foundIndex];
                    const entry = histResult.history[item.arrayIndex];
                    dto = await buildFloorDTO({
                        entry,
                        item,
                        total: index.items.length,
                        scope,
                        theme,
                        deps: speakerDeps,
                    });
                    sessionInit = {
                        scope,
                        cursorIndex: foundIndex,
                        anchorMessageId: item.messageId,
                        fallbackOnly: false,
                    };
                }
            }

            const openerWindow = BrowserWindow.fromWebContents(event.sender);
            if (!sessionInit.fallbackOnly && sessionInit.scope) {
                restoreStore.markTouched();
            }
            createTextViewerWindow({
                initialPayload: dto,
                title: dto.windowTitle,
                theme: dto.theme,
                openerWindow,
                isChatReader: true,
                sessionInit,
            });
            return { ok: true };
        } catch (error) {
            console.error('[Main Process] text-viewer:open-message failed:', error);
            return { ok: false, code: error?.code || 'INTERNAL_ERROR', error: error?.message || String(error) };
        }
    });

    function resolveViewerSession(event) {
        const sender = event?.sender;
        const frame = event?.senderFrame;
        const session = viewerSessions.get(sender);
        if (
            !session ||
            !sender ||
            sender.isDestroyed?.() ||
            sender !== session.viewerContents ||
            !frame ||
            frame !== sender.mainFrame ||
            frame.detached ||
            !isApplicationPageUrl(frame.url, ['modules/text-viewer.html'], projectRoot) ||
            !isApplicationPageUrl(sender.getURL?.(), ['modules/text-viewer.html'], projectRoot)
        ) {
            return null;
        }
        return session;
    }

    ipcMain.handle('text-viewer:navigate-floor', async (event, payload = {}) => {
        try {
            const session = resolveViewerSession(event);
            if (!session) {
                return { ok: false, code: 'FORBIDDEN', error: '无权调用翻页接口' };
            }
            if (session.fallbackOnly || !session.scope) {
                return { ok: false, code: 'NAV_DISABLED', error: '当前只读模式不支持翻页' };
            }
            const hasTargetFloor = payload?.targetFloor !== undefined && payload?.targetFloor !== null;
            const targetFloor = payload?.targetFloor;
            const delta = payload?.delta;
            if (hasTargetFloor) {
                if (!Number.isInteger(targetFloor) || targetFloor <= 0) {
                    return { ok: false, code: 'INVALID_FLOOR', error: '楼层号必须是正整数' };
                }
            } else if (!Number.isInteger(delta)) {
                return { ok: false, code: 'INVALID_DELTA', error: '翻页步长必须是整数' };
            }

            const queue = getHistoryMutationQueue();
            const histResult = await readHistorySafely({
                queue,
                scope: session.scope,
                userDataDir: context?.USER_DATA_DIR,
            });
            if (!histResult.ok) {
                return { ok: false, code: histResult.code, error: histResult.error };
            }

            const index = await getFloorIndex(histResult.history);
            if (index.items.length === 0) {
                return { ok: false, code: 'EMPTY_TOPIC', error: '当前话题暂无可阅读楼层' };
            }

            let nextIndex;
            let notice;
            if (hasTargetFloor) {
                if (!index.byFloorNumber.has(targetFloor)) {
                    return { ok: false, code: 'FLOOR_NOT_FOUND', error: `未找到 #${targetFloor} 楼层` };
                }
                nextIndex = index.byFloorNumber.get(targetFloor);
            } else {
                const anchor = resolveNavigationAnchor(index, session);
                notice = anchor.notice;
                nextIndex = Math.max(0, Math.min(index.items.length - 1, anchor.baseIndex + delta));
            }
            const item = index.items[nextIndex];
            const entry = histResult.history[item.arrayIndex];
            const prevCursorIndex = session.cursorIndex;
            const prevAnchorMessageId = session.anchorMessageId;
            session.cursorIndex = nextIndex;
            session.anchorMessageId = item.messageId;
            const floorChanged = prevCursorIndex !== nextIndex || (prevAnchorMessageId ?? null) !== (item.messageId ?? null);
            if (floorChanged || notice === FLOOR_SHIFT_NOTICE) {
                session.lastKnownScrollY = 0;
            }

            const dto = await buildFloorDTO({
                entry,
                item,
                total: index.items.length,
                scope: session.scope,
                theme: session.theme || 'dark',
                notice,
                deps: speakerDeps,
            });
            return { ok: true, dto };
        } catch (error) {
            console.error('[Main Process] text-viewer:navigate-floor failed:', error);
            return { ok: false, code: error?.code || 'INTERNAL_ERROR', error: error?.message || String(error) };
        }
    });

    ipcMain.handle('text-viewer:get-tool-records', async (event, payload = {}) => {
        try {
            const session = resolveViewerSession(event);
            if (!session) {
                return { success: false, code: 'FORBIDDEN', error: '无权读取工具调用记录' };
            }
            if (!Array.isArray(payload?.ids)) {
                return { success: false, code: 'INVALID_ARGS', error: '记录 ID 列表参数无效。' };
            }
            const ids = Array.from(new Set(
                payload.ids
                    .filter(id => typeof id === 'string' && id.trim().length > 0)
                    .map(id => id.trim())
            ));
            if (ids.length > 1) {
                return { success: false, code: 'INVALID_ARGS', error: '单次仅支持查询一条工具记录。' };
            }
            if (ids.length === 1 && !TOOL_RECORD_ID_RE.test(ids[0])) {
                return { success: false, code: 'INVALID_ARGS', error: '工具记录 ID 格式无效。' };
            }
            if (session.fallbackOnly || !session.scope?.itemId || !session.scope?.topicId) {
                return {
                    success: true,
                    code: 'NO_SESSION_SCOPE',
                    data: {
                        records: {},
                        missingIds: ids,
                        authStatus: 'unavailable',
                        errorMessage: '当前只读模式未绑定聊天会话',
                    },
                };
            }
            if (!ids.length) {
                return {
                    success: true,
                    data: { records: {}, missingIds: [], authStatus: 'ok' },
                };
            }
            const reader = typeof context?.getToolRecordReader === 'function'
                ? context.getToolRecordReader()
                : getToolRecordReader();
            if (!reader) {
                return {
                    success: true,
                    data: {
                        records: {},
                        missingIds: ids,
                        authStatus: 'unconfigured',
                        errorMessage: '工具记录查询尚未启用',
                    },
                };
            }
            const data = await reader.getRecords({
                ids,
                view: payload?.view === 'summary' ? 'summary' : 'detail',
            });
            return { success: true, data };
        } catch (error) {
            console.error('[Main Process] text-viewer:get-tool-records failed:', error);
            return { success: false, code: error?.code || 'INTERNAL_ERROR', error: error?.message || String(error) };
        }
    });

    async function captureSessionScrollY(session) {
        const fallbackY = sanitizeScrollY(session.lastKnownScrollY);
        const wc = session.viewerContents;
        if (
            !wc ||
            wc.isDestroyed?.() ||
            wc.isCrashed?.() ||
            wc.isLoadingMainFrame?.() ||
            typeof wc.executeJavaScript !== 'function'
        ) {
            return fallbackY;
        }
        let timer = null;
        try {
            const res = await Promise.race([
                Promise.resolve().then(() => wc.executeJavaScript('window.__vcpReadTextViewerScrollState?.()', true)),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(null), SCROLL_CAPTURE_TIMEOUT_MS);
                }),
            ]);
            if (!res || typeof res !== 'object') return fallbackY;
            if (normalizeMessageId(res.messageId) !== normalizeMessageId(session.anchorMessageId)) return fallbackY;
            if (res.cursorIndex !== session.cursorIndex) return fallbackY;
            if (typeof res.scrollY !== 'number' || !Number.isFinite(res.scrollY) || res.scrollY < 0) return fallbackY;
            return sanitizeScrollY(res.scrollY);
        } catch {
            return fallbackY;
        } finally {
            clearTimeout(timer);
        }
    }

    async function restoreTextViewersOnLaunchImpl() {
        if (launchRestoreStarted) {
            return { restored: 0, skipped: 0, aborted: false, alreadyRan: true };
        }
        if (isQuitting()) {
            return { restored: 0, skipped: 0, aborted: true, alreadyRan: false };
        }
        launchRestoreStarted = true;

        // Synchronously claim & burn the persisted restore file before any await
        const { entries } = restoreStore.consumePersisted();
        if (!entries.length) {
            return { restored: 0, skipped: 0, aborted: false, alreadyRan: false };
        }

        let restored = 0;
        let skipped = 0;
        let aborted = false;
        let fallbackCascadeIndex = 0;

        const restoreSingleEntry = async (entry) => {
            try {
                let scope;
                try {
                    scope = createReaderScope(entry.scope);
                } catch {
                    return 'skipped';
                }

                const histResult = await readHistorySafely({
                    queue: getHistoryMutationQueue(),
                    scope,
                    userDataDir: context?.USER_DATA_DIR,
                });
                if (isQuitting()) return 'aborted';
                if (!histResult.ok) return 'skipped';

                const index = await getFloorIndex(histResult.history);
                if (isQuitting()) return 'aborted';
                if (index.items.length === 0) return 'skipped';

                const anchor = resolveNavigationAnchor(index, {
                    cursorIndex: entry.cursorIndex,
                    anchorMessageId: entry.anchorMessageId,
                });
                const exactMatch = !anchor.notice && (entry.anchorMessageId !== null || anchor.baseIndex === entry.cursorIndex);
                const initialScrollY = (exactMatch && entry.scrollY > 0) ? sanitizeScrollY(entry.scrollY) : 0;

                const item = index.items[anchor.baseIndex];
                const dto = await buildFloorDTO({
                    entry: histResult.history[item.arrayIndex],
                    item,
                    total: index.items.length,
                    scope,
                    theme: activeRestoreTheme || 'dark',
                    notice: anchor.notice,
                    deps: speakerDeps,
                });
                if (isQuitting()) return 'aborted';
                if (initialScrollY > 0) dto.initialScrollY = initialScrollY;

                const workAreas = (screen.getAllDisplays?.() || []).map((display) => display.workArea);
                const primaryWorkArea = screen.getPrimaryDisplay?.()?.workArea || workAreas[0] || null;
                const resolvedBounds = resolveRestoredWindowBounds(entry.bounds, workAreas, {
                    primaryWorkArea,
                    fallbackIndex: fallbackCascadeIndex,
                });
                if (resolvedBounds.usedFallback) fallbackCascadeIndex += 1;

                // Synchronously create window (registers into viewerSessions) and pop pending queue with zero awaits between
                createTextViewerWindow({
                    initialPayload: dto,
                    title: dto.windowTitle,
                    theme: dto.theme,
                    openerWindow: null,
                    isChatReader: true,
                    restoreMode: true,
                    initialBounds: resolvedBounds,
                    sessionInit: {
                        scope,
                        cursorIndex: anchor.baseIndex,
                        anchorMessageId: item.messageId,
                        fallbackOnly: false,
                        initialScrollY,
                    },
                });
                restoreStore.completePendingEntry(entry);
                return 'restored';
            } catch (error) {
                console.warn('[Main Process] Failed to restore text viewer window:', error?.message || error);
                return isQuitting() ? 'aborted' : 'skipped';
            }
        };

        activeRestoreTheme = await resolveLiveThemeAsync('dark');
        try {
            for (const entry of entries) {
                if (isQuitting()) {
                    aborted = true;
                    break;
                }
                const status = await restoreSingleEntry(entry);
                if (status === 'aborted') {
                    aborted = true;
                    break;
                }
                if (status === 'restored') {
                    restored += 1;
                } else {
                    restoreStore.completePendingEntry(entry);
                    skipped += 1;
                }
            }
        } finally {
            activeRestoreTheme = null;
        }

        return { restored, skipped, aborted, alreadyRan: false };
    }

    async function flushAndPersistTextViewersBeforeQuitImpl() {
        if (quitPersistPromise) {
            return quitPersistPromise;
        }
        quitPersistPromise = (async () => {
            const state = restoreStore.getState();
            if (!state.hasHydrated && !state.touched) {
                return restoreStore.persistOnExitSync([]);
            }

            const targets = [];
            for (const session of viewerSessions.values()) {
                if (session.fallbackOnly || !session.scope) continue;
                const win = session.window;
                if (win && win.isDestroyed?.()) continue;

                let bounds = session.lastKnownBounds ? { ...session.lastKnownBounds } : null;
                const canLiveSample = Boolean(
                    win &&
                    !win.isDestroyed?.() &&
                    !session.pendingInitialMaximize &&
                    (typeof win.isVisible !== 'function' || win.isVisible()),
                );
                if (canLiveSample) {
                    bounds = captureWindowBounds(win, bounds);
                } else if (!bounds && win && !win.isDestroyed?.()) {
                    bounds = captureWindowBounds(win, null, {
                        preservePendingMaximize: session.pendingInitialMaximize,
                    });
                }

                targets.push({
                    session,
                    scope: {
                        itemType: session.scope.itemType,
                        itemId: session.scope.itemId,
                        topicId: session.scope.topicId,
                    },
                    anchorMessageId: session.anchorMessageId ?? null,
                    cursorIndex: session.cursorIndex,
                    fallbackScrollY: sanitizeScrollY(session.lastKnownScrollY),
                    bounds,
                });
            }

            const settled = await Promise.allSettled(targets.map((target) => captureSessionScrollY(target.session)));
            const liveEntries = targets.map((target, idx) => {
                const outcome = settled[idx];
                const scrollY = (outcome && outcome.status === 'fulfilled')
                    ? sanitizeScrollY(outcome.value)
                    : target.fallbackScrollY;
                return {
                    scope: target.scope,
                    anchorMessageId: target.anchorMessageId,
                    cursorIndex: target.cursorIndex,
                    scrollY,
                    ...(target.bounds ? { bounds: target.bounds } : {}),
                };
            });

            return restoreStore.persistOnExitSync(liveEntries);
        })();
        return quitPersistPromise;
    }

    activeTextViewerLifecycle = {
        restoreTextViewersOnLaunch: restoreTextViewersOnLaunchImpl,
        flushAndPersistTextViewersBeforeQuit: flushAndPersistTextViewersBeforeQuitImpl,
    };

    ipcHandlersRegistered = true;
}

async function restoreTextViewersOnLaunch() {
    if (!activeTextViewerLifecycle) {
        return { restored: 0, skipped: 0, aborted: false, alreadyRan: false, uninitialized: true };
    }
    return activeTextViewerLifecycle.restoreTextViewersOnLaunch();
}

async function flushAndPersistTextViewersBeforeQuit() {
    if (!activeTextViewerLifecycle) {
        return { wrote: false, count: 0, skipped: true, uninitialized: true };
    }
    return activeTextViewerLifecycle.flushAndPersistTextViewersBeforeQuit();
}

module.exports = {
    initialize,
    disposeAttachmentEditSessions,
    disposeAttachmentEditSessionsSync,
    restoreTextViewersOnLaunch,
    flushAndPersistTextViewersBeforeQuit,
};
