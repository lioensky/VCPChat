const { ipcMain, BrowserWindow, dialog } = require('electron');
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const windowService = require('../services/windowService');
const WINDOW_APP_IDS = require('../services/windowAppIds');
const { PRELOAD_ROLES, resolveProjectPreload } = require('../services/preloadPaths');

let mainWindow;
let openChildWindows;
let CANVAS_CACHE_DIR = path.join(__dirname, '..', '..', 'AppData', 'Canvas');
let canvasWindow = null;
let initialFilePath = null;
let activeRootDir = CANVAS_CACHE_DIR;
let activeCanvasContext = 'canvas';
let activeCanvasMetadata = {};
let ipcHandlersRegistered = false;
let autoFillPlaceholder = true;
let canvasSessionVersion = 0;
const pendingCanvasEditRequests = new Map();
const CANVAS_EDIT_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const SUPPORTED_EXTENSIONS = [
    '.txt', '.js', '.py', '.css', '.html', '.json', '.md', '.rs', '.ts',
    '.cpp', '.h', '.cs', '.java', '.go', '.rb', '.php', '.swift', '.kt',
    '.sh', '.yml', '.yaml', '.toml', '.xml'
];
 
function normalizeCanvasOpenRequest(eventOrFilePath, maybeFilePath) {
    if (eventOrFilePath && typeof eventOrFilePath === 'object' && 'sender' in eventOrFilePath) {
        return normalizeCanvasOpenRequest(maybeFilePath);
    }

    if (eventOrFilePath && typeof eventOrFilePath === 'object') {
        const rootDir = eventOrFilePath.rootDir || (
            eventOrFilePath.filePath ? path.dirname(eventOrFilePath.filePath) : CANVAS_CACHE_DIR
        );
        return {
            filePath: eventOrFilePath.filePath || null,
            rootDir,
            context: eventOrFilePath.context || 'canvas',
            metadata: eventOrFilePath.metadata || {},
        };
    }

    return {
        filePath: eventOrFilePath || null,
        rootDir: CANVAS_CACHE_DIR,
        context: 'canvas',
        metadata: {},
    };
}

function setCanvasSession(request) {
    const nextRootDir = path.resolve(request.rootDir || CANVAS_CACHE_DIR);
    const rootChanged = path.resolve(activeRootDir) !== nextRootDir || activeCanvasContext !== (request.context || 'canvas');
    ++canvasSessionVersion;
    activeRootDir = nextRootDir;
    activeCanvasContext = request.context || 'canvas';
    activeCanvasMetadata = request.metadata || {};
    if (rootChanged) {
        initialFilePath = null;
        activeCanvasPath = null;
    }
    if (request.filePath) {
        initialFilePath = request.filePath;
        activeCanvasPath = request.filePath;
    }
}

function getSessionPayload() {
    return {
        context: activeCanvasContext,
        rootDir: activeRootDir,
        metadata: activeCanvasMetadata,
        isDefaultDirectory: activeCanvasContext === 'canvas' && activeRootDir === CANVAS_CACHE_DIR,
        autoFillPlaceholder,
    };
}

function notifyDesktopWidgetSourceSaved(filePath) {
    if (activeCanvasContext !== 'desktop-widget') return;

    const payload = {
        ...activeCanvasMetadata,
        filePath,
        rootDir: activeRootDir,
        context: activeCanvasContext,
    };

    const desktopHandlers = require('./desktopHandlers');
    const desktopWindow = desktopHandlers.getDesktopWindow?.();
    if (desktopWindow && !desktopWindow.isDestroyed()) {
        desktopWindow.webContents.send('desktop-widget-source-saved', payload);
    }
}

function applyTargetReplacement(content, target, replacement) {
    const index = content.indexOf(target);
    if (index < 0) {
        const error = new Error('当前 Canvas 文档中找不到指定 target，提案未提交。');
        error.code = 'CANVAS_TARGET_NOT_FOUND';
        throw error;
    }
    return content.slice(0, index) + replacement + content.slice(index + target.length);
}

