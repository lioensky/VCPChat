// modules/ipc/windowHandlers.js
const { ipcMain, app, BrowserWindow, clipboard, screen } = require('electron');
const viewerLayouts = new WeakMap();
const OCR_PANEL_WIDTH = 380;
const crypto = require('crypto');
const path = require('path');
const { PRELOAD_ROLES, resolveAppPreload } = require('../services/preloadPaths');
const windowPinService = require('../services/windowPinService');
const { createDesktopTaskNotificationService } = require('../services/desktopTaskNotification');

/**
 * Initializes window control IPC handlers.
 * @param {BrowserWindow} mainWindow The main window instance.
 * @param {BrowserWindow[]} openChildWindows - A reference to the array holding all open child windows.
 */
let ipcHandlersRegistered = false;
let forumWindowInstance = null;
let memoWindowInstance = null;
let logWindowInstance = null;
let desktopTaskNotifyWindowRef = null;
let desktopTaskNotifyOptions = {};
let desktopTaskNotificationService = null;

/**
 * 大体积 payload（如截图 dataURL/Blob）通过 token 在主进程内一次性缓存，
 * 由目标窗口通过 IPC 拉取，避免走 URL 参数（Chromium 对 URL 长度有上限，
 * 长截图会被截断或彻底打不开窗口）。
 */
const imageViewerPayloads = new Map(); // token -> { src, title, theme, gallery?, index?, createdAt }
const MAX_GALLERY_IMAGES = 200;
const isImageSource = src => typeof src === 'string' && src.length > 0;
const imageTitle = (title, fallback = '') =>
    typeof title === 'string' && title && !/^data:/i.test(title.trimStart()) ? title : fallback;
const imageTheme = theme => theme === 'light' ? 'light' : 'dark';

function sanitizeImageGallery(items, selectedIndex, selectedSrc) {
    if (!Array.isArray(items) || !Number.isInteger(selectedIndex) || selectedIndex < 0
        || selectedIndex >= items.length || items[selectedIndex]?.src !== selectedSrc) return {};

    const gallery = [];
    let index = -1;
    for (let i = 0; i < items.length && gallery.length < MAX_GALLERY_IMAGES; i++) {
        const item = items[i];
        if (!isImageSource(item?.src)) continue;
        if (i === selectedIndex) index = gallery.length;
        gallery.push({ src: item.src, title: imageTitle(item.title) });
    }
    return index >= 0 && gallery.length > 1 ? { gallery, index } : {};
}
const IMAGE_PAYLOAD_TTL_MS = 10 * 60 * 1000; // 10 分钟兜底过期
const generateImagePayloadToken = () => `imgpld_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}`;
const cleanupExpiredImagePayloads = () => {
    const now = Date.now();
    for (const [token, payload] of imageViewerPayloads.entries()) {
        if (now - payload.createdAt > IMAGE_PAYLOAD_TTL_MS) {
            imageViewerPayloads.delete(token);
        }
    }
};