function settleCanvasEditRequest(requestId, result) {
    const pending = pendingCanvasEditRequests.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    pendingCanvasEditRequests.delete(requestId);
    pending.resolve(result);
    return true;
}

function rejectAllPendingCanvasEdits(message, code = 'CANVAS_WINDOW_CLOSED') {
    for (const [requestId, pending] of pendingCanvasEditRequests) {
        clearTimeout(pending.timer);
        pending.resolve({
            success: false,
            approved: false,
            code,
            message,
            requestId,
            path: pending.filePath,
        });
    }
    pendingCanvasEditRequests.clear();
}

async function handleCanvasEditDecision(event, decision = {}) {
    const requestId = String(decision.requestId || '');
    const pending = pendingCanvasEditRequests.get(requestId);
    if (!pending || event.sender.id !== pending.webContentsId) return;

    if (decision.approved !== true) {
        const reason = String(decision.reason || '').trim();
        settleCanvasEditRequest(requestId, {
            success: false,
            approved: false,
            code: 'CANVAS_EDIT_REJECTED',
            message: reason || '用户拒绝了 Canvas 编辑提案。',
            reason,
            requestId,
            path: pending.filePath,
        });
        return;
    }

    try {
        if (activeCanvasPath !== pending.filePath) {
            const error = new Error('Canvas 活跃文档已切换，提案未应用。');
            error.code = 'CANVAS_CONTEXT_CHANGED';
            throw error;
        }

        const currentContent = await fs.readFile(pending.filePath, pending.encoding);
        if (currentContent !== pending.originalContent) {
            const error = new Error('Canvas 文档在审阅期间已发生变化，提案未应用。');
            error.code = 'CANVAS_CONTENT_CONFLICT';
            throw error;
        }

        const temporaryPath = `${pending.filePath}.canvas-edit-${process.pid}-${Date.now()}`;
        try {
            await fs.writeFile(temporaryPath, pending.modifiedContent, pending.encoding);
            await fs.move(temporaryPath, pending.filePath, { overwrite: true });
        } finally {
            await fs.remove(temporaryPath).catch(() => {});
        }

        notifyDesktopWidgetSourceSaved(pending.filePath);
        canvasWindow.webContents.send('canvas-file-changed', {
            path: pending.filePath,
            content: pending.modifiedContent,
        });
        const reason = String(decision.reason || '').trim();
        settleCanvasEditRequest(requestId, {
            success: true,
            approved: true,
            code: 'CANVAS_EDIT_APPROVED',
            message: reason
                ? `用户已允许并应用 Canvas 编辑提案。审阅备注：${reason}`
                : '用户已允许并应用 Canvas 编辑提案。',
            reason,
            requestId,
            path: pending.filePath,
        });
    } catch (error) {
        settleCanvasEditRequest(requestId, {
            success: false,
            approved: true,
            code: error.code || 'CANVAS_EDIT_APPLY_FAILED',
            message: error.message,
            requestId,
            path: pending.filePath,
        });
    }
}

function initialize(config) {
    mainWindow = config.mainWindow;
    openChildWindows = config.openChildWindows;
    if (config.CANVAS_CACHE_DIR) {
        const previousDefault = CANVAS_CACHE_DIR;
        CANVAS_CACHE_DIR = path.resolve(config.CANVAS_CACHE_DIR);
        if (activeRootDir === previousDefault) activeRootDir = CANVAS_CACHE_DIR;
    }
    
    // Ensure the canvas directory exists
    fs.ensureDirSync(CANVAS_CACHE_DIR);

    if (ipcHandlersRegistered) {
        return;
    }

    ipcMain.handle('open-canvas-window', createCanvasWindow);
    ipcMain.handle('switch-canvas-directory', handleSwitchCanvasDirectory);
    ipcMain.handle('set-canvas-auto-fill', (event, enabled) => {
        assertCanvasSender(event);
        autoFillPlaceholder = enabled === true;
        publishCanvasAvailability();
        return autoFillPlaceholder;
    });
    ipcMain.on('canvas-ready', handleCanvasReady);
    ipcMain.on('create-new-canvas', handleCreateNewCanvas);
    ipcMain.on('load-canvas-file', handleLoadCanvasFile);
    ipcMain.handle('save-canvas-file', handleSaveCanvasFile);
    ipcMain.on('canvas-edit-decision', handleCanvasEditDecision);
    ipcMain.handle('rename-canvas-file', handleRenameCanvasFile);
    ipcMain.on('copy-canvas-file', handleCopyCanvasFile);
    ipcMain.on('delete-canvas-file', handleDeleteCanvasFile);
    ipcMain.handle('get-latest-canvas-content', handleGetLatestCanvasContent);
    // This is a new listener for direct control from the main process
    ipcMain.on('load-canvas-file-by-path', (event, filePath) => {
        if (canvasWindow && !canvasWindow.isDestroyed()) {
            handleLoadCanvasFile({ sender: canvasWindow.webContents }, filePath);
        }
    });

    ipcHandlersRegistered = true;
}

function assertCanvasSender(event) {
    if (!canvasWindow || canvasWindow.isDestroyed() || event.sender !== canvasWindow.webContents
        || (event.senderFrame && event.senderFrame !== event.sender.mainFrame)) {
        throw new Error('此操作只能在 Canvas 窗口中使用。');
    }
}

async function assertLocalCanvasFile(filePath) {
    if (activeCanvasContext !== 'local-directory') return;
    const root = activeRootDir;
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)
        || path.dirname(path.resolve(filePath)) !== root
        || !SUPPORTED_EXTENSIONS.includes(path.extname(filePath).toLowerCase())) {
        throw new Error('只能编辑所选目录中的受支持文件。');
    }
    const stats = await fs.lstat(filePath);
    if (!stats.isFile() || path.dirname(await fs.realpath(filePath)) !== root || root !== activeRootDir) {
        throw new Error('只能编辑所选目录中的普通文件。');
    }
}

function publishCanvasAvailability() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('canvas-content-update', {
        path: activeCanvasPath,
        autoFillPlaceholder: autoFillPlaceholder && Boolean(activeCanvasPath),
    });
}

async function readCanvasSession(rootDir, preferredFilePath = null) {
    const history = await getCanvasHistory(rootDir);
    const candidate = preferredFilePath && await fs.pathExists(preferredFilePath)
        ? preferredFilePath
        : (history[0]?.path || null);
    const current = candidate ? await getCanvasFileContent(candidate) : null;
    history.forEach(item => { item.isActive = item.path === candidate; });
    return { history, current };
}

function sendCanvasSession(sender, data) {
    activeCanvasPath = data.current?.path || null;
    sender.send('canvas-load-data', { ...data, session: getSessionPayload() });
    publishCanvasAvailability();
}

async function refreshCanvasSession(sender, preferredFilePath = null) {
    const version = canvasSessionVersion;
    const data = await readCanvasSession(activeRootDir, preferredFilePath);
    if (version === canvasSessionVersion) sendCanvasSession(sender, data);
}

async function handleSwitchCanvasDirectory(event, useDefault) {
    assertCanvasSender(event);
    if (pendingCanvasEditRequests.size) throw new Error('请先处理待审阅的 Canvas 编辑提案。');
    const version = canvasSessionVersion;
    let rootDir = CANVAS_CACHE_DIR;
    if (useDefault !== true) {
        const result = await dialog.showOpenDialog(canvasWindow, {
            title: '打开 Canvas 本地目录',
            defaultPath: activeRootDir,
            properties: ['openDirectory'],
        });
        if (result.canceled || !result.filePaths[0]) return false;
        rootDir = await fs.realpath(result.filePaths[0]);
    }
    const context = useDefault === true || rootDir === CANVAS_CACHE_DIR ? 'canvas' : 'local-directory';
    const data = await readCanvasSession(rootDir);
    assertCanvasSender(event);
    if (version !== canvasSessionVersion || pendingCanvasEditRequests.size) {
        throw new Error('Canvas 会话已变化，目录未切换。');
    }
    if (context === 'local-directory' && (activeCanvasContext !== context || rootDir !== activeRootDir)) {
        // Sharing source from a newly selected local directory must be opt-in.
        autoFillPlaceholder = false;
    }
    setCanvasSession({ rootDir, context });
    sendCanvasSession(event.sender, data);
    return true;
}