function initialize(mainWindow, openChildWindows, options = {}) {
    desktopTaskNotifyWindowRef = mainWindow || null;
    if (options && typeof options === 'object') {
        desktopTaskNotifyOptions = { ...desktopTaskNotifyOptions, ...options };
    }
    if (ipcHandlersRegistered) {
        return;
    }

    const hasActiveMainChatWork = typeof options?.hasActiveMainChatWork === 'function'
        ? options.hasActiveMainChatWork
        : () => false;

    const getMainWindow = options.getMainWindow || (() => mainWindow);
    const isDesktopWindowAlive = () => {
        const desktopWindow = require('./desktopHandlers').getDesktopWindow();
        return Boolean(desktopWindow && !desktopWindow.isDestroyed());
    };
    // 还有回复在生成时先不退出：窗口都隐藏，做完再走正常退出（modules/services/streamRuntime/residency.js）
    const holdForReplies = () => options.holdForReplies?.(BrowserWindow.getAllWindows()) ?? false;
    const quitFromMainWindow = () => {
        // Hide immediately while the existing before-quit cleanup runs.
        app.isQuitting = true;
        BrowserWindow.getAllWindows().forEach(w => {
            if (!w.isDestroyed()) w.hide();
        });
        app.quit();
    };

    // --- Window Control IPC Handlers ---
    ipcMain.on('minimize-window', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.minimize();
        }
    });

    ipcMain.on('maximize-window', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            if (win.isMaximized()) {
                win.unmaximize();
            } else {
                win.maximize();
            }
        }
    });

    ipcMain.on('unmaximize-window', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.unmaximize();
        }
    });

    ipcMain.handle('supports-pin-window', (event) => {
        if (!windowPinService.WindowPinDriver?.isSupported?.()) return false;
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win || win === mainWindow) return false;
        if (event.sender !== win.webContents) return false;
        if (windowPinService.isExcludedWindow?.(win, mainWindow)) return false;
        return true;
    });

    ipcMain.handle('toggle-pin-window', (event) => {
        if (!windowPinService.WindowPinDriver?.isSupported?.()) return false;
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win || win === mainWindow) return false;
        if (event.sender !== win.webContents) return false;
        if (windowPinService.isExcludedWindow?.(win, mainWindow)) return false;
        return windowPinService.togglePin(win);
    });

    ipcMain.handle('is-window-pinned', (event) => {
        if (!windowPinService.WindowPinDriver?.isSupported?.()) return false;
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win || win === mainWindow) return false;
        if (event.sender !== win.webContents) return false;
        if (windowPinService.isExcludedWindow?.(win, mainWindow)) return false;
        return windowPinService.isPinned(win);
    });

    ipcMain.handle('request-main-window-close', (event, intent) => {
        const win = getMainWindow();
        if (!win || win.isDestroyed() || event.sender !== win.webContents
            || !event.senderFrame || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.detached) {
            return 'denied';
        }
        if (intent !== 'idle' && intent !== 'busy' && intent !== 'confirmed') return 'denied';
        if (app.isQuitting) return 'quitting';
        if (intent !== 'confirmed') {
            if (isDesktopWindowAlive()) {
                win.hide();
                return 'hidden';
            }
            if (holdForReplies()) return 'hidden';
            if (intent === 'busy' || hasActiveMainChatWork()) return 'confirm';
        }
        quitFromMainWindow();
        return 'quitting';
    });

    ipcMain.on('close-window', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            // BrowserWindow.fromWebContents() may resolve a WebContentsView to
            // its owner window. A child surface must never be allowed to close
            // that owner through the generic window-control channel.
            if (event.sender !== win.webContents) {
                console.warn('[WindowHandlers] Ignored close-window from non-window webContents.');
                return;
            }
            // If it's the main window, check if the desktop window is alive.
            // If so, hide the main window to tray instead of quitting.
            if (win === mainWindow) {
                const desktopHandlers = require('./desktopHandlers');
                const desktopWindow = desktopHandlers.getDesktopWindow();
                if (desktopWindow && !desktopWindow.isDestroyed()) {
                    // 桌面窗口存在时，主窗口关闭 → 最小化到托盘
                    console.log('[WindowHandlers] Desktop window is active. Hiding main window to tray instead of quitting.');
                    win.hide();
                } else if (!holdForReplies()) {
                    // 桌面窗口不存在时，正常退出
                    quitFromMainWindow();
                }
            } else {
                win.close();
            }
        }
    });

    ipcMain.on('hide-window', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
            win.hide();
        }
    });

    ipcMain.on('toggle-notifications-sidebar', () => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('do-toggle-notifications-sidebar');
        }
    });

    ipcMain.on('open-dev-tools', () => {
        console.log('[Main Process] Received open-dev-tools event.'); 
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.openDevTools({ mode: 'detach' });
            console.log('[Main Process] Attempting to open detached dev tools.'); 
        } else {
            console.error('[Main Process] Cannot open dev tools: mainWindow or webContents is not available or destroyed.'); 
            if (!mainWindow) console.error('[Main Process] mainWindow is null or undefined.');
            else if (!mainWindow.webContents) console.error('[Main Process] mainWindow.webContents is null or undefined.');
            else if (mainWindow.webContents.isDestroyed()) console.error('[Main Process] mainWindow.webContents is destroyed.');
        }
    });

    /**
     * 渲染进程把大 payload（如完整 dataURL/Blob 转成的 dataURL）注册到主进程，
     * 拿到一个一次性 token，用于在打开图片预览窗口时跨进程取数据，
     * 避免把超长字符串塞到 BrowserWindow.loadURL 的 query 参数里。
     */
    ipcMain.handle('image-viewer:register-payload', (_event, payload = {}) => {
        cleanupExpiredImagePayloads();
        const { src, title, theme } = payload || {};
        if (!isImageSource(src)) {
            throw new Error('image-viewer:register-payload requires a non-empty "src" string.');
        }
        const token = generateImagePayloadToken();
        imageViewerPayloads.set(token, {
            src,
            title: imageTitle(title, '图片预览'),
            theme: imageTheme(theme),
            createdAt: Date.now(),
        });
        return token;
    });

    /**
     * 图片预览窗口加载完毕后通过此通道一次性拉走 payload，主进程随即清理引用。
     */
    ipcMain.handle('image-viewer:consume-payload', (_event, token) => {
        if (!token || typeof token !== 'string') return null;
        const payload = imageViewerPayloads.get(token);
        if (!payload) return null;
        imageViewerPayloads.delete(token);
        return {
            src: payload.src,
            title: payload.title,
            theme: payload.theme,
            ...(payload.gallery ? { gallery: payload.gallery, index: payload.index } : {}),
            ...(payload.editTarget ? { editTarget: payload.editTarget } : {}),
        };
    });

    /**
     * Chromium 的 Async Clipboard API 在部分版本中不接受 image/gif。
     * 将原始 GIF 字节交给 Electron 主进程写入原生剪贴板格式，保留全部动画帧。
     */
    ipcMain.handle('image-viewer:copy-gif', (_event, gifBytes) => {
        const buffer = Buffer.from(gifBytes || []);
        const isGif = buffer.length >= 6
            && (buffer.subarray(0, 6).toString('ascii') === 'GIF87a'
                || buffer.subarray(0, 6).toString('ascii') === 'GIF89a');

        if (!isGif) {
            throw new Error('拒绝写入剪贴板：数据不是有效的 GIF。');
        }

        const MAX_GIF_CLIPBOARD_BYTES = 100 * 1024 * 1024;
        if (buffer.length > MAX_GIF_CLIPBOARD_BYTES) {
            throw new Error('GIF 超过 100 MB，无法复制到剪贴板。');
        }

        const format = process.platform === 'darwin' ? 'public.gif' : 'image/gif';
        clipboard.writeBuffer(format, buffer);
        return { success: true, format, size: buffer.length };
    });

    ipcMain.handle('image-viewer:set-ocr-open', (event, open) => {
        const state = viewerLayouts.get(event.sender);
        if (!state || typeof open !== 'boolean' || !event.senderFrame ||
            event.senderFrame !== event.sender.mainFrame || state.win.isDestroyed()) return false;
        if (state.open === open) return true;
        state.open = open;
        const win = state.win;
        const bounds = win.getBounds();
        if (open) {
            const area = screen.getDisplayMatching(bounds).workArea;
            if (!win.isMaximized() && !win.isFullScreen() &&
                bounds.x + bounds.width + OCR_PANEL_WIDTH <= area.x + area.width) {
                const expanded = { ...bounds, width: bounds.width + OCR_PANEL_WIDTH };
                win.setBounds(expanded);
                state.restore = { original: bounds, expanded: win.getBounds() };
            }
        } else {
            const restore = state.restore;
            state.restore = null;
            if (restore && !win.isMaximized() && !win.isFullScreen() &&
                ['x', 'y', 'width', 'height'].every(key => bounds[key] === restore.expanded[key])) {
                win.setBounds(restore.original);
            }
        }
        return true;
    });

    ipcMain.on('open-image-viewer', (_event, payload = {}) => {
        const src = payload?.src;
        if (!isImageSource(src)) {
            console.error('[WindowHandlers] open-image-viewer requires a non-empty src string.');
            return;
        }
        const title = imageTitle(payload.title, '图片预览');
        const theme = imageTheme(payload.theme);
        const galleryFields = sanitizeImageGallery(payload.gallery, payload.index, src);

        const editTarget = payload?.editTarget && typeof payload.editTarget === 'object' ? payload.editTarget : null;
        // 图片列表、data URL、超长地址或附件写回目标均用令牌传递，避免被窗口 URL 截断。
        const needsToken = Boolean(editTarget) || galleryFields.gallery || /^data:/i.test(src) || src.length > 1500;

        let token = null;
        if (needsToken) {
            cleanupExpiredImagePayloads();
            token = generateImagePayloadToken();
            imageViewerPayloads.set(token, {
                src,
                title,
                theme,
                ...galleryFields,
                ...(editTarget ? { editTarget } : {}),
                createdAt: Date.now(),
            });
        }

        const imageViewerWindow = new BrowserWindow({
            width: 1000,
            height: 800,
            minWidth: 600,
            minHeight: 500,
            title,
            modal: false,
            frame: false, // 移除原生窗口框架
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }), // 隐藏标题栏
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
            icon: path.join(__dirname, '../../assets/icon.png'), // Correct path from this file's location
            show: false,
        });

        viewerLayouts.set(imageViewerWindow.webContents, { win: imageViewerWindow, open: false, restore: null });
        imageViewerWindow.setMenu(null);

        const queryParts = [
            token ? `token=${encodeURIComponent(token)}` : `src=${encodeURIComponent(src)}`,
            `title=${encodeURIComponent(title)}`,
            `theme=${encodeURIComponent(theme)}`,
        ];
        const url = `file://${path.join(__dirname, '../../modules/image-viewer.html')}?${queryParts.join('&')}`;
        imageViewerWindow.loadURL(url);

        imageViewerWindow.once('ready-to-show', () => {
            imageViewerWindow.show();
        });

        // Add to the list of open windows to receive theme updates
        openChildWindows.push(imageViewerWindow);

        imageViewerWindow.on('closed', () => {
            // 兜底清理：万一渲染进程没拉走 payload，窗口关闭时也释放掉。
            if (token && imageViewerPayloads.has(token)) {
                imageViewerPayloads.delete(token);
            }
            const index = openChildWindows.indexOf(imageViewerWindow);
            if (index > -1) {
                openChildWindows.splice(index, 1);
            }
        });
    });

    ipcMain.on('open-forum-window', (_event) => {
        if (forumWindowInstance && !forumWindowInstance.isDestroyed()) {
            if (!forumWindowInstance.isVisible()) {
                forumWindowInstance.show();
            }
            forumWindowInstance.focus();
            return;
        }

        const forumWindow = new BrowserWindow({
            width: 1200,
            height: 800,
            minWidth: 800,
            minHeight: 600,
            title: 'VCP 论坛',
            modal: false,
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
            icon: path.join(__dirname, '../../assets/icon.png'),
            show: false,
        });

        forumWindowInstance = forumWindow;

        forumWindow.setMenu(null);

        const url = `file://${path.join(__dirname, '../../Forummodules/forum.html')}`;
        forumWindow.loadURL(url);

        forumWindow.once('ready-to-show', () => {
            forumWindow.show();
        });

        // Add to the list of open windows to receive theme updates
        openChildWindows.push(forumWindow);

        forumWindow.on('close', (event) => {
            if (process.platform === 'darwin') {
                event.preventDefault();
                forumWindow.hide();
            }
        });

        forumWindow.on('closed', () => {
            const index = openChildWindows.indexOf(forumWindow);
            if (index > -1) {
                openChildWindows.splice(index, 1);
            }
            forumWindowInstance = null;
        });
    });

    ipcMain.on('open-memo-window', (_event) => {
        if (memoWindowInstance && !memoWindowInstance.isDestroyed()) {
            if (!memoWindowInstance.isVisible()) {
                memoWindowInstance.show();
            }
            memoWindowInstance.focus();
            return;
        }

        const memoWindow = new BrowserWindow({
            width: 1200,
            height: 800,
            minWidth: 800,
            minHeight: 600,
            title: 'VCP Memo 中心',
            modal: false,
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
            icon: path.join(__dirname, '../../assets/icon.png'),
            show: false,
        });

        memoWindowInstance = memoWindow;

        memoWindow.setMenu(null);

        const url = `file://${path.join(__dirname, '../../Memomodules/memo.html')}`;
        memoWindow.webContents.on('will-navigate', (navEvent, navigationUrl) => {
            if (typeof navigationUrl === 'string' && !navigationUrl.includes('Memomodules/memo.html') && !navigationUrl.includes('Memomodules\\memo.html')) {
                navEvent.preventDefault();
            }
        });
        memoWindow.loadURL(url);

        memoWindow.once('ready-to-show', () => {
            memoWindow.show();
        });

        // Add to the list of open windows to receive theme updates
        openChildWindows.push(memoWindow);

        memoWindow.on('close', (event) => {
            if (process.platform === 'darwin') {
                event.preventDefault();
                memoWindow.hide();
            }
        });

        memoWindow.on('closed', () => {
            const index = openChildWindows.indexOf(memoWindow);
            if (index > -1) {
                openChildWindows.splice(index, 1);
            }
        memoWindowInstance = null;
        });
    });

    ipcMain.on('open-log-window', (_event) => {
        if (logWindowInstance && !logWindowInstance.isDestroyed()) {
            if (!logWindowInstance.isVisible()) {
                logWindowInstance.show();
            }
            logWindowInstance.focus();
            return;
        }

        const logWindow = new BrowserWindow({
            width: 450,
            height: 820,
            minWidth: 450,
            minHeight: 560,
            title: 'VCP日志中心',
            modal: false,
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
            icon: path.join(__dirname, '../../assets/icon.png'),
            show: false,
        });

        logWindowInstance = logWindow;
        logWindow.setMenu(null);

        const url = `file://${path.join(__dirname, '../../Logmodules/log.html')}`;
        logWindow.loadURL(url);

        logWindow.once('ready-to-show', () => {
            logWindow.show();
        });

        openChildWindows.push(logWindow);

        logWindow.on('close', (event) => {
            if (process.platform === 'darwin') {
                event.preventDefault();
                logWindow.hide();
            }
        });

        logWindow.on('closed', () => {
            const index = openChildWindows.indexOf(logWindow);
            if (index > -1) {
                openChildWindows.splice(index, 1);
            }
            logWindowInstance = null;
        });
    });

    ipcMain.on('open-task-window', async (_event) => {
        const windowService = require('../services/windowService');
        const WINDOW_APP_IDS = require('../services/windowAppIds');
        await windowService.open(WINDOW_APP_IDS.TASK);
    });

    if (typeof ipcMain.removeHandler === 'function') {
        ipcMain.removeHandler('desktop-task-notify');
    }
    ipcMain.handle('desktop-task-notify', async (_event, payload) => {
        if (!desktopTaskNotificationService) {
            desktopTaskNotificationService = createDesktopTaskNotificationService({
                getMainWindow: () => (
                    typeof desktopTaskNotifyOptions.getMainWindow === 'function'
                        ? desktopTaskNotifyOptions.getMainWindow()
                        : desktopTaskNotifyWindowRef
                ),
                settingsManager: {
                    readSettings: () => desktopTaskNotifyOptions.settingsManager?.readSettings?.(),
                },
                projectRoot: desktopTaskNotifyOptions.projectRoot || '',
            });
        }
        return desktopTaskNotificationService.notify(payload);
    });

    windowPinService.setupGlobalWindowPinObserver(app, mainWindow);

    ipcHandlersRegistered = true;
}

module.exports = {
    initialize
};