async function createCanvasWindow(eventOrFilePath = null, maybeFilePath = null) {
    const preserveSession = canvasWindow && !canvasWindow.isDestroyed()
        && (eventOrFilePath?.sender ? maybeFilePath : eventOrFilePath) == null;
    const request = normalizeCanvasOpenRequest(eventOrFilePath, maybeFilePath);
    const filePath = request.filePath;
    if (!preserveSession) setCanvasSession(request);
    console.log('[CanvasHandlers] Received request to open canvas window.');
    if (canvasWindow && !canvasWindow.isDestroyed()) {
        if (!canvasWindow.isVisible()) {
            canvasWindow.show();
        }
        canvasWindow.focus();
        if (!preserveSession) await refreshCanvasSession(canvasWindow.webContents, filePath);
        return;
    }

    canvasWindow = new BrowserWindow({
        width: 1000,
        height: 700,
        minWidth: 800,
        minHeight: 600,
        title: '协同 Canvas',
        frame: false,
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        webPreferences: {
            preload: resolveProjectPreload(path.join(__dirname, '..', '..'), PRELOAD_ROLES.UTILITY),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
            nodeIntegration: false,
        },
        modal: false,
        show: false,
    });

    await canvasWindow.loadFile(path.join(__dirname, '..', '..', 'Canvasmodules', 'canvas.html'));
    windowService.attachWindow(WINDOW_APP_IDS.CANVAS, canvasWindow);

    openChildWindows.push(canvasWindow);

    canvasWindow.once('ready-to-show', () => {
        canvasWindow.show();
    });

    canvasWindow.on('close', (event) => {
        if (process.platform === 'darwin' && !require('electron').app.isQuitting) {
            event.preventDefault();
            canvasWindow.hide();
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('canvas-window-closed');
        }
    });

    canvasWindow.on('closed', () => {
        openChildWindows = openChildWindows.filter(win => win !== canvasWindow);
        rejectAllPendingCanvasEdits('Canvas 窗口已关闭，编辑提案未应用。');
        canvasWindow = null;
        initialFilePath = null;
        activeCanvasPath = null;
        ++canvasSessionVersion;
        activeRootDir = CANVAS_CACHE_DIR;
        activeCanvasContext = 'canvas';
        activeCanvasMetadata = {};
        if (mainWindow && !mainWindow.isDestroyed()) {
            try {
                mainWindow.webContents.send('canvas-window-closed');
            } catch (e) {
                console.log('Could not send canvas-window-closed message, main window likely already destroyed.');
            }
        }
    });

    canvasWindow.on('focus', publishCanvasAvailability);
}

async function handleCanvasReady(event) {
    const sender = event.sender;
    try {
        assertCanvasSender(event);
        const preferredFilePath = initialFilePath;
        initialFilePath = null;
        await refreshCanvasSession(sender, preferredFilePath);
    } catch (error) {
        console.error('Failed to load canvas data:', error);
    }
}

async function handleCreateNewCanvas(event) {
    const sender = event.sender;
    try {
        assertCanvasSender(event);
        const version = canvasSessionVersion;
        const newFileName = activeCanvasContext === 'desktop-widget'
            ? `widget_${Date.now()}.js`
            : `canvas_${Date.now()}.txt`;
        const newFilePath = path.join(activeRootDir, newFileName);
        await fs.writeFile(newFilePath, activeCanvasContext === 'desktop-widget' ? '// New Widget Source File' : '// New Canvas', { flag: 'wx' });
        if (version === canvasSessionVersion) await refreshCanvasSession(sender, newFilePath);
    } catch (error) {
        console.error('Failed to create new canvas file:', error);
    }
}

async function handleLoadCanvasFile(event, filePath) {
    const sender = event.sender;
    try {
        assertCanvasSender(event);
        const version = canvasSessionVersion;
        await assertLocalCanvasFile(filePath);
        if (version === canvasSessionVersion) await refreshCanvasSession(sender, filePath);
    } catch (error) {
        console.error(`Failed to load canvas file ${filePath}:`, error);
    }
}

async function handleSaveCanvasFile(event, file) {
    assertCanvasSender(event);
    if (typeof file?.path !== 'string' || typeof file.content !== 'string') throw new TypeError('无效的 Canvas 文件。');
    await assertLocalCanvasFile(file.path);
    await fs.writeFile(file.path, file.content);
    notifyDesktopWidgetSourceSaved(file.path);
}

async function handleRenameCanvasFile(event, { oldPath, newTitle }) {
    try {
        assertCanvasSender(event);
        const version = canvasSessionVersion;
        await assertLocalCanvasFile(oldPath);
        if (typeof newTitle !== 'string' || !newTitle.trim() || /[\\/:\x00]/.test(newTitle)
            || newTitle === '.' || newTitle === '..') {
            throw new Error('请输入有效的文件名。');
        }
        if (version !== canvasSessionVersion) throw new Error('Canvas 目录已切换。');
        const dir = path.dirname(oldPath);
        // Use the new title directly as the new file name
        const newFileName = newTitle;
        const newPath = path.join(dir, newFileName);

        if (await fs.pathExists(newPath)) {
            throw new Error(`File with name ${newFileName} already exists.`);
        }

        await fs.rename(oldPath, newPath);
        
        // After renaming, we need to inform the renderer to refresh its history
        if (version === canvasSessionVersion) {
            await refreshCanvasSession(event.sender, activeCanvasPath === oldPath ? newPath : activeCanvasPath);
        }

        return newPath; // Return the new path on success
    } catch (error) {
        console.error('Failed to rename canvas file:', error);
        throw error; // Re-throw the error to be caught by the renderer
    }
}

async function handleCopyCanvasFile(event, filePath) {
   try {
       assertCanvasSender(event);
       const version = canvasSessionVersion;
       await assertLocalCanvasFile(filePath);
       if (version !== canvasSessionVersion) return;
       const dir = path.dirname(filePath);
       const ext = path.extname(filePath);
       const baseName = path.basename(filePath, ext);
       const newFileName = `${baseName}_copy_${Date.now()}${ext}`;
       const newPath = path.join(dir, newFileName);
       
       await fs.copy(filePath, newPath, { overwrite: false, errorOnExist: true });
       if (version === canvasSessionVersion) await refreshCanvasSession(event.sender, activeCanvasPath);
   } catch (error) {
       console.error('Failed to copy canvas file:', error);
   }
}

async function handleDeleteCanvasFile(event, filePath) {
   try {
       assertCanvasSender(event);
       const version = canvasSessionVersion;
       await assertLocalCanvasFile(filePath);
       if (version !== canvasSessionVersion) return;
       await fs.unlink(filePath);
       if (version === canvasSessionVersion) await refreshCanvasSession(event.sender, activeCanvasPath);
   } catch (error) {
       console.error('Failed to delete canvas file:', error);
   }
}

async function getCanvasHistory(rootDir = activeRootDir) {
    if (rootDir === CANVAS_CACHE_DIR) await fs.ensureDir(rootDir);
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    const historyPromises = entries
        .filter(entry => entry.isFile() && SUPPORTED_EXTENSIONS.includes(path.extname(entry.name).toLowerCase()))
        .map(async (entry) => {
            const filePath = path.join(rootDir, entry.name);
            const stats = await fs.lstat(filePath).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return null;
            });
            return stats?.isFile() ? {
                path: filePath,
                title: entry.name,
                isActive: false,
                mtime: stats.mtimeMs,
            } : null;
        });

    const history = (await Promise.all(historyPromises)).filter(Boolean);
    // Sort by modification time, newest first
    history.sort((a, b) => b.mtime - a.mtime);
    return history;
}

async function getCanvasFileContent(filePath) {
    const content = await fs.readFile(filePath, 'utf-8');
    return { path: filePath, content };
}

let activeCanvasPath = null; // Keep track of the currently active canvas file

async function requestCanvasEdit(payload = {}) {
    const target = payload.target;
    const replacement = payload.replace;
    const encoding = payload.encoding || 'utf8';

    if (typeof target !== 'string' || target.length === 0) {
        throw new Error('Canvas 编辑提案必须提供非空 target。');
    }
    if (typeof replacement !== 'string') {
        throw new Error('Canvas 编辑提案必须提供 replace 字符串。');
    }
    if (pendingCanvasEditRequests.size > 0) {
        const error = new Error('已有 Canvas 编辑提案正在等待用户审阅。');
        error.code = 'CANVAS_EDIT_ALREADY_PENDING';
        throw error;
    }

    await createCanvasWindow();
    if (!canvasWindow || canvasWindow.isDestroyed()) {
        throw new Error('Canvas 窗口无法打开。');
    }
    if (!activeCanvasPath) {
        const history = await getCanvasHistory();
        if (!history.length) {
            throw new Error('Canvas 中没有可编辑的活跃文档。');
        }
        activeCanvasPath = history[0].path;
        await handleLoadCanvasFile({ sender: canvasWindow.webContents }, activeCanvasPath);
    }

    const originalContent = await fs.readFile(activeCanvasPath, encoding);
    const modifiedContent = applyTargetReplacement(originalContent, target, replacement);
    const requestId = crypto.randomUUID();
    const filePath = activeCanvasPath;

    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            settleCanvasEditRequest(requestId, {
                success: false,
                approved: false,
                code: 'CANVAS_EDIT_REVIEW_TIMEOUT',
                message: '等待用户审阅 Canvas 编辑提案超时，文件未发生变化。',
                requestId,
                path: filePath,
            });
        }, CANVAS_EDIT_REVIEW_TIMEOUT_MS);

        pendingCanvasEditRequests.set(requestId, {
            resolve,
            timer,
            webContentsId: canvasWindow.webContents.id,
            filePath,
            encoding,
            originalContent,
            modifiedContent,
        });

        canvasWindow.webContents.send('canvas-edit-proposal', {
            requestId,
            path: filePath,
            originalContent,
            modifiedContent,
            target,
            replace: replacement,
        });
        if (canvasWindow.isMinimized()) canvasWindow.restore();
        if (!canvasWindow.isVisible()) canvasWindow.show();
        canvasWindow.focus();
    });
}

async function handleGetLatestCanvasContent() {
    if (!canvasWindow || canvasWindow.isDestroyed()) {
        return { error: 'Canvas window is not open.' };
    }
    if (!activeCanvasPath) {
        // If no path is active, try to get the first one from history
        const history = await getCanvasHistory();
        if (history.length > 0) {
            activeCanvasPath = history[0].path;
        } else {
            return { error: 'No active canvas or history available.' };
        }
    }
    try {
        const content = await getCanvasFileContent(activeCanvasPath);
        return { ...content, errors: '' }; // Added errors placeholder
    } catch (error) {
        console.error('Failed to get latest canvas content:', error);
        return { error: error.message };
    }
}

function getCanvasWindow() {
    return canvasWindow;
}

module.exports = {
    initialize,
    createCanvasWindow, // Export for direct calling
    getCanvasWindow,    // Export for direct access
    requestCanvasEdit,
    handleGetLatestCanvasContent,
    _test: {
        normalizeCanvasOpenRequest,
        setCanvasSession,
        getSessionPayload,
    },
};
