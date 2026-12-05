// modules/ipc/notesHandlers.js

const electron = require('electron');
const { ipcMain, BrowserWindow, shell, dialog, clipboard } = electron;
const path = require('path');
const { createHash } = require('node:crypto');
const fs = require('fs-extra');
const windowService = require('../services/windowService');
const WINDOW_APP_IDS = require('../services/windowAppIds');
const { PRELOAD_ROLES, resolveProjectPreload } = require('../services/preloadPaths');
const NetworkNotesCacheStore = require('../services/networkNotesCacheStore');
const windowBounds = require('../musicWindowBounds');

let notesWindow = null;
let noteMiniWindow = null;
let openChildWindows = []; // To keep track of open windows for broadcasting
let APP_DATA_ROOT_IN_PROJECT;
let NOTES_DIR;
let SETTINGS_FILE;
let NOTES_WINDOW_BOUNDS_FILE;
let notesBoundsSaveTimer = null;
let NETWORK_NOTES_CACHE_FILE;
let NETWORK_NOTES_CACHE_DB_FILE;
let networkNotesCacheStore = null;
let networkNotesTreeCache = null; // In-memory cache
const localNotesReaders = new Set();
let localNotesWatcher = null;
let localNotesWatchRefreshTimer = null;
const LOCAL_NOTES_WATCH_DEBOUNCE_MS = 250;
const noteRevision = bytes => createHash('sha256').update(bytes).digest('hex');
const noteConflict = () => ({ success: false, code: 'NOTE_CONFLICT', error: '笔记的磁盘版本已变化' });

async function readNoteForUpdate(filePath) {
    try {
        return await fs.readFile(filePath);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function getConfiguredNetworkPaths(settings = {}) {
    const rawPaths = Array.isArray(settings.networkNotesPaths)
        ? settings.networkNotesPaths
        : (settings.networkNotesPath ? [settings.networkNotesPath] : []);

    return rawPaths.filter(networkPath => (
        typeof networkPath === 'string' && networkPath.trim().length > 0
    ));
}

function ensureNetworkNotesCacheStore() {
    if (!networkNotesCacheStore) {
        networkNotesCacheStore = new NetworkNotesCacheStore({
            dbPath: NETWORK_NOTES_CACHE_DB_FILE,
            legacyJsonPath: NETWORK_NOTES_CACHE_FILE
        });
    }

    networkNotesCacheStore.initialize();
    return networkNotesCacheStore;
}

// Helper to check if a file path is on the network notes drive
async function isNetworkNote(filePath) {
    try {
        if (await fs.pathExists(SETTINGS_FILE)) {
            const settings = await fs.readJson(SETTINGS_FILE);
            // Support both new array and legacy string format
            const networkPaths = getConfiguredNetworkPaths(settings);

            if (networkPaths.length > 0) {
                for (const p of networkPaths) {
                    if (p && filePath.startsWith(p)) {
                        return true;
                    }
                }
            }
        }
    } catch (e) { console.error("Error checking for network note:", e); }
    return false;
}

function sanitizeNoteFileName(name) {
    const sanitized = String(name || '')
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return sanitized || '便签';
}

// 辅助函数：生成唯一路径，避免文件覆盖
async function generateUniquePath(basePath) {
    const dir = path.dirname(basePath);
    const ext = path.extname(basePath);
    const nameWithoutExt = path.basename(basePath, ext);
    
    let counter = 1;
    let newPath = basePath;
    
    while (await fs.pathExists(newPath)) {
        newPath = path.join(dir, `${nameWithoutExt} (${counter})${ext}`);
        counter++;
    }
    
    return newPath;
}

function itemIdFromPath(itemPath, isDirectory) {
    return `${isDirectory ? 'folder' : 'note'}-${Buffer.from(itemPath).toString('hex')}`;
}

function isMusicDiaryDirectoryName(name) {
    return typeof name === 'string' && name.trim().toLowerCase() === 'musicdiary';
}

function filterMusicDiaryNodes(tree) {
    if (!Array.isArray(tree)) return [];
    return tree.reduce((acc, item) => {
        if (item && item.type === 'folder' && isMusicDiaryDirectoryName(item.name)) {
            return acc;
        }

        const nextItem = item && item.type === 'folder' && Array.isArray(item.children)
            ? { ...item, children: filterMusicDiaryNodes(item.children) }
            : item;

        acc.push(nextItem);
        return acc;
    }, []);
}

async function readOrderIds(orderFilePath) {
    try {
        if (await fs.pathExists(orderFilePath)) {
            const orderData = await fs.readJson(orderFilePath);
            return Array.isArray(orderData.order) ? orderData.order : [];
        }
    } catch (e) {
        console.error(`Error reading order file ${orderFilePath}:`, e);
    }
    return [];
}

async function writeOrRemoveOrderFile(orderFilePath, order) {
    if (order.length > 0) {
        await fs.writeJson(orderFilePath, { order }, { spaces: 2 });
    } else {
        await fs.remove(orderFilePath);
    }
}

async function ensureNewItemNearTop(itemPath) {
    try {
        if (!itemPath || !(itemPath.endsWith('.txt') || itemPath.endsWith('.md'))) return;
        if (!await fs.pathExists(itemPath)) return;

        const stat = await fs.stat(itemPath);
        if (!stat.isFile()) return;

        const dirPath = path.dirname(itemPath);
        const itemId = itemIdFromPath(itemPath, false);
        const orderFilePath = path.join(dirPath, '.folder-order.json');
        const currentOrder = (await getCompleteDisplayOrderIds(dirPath)).filter(id => id !== itemId);

        // Keep user habit: folders stay at the top. Insert the newly discovered note
        // right after the last top-level folder in this directory.
        let insertIndex = 0;
        for (let i = 0; i < currentOrder.length; i++) {
            const id = currentOrder[i];
            const isFolderId = id.startsWith('folder-');
            if (!isFolderId) break;
            insertIndex = i + 1;
        }

        const finalOrder = [
            ...currentOrder.slice(0, insertIndex),
            itemId,
            ...currentOrder.slice(insertIndex)
        ];
        await writeOrRemoveOrderFile(orderFilePath, finalOrder);
    } catch (error) {
        console.error(`[NotesWatcher] Failed to place new note near top: ${itemPath}`, error);
    }
}

function notifyLocalNotesChanged() {
    if (localNotesWatchRefreshTimer) {
        clearTimeout(localNotesWatchRefreshTimer);
    }

    localNotesWatchRefreshTimer = setTimeout(() => {
        localNotesWatchRefreshTimer = null;
        const windowContents = notesWindow && !notesWindow.isDestroyed() ? notesWindow.webContents : null;
        windowContents?.send('local-notes-changed');
        for (const contents of localNotesReaders) {
            if (contents !== windowContents && !contents.isDestroyed()) contents.send('local-notes-changed');
        }
    }, LOCAL_NOTES_WATCH_DEBOUNCE_MS);
}

function startLocalNotesWatcher() {
    if (localNotesWatcher || !NOTES_DIR) return;

    try {
        const chokidar = require('chokidar');
        localNotesWatcher = chokidar.watch(NOTES_DIR, {
            persistent: true,
            ignoreInitial: true,
            depth: 99,
            ignored: /(^|[\\/])\./,
            awaitWriteFinish: {
                stabilityThreshold: 300,
                pollInterval: 100
            }
        });

        localNotesWatcher
            .on('add', async (changedPath) => {
                await ensureNewItemNearTop(changedPath);
                notifyLocalNotesChanged();
            })
            .on('change', changedPath => {
                if (/\.(md|txt)$/i.test(changedPath)) notifyLocalNotesChanged();
            })
            .on('unlink', notifyLocalNotesChanged)
            .on('addDir', notifyLocalNotesChanged)
            .on('unlinkDir', notifyLocalNotesChanged)
            .on('error', error => console.error('[NotesWatcher] Error:', error));

        console.log(`[NotesWatcher] Watching local notes directory: ${NOTES_DIR}`);
    } catch (error) {
        console.error('[NotesWatcher] Failed to start local notes watcher:', error);
    }
}

function stopLocalNotesWatcher() {
    if (localNotesWatchRefreshTimer) {
        clearTimeout(localNotesWatchRefreshTimer);
        localNotesWatchRefreshTimer = null;
    }

    if (localNotesWatcher) {
        console.log('[NotesWatcher] Stopping local notes watcher.');
        localNotesWatcher.close();
        localNotesWatcher = null;
    }
}

async function getCompleteDisplayOrderIds(dirPath) {
    const orderFilePath = path.join(dirPath, '.folder-order.json');
    const orderedIds = await readOrderIds(orderFilePath);
    const items = [];

    const files = await fs.readdir(dirPath, { withFileTypes: true });
    for (const file of files) {
        if (file.name.startsWith('.') || file.name.endsWith('.json')) continue;

        const fullPath = path.join(dirPath, file.name);
        if (file.isDirectory()) {
            items.push({
                id: itemIdFromPath(fullPath, true),
                type: 'folder',
                name: file.name
            });
        } else if (file.isFile() && (file.name.endsWith('.txt') || file.name.endsWith('.md'))) {
            items.push({
                id: itemIdFromPath(fullPath, false),
                type: 'note',
                name: path.basename(file.name, path.extname(file.name))
            });
        }
    }

    items.sort((a, b) => {
        const indexA = orderedIds.indexOf(a.id);
        const indexB = orderedIds.indexOf(b.id);

        if (indexA !== -1 && indexB !== -1) return indexA - indexB;
        if (indexA !== -1) return -1;
        if (indexB !== -1) return 1;

        if (a.type === 'folder' && b.type !== 'folder') return -1;
        if (a.type !== 'folder' && b.type === 'folder') return 1;
        return a.name.localeCompare(b.name);
    });

    const allIds = items.map(item => item.id);
    const orderedExistingIds = orderedIds.filter(id => allIds.includes(id));
    const unorderedIds = allIds.filter(id => !orderedIds.includes(id));

    return [...orderedExistingIds, ...unorderedIds];
}

/**
 * Helper function to recursively read the directory structure.
 * MusicDiary directories are skipped when scanning network trees.
 * @param {string} dirPath
 * @param {object} [options]
 * @param {boolean} [options.skipMusicDiaryDirs=false]
 */
async function readDirectoryStructure(dirPath, options = {}) {
    const { skipMusicDiaryDirs = false, cachedSnapshot = null } = options;
    const items = [];
    const files = await fs.readdir(dirPath, { withFileTypes: true });
    const orderFilePath = path.join(dirPath, '.folder-order.json');
    const orderedIds = await readOrderIds(orderFilePath);

    for (const file of files) {
        const fullPath = path.join(dirPath, file.name);
        if (file.name.startsWith('.') || file.name.endsWith('.json')) continue; // Skip order and hidden files

        if (skipMusicDiaryDirs && file.isDirectory() && isMusicDiaryDirectoryName(file.name)) {
            continue;
        }

        if (file.isDirectory()) {
            items.push({
                id: itemIdFromPath(fullPath, true),
                type: 'folder',
                name: file.name,
                path: fullPath,
                children: await readDirectoryStructure(fullPath, options)
            });
        } else if (file.isFile() && (file.name.endsWith('.txt') || file.name.endsWith('.md'))) {
            try {
                const stat = await fs.stat(fullPath);
                const mtimeMs = stat.mtime.getTime();
                const cachedNote = cachedSnapshot?.get(fullPath);
                if (cachedNote
                    && cachedNote.type === 'note'
                    && cachedNote.mtimeMs === mtimeMs
                    && cachedNote.size === stat.size) {
                    items.push({ ...cachedNote });
                    continue;
                }

                const bytes = await fs.readFile(fullPath);
                const content = bytes.toString('utf8');
                const lines = content.split('\n');
                const id = itemIdFromPath(fullPath, false);

                let title, username, timestamp, noteContent;

                // Always use the filename (without extension) as the default title.
                title = path.basename(file.name, path.extname(file.name));

                // Check if the first line is a valid header that should be stripped.
                const header = lines[0];
                const parts = header ? header.split('-') : [];
                const potentialTimestamp = parts.length > 0 ? parseInt(parts[parts.length - 1], 10) : NaN;

                // A header is valid if it has >= 3 parts & the last part is a number (our timestamp).
                if (parts.length >= 3 && !isNaN(potentialTimestamp) && potentialTimestamp > 0) {
                    // It's a valid header. Use its metadata and strip it from the content.
                    username = parts[parts.length - 2]; // Second to last part is username
                    timestamp = potentialTimestamp;
                    noteContent = lines.slice(1).join('\n');
                    
                    // Use the title from the header, but fall back to filename if header title is empty.
                    const headerTitle = parts.slice(0, -2).join('-');
                    title = headerTitle || path.basename(file.name, path.extname(file.name));
                } else {
                    // It's not a valid header. Use the full content and file mtime.
                    noteContent = content;
                    username = 'unknown';
                    timestamp = mtimeMs;
                }

                items.push({
                    id,
                    type: 'note',
                    title,
                    username,
                    timestamp,
                    content: noteContent,
                    ...(!skipMusicDiaryDirs && { revision: noteRevision(bytes) }),
                    fileName: file.name,
                    path: fullPath,
                    mtimeMs,
                    size: stat.size
                });
            } catch (readError) {
                console.error(`Error reading note file ${file.name}:`, readError);
            }
        }
    }

    // Sort items based on the .folder-order.json file, with fallbacks
    items.sort((a, b) => {
        const indexA = orderedIds.indexOf(a.id);
        const indexB = orderedIds.indexOf(b.id);

        if (indexA !== -1 && indexB !== -1) {
            return indexA - indexB; // Both are in the order file
        }
        if (indexA !== -1) return -1; // Only A is in the order file, so it comes first
        if (indexB !== -1) return 1;  // Only B is in the order file, so it comes first

        // Fallback for items not in the order file: folders first, then by name
        if (a.type === 'folder' && b.type !== 'folder') return -1;
        if (a.type !== 'folder' && b.type === 'folder') return 1;
        const nameA = a.name || a.title;
        const nameB = b.name || b.title;
        return nameA.localeCompare(nameB);
    });

    return items;
}

/**
 * Centralized function to scan network notes, update cache, and notify renderer.
 * MusicDiary directories are excluded from network indexing on all platforms.
 */
async function scanAndCacheNetworkNotes() {
    return new Promise(async (resolve, reject) => {
        try {
            if (await fs.pathExists(SETTINGS_FILE)) {
                const settings = await fs.readJson(SETTINGS_FILE);
                const networkPaths = getConfiguredNetworkPaths(settings);

                if (networkPaths.length === 0) {
                    networkNotesTreeCache = [];
                    if (notesWindow && !notesWindow.isDestroyed()) {
                        notesWindow.webContents.send('network-notes-scanned', []);
                    }
                    resolve([]);
                    return;
                }

                const cacheStore = ensureNetworkNotesCacheStore();
                const allNetworkTrees = [];
                for (const networkPath of networkPaths) {
                    if (networkPath && (await fs.pathExists(networkPath))) {
                        console.log(`[scanAndCacheNetworkNotes] Starting async scan of: ${networkPath}`);
                        const cachedSnapshot = cacheStore.getNodeSnapshotByPath(networkPath);
                        const networkNotes = await readDirectoryStructure(networkPath, { skipMusicDiaryDirs: true, cachedSnapshot });
                        const rootName = path.basename(networkPath) || networkPath;
                        const networkTree = {
                            id: `folder-network-root-${Buffer.from(networkPath).toString('hex')}`,
                            type: 'folder',
                            name: `☁️ ${rootName}`,
                            path: networkPath,
                            children: networkNotes,
                            isNetwork: true,
                            isRoot: true
                        };
                        allNetworkTrees.push(networkTree);
                    } else {
                        console.warn(`[scanAndCacheNetworkNotes] Network path not found or is invalid: ${networkPath}`);
                    }
                }

                const sanitizedNetworkTrees = filterMusicDiaryNodes(allNetworkTrees);
                networkNotesTreeCache = sanitizedNetworkTrees;
                await cacheStore.writeAllTrees(sanitizedNetworkTrees);

                if (notesWindow && !notesWindow.isDestroyed()) {
                    notesWindow.webContents.send('network-notes-scanned', sanitizedNetworkTrees);
                }
                resolve(sanitizedNetworkTrees);
            } else {
                resolve([]);
            }
        } catch (e) {
            console.error('Error during async network notes scan:', e);
            if (notesWindow && !notesWindow.isDestroyed()) {
                notesWindow.webContents.send('network-notes-scan-error', { error: e.message });
            }
            reject(e);
        }
    });
}

function createOrFocusNoteMiniWindow() {
    if (noteMiniWindow && !noteMiniWindow.isDestroyed()) {
        if (!noteMiniWindow.isVisible()) {
            noteMiniWindow.show();
        }
        if (noteMiniWindow.isMinimized()) {
            noteMiniWindow.restore();
        }
        noteMiniWindow.focus();
        return noteMiniWindow;
    }

    noteMiniWindow = new BrowserWindow({
        width: 420,
        height: 360,
        minWidth: 320,
        minHeight: 260,
        title: '迷你便签',
        frame: false,
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        modal: false,
        resizable: true,
        alwaysOnTop: false,
        webPreferences: {
            preload: resolveProjectPreload(path.join(__dirname, '..', '..'), PRELOAD_ROLES.UTILITY),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
            nodeIntegration: false,
            devTools: true
        },
        icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
        show: false
    });

    const noteMiniUrl = `file://${path.join(__dirname, '..', '..', 'Notemodules', 'notemini.html')}`;
    noteMiniWindow.loadURL(noteMiniUrl);
    openChildWindows.push(noteMiniWindow);
    noteMiniWindow.setMenu(null);

    noteMiniWindow.once('ready-to-show', () => {
        noteMiniWindow.show();
        noteMiniWindow.focus();
    });

    noteMiniWindow.on('closed', () => {
        openChildWindows = openChildWindows.filter(win => win !== noteMiniWindow);
        noteMiniWindow = null;
    });

    return noteMiniWindow;
}

function restoreNotesWindowBounds(limits) {
    if (!NOTES_WINDOW_BOUNDS_FILE) return null;
    const saved = windowBounds.readSavedBounds(NOTES_WINDOW_BOUNDS_FILE);
    if (!saved) return null;
    let workAreas = [];
    try {
        workAreas = (electron.screen?.getAllDisplays?.() || []).map((d) => d.workArea);
    } catch (_) { /* 屏幕信息获取失败时回退默认位置与尺寸 */ }
    return windowBounds.restoreBounds(saved, workAreas, limits);
}

// --- Singleton Notes Window Creation Function ---
function createOrFocusNotesWindow() {
    if (notesWindow && !notesWindow.isDestroyed()) {
        console.log('[Main Process] Notes window already exists. Focusing it.');
        startLocalNotesWatcher();
        if (!notesWindow.isVisible()) {
            notesWindow.show();
        }
        notesWindow.focus();
        return notesWindow;
    }

    console.log('[Main Process] Creating new notes window instance.');
    startLocalNotesWatcher();
    const restored = restoreNotesWindowBounds({ minWidth: 800, minHeight: 600 });
    notesWindow = new BrowserWindow({
        width: restored?.width || 1120,
        height: restored?.height || 760,
        ...(restored ? { x: restored.x, y: restored.y } : {}),
        minWidth: 800,
        minHeight: 600,
        title: '我的笔记',
        frame: false, // 移除原生窗口框架
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        modal: false,
        webPreferences: {
            preload: resolveProjectPreload(path.join(__dirname, '..', '..'), PRELOAD_ROLES.UTILITY),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
            nodeIntegration: false,
            devTools: true
        },
        icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'), // Corrected path
        show: false
    });

    const notesUrl = `file://${path.join(__dirname, '..', '..', 'Notemodules', 'notes.html')}`; // Corrected path
    notesWindow.loadURL(notesUrl);
    windowService.attachWindow(WINDOW_APP_IDS.NOTES, notesWindow);
    
    openChildWindows.push(notesWindow); // Add to the broadcast list
    notesWindow.setMenu(null);

    const schedulePersistNotesBounds = () => {
        if (!NOTES_WINDOW_BOUNDS_FILE || !notesWindow || notesWindow.isDestroyed()) return;
        if (notesBoundsSaveTimer) clearTimeout(notesBoundsSaveTimer);
        notesBoundsSaveTimer = setTimeout(() => {
            notesBoundsSaveTimer = null;
            if (NOTES_WINDOW_BOUNDS_FILE && notesWindow && !notesWindow.isDestroyed()) {
                windowBounds.writeSavedBounds(NOTES_WINDOW_BOUNDS_FILE, notesWindow, 'Notes');
            }
        }, 300);
    };

    notesWindow.on('resize', schedulePersistNotesBounds);
    notesWindow.on('move', schedulePersistNotesBounds);

    notesWindow.once('ready-to-show', () => {
        if (restored?.maximized) notesWindow.maximize();
        notesWindow.show();
    });

    notesWindow.on('close', (event) => {
        if (notesBoundsSaveTimer) {
            clearTimeout(notesBoundsSaveTimer);
            notesBoundsSaveTimer = null;
        }
        if (NOTES_WINDOW_BOUNDS_FILE) {
            windowBounds.writeSavedBounds(NOTES_WINDOW_BOUNDS_FILE, notesWindow, 'Notes');
        }
        if (process.platform === 'darwin' && !require('electron').app.isQuitting) {
            event.preventDefault();
            notesWindow.hide();
        }
    });

    notesWindow.on('closed', () => {
        console.log('[Main Process] Notes window has been closed.');
        if (notesBoundsSaveTimer) {
            clearTimeout(notesBoundsSaveTimer);
            notesBoundsSaveTimer = null;
        }
        if (localNotesReaders.size === 0) stopLocalNotesWatcher();
        openChildWindows = openChildWindows.filter(win => win !== notesWindow); // Remove from broadcast list
        notesWindow = null; // Clear the reference
    });
    
    return notesWindow;
}

function initialize(options) {
    openChildWindows = options.openChildWindows;
    APP_DATA_ROOT_IN_PROJECT = options.APP_DATA_ROOT_IN_PROJECT;
    NOTES_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'Notemodules');
    SETTINGS_FILE = options.SETTINGS_FILE;
    NOTES_WINDOW_BOUNDS_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'notes-window-bounds.json');
    NETWORK_NOTES_CACHE_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'network-notes-cache.json');
    NETWORK_NOTES_CACHE_DB_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'network-notes-cache.sqlite');
    // SQLite cache is initialized lazily only after a non-empty network notes path is configured.
    networkNotesCacheStore = null;

    fs.ensureDirSync(NOTES_DIR); // Ensure the Notes directory exists

    // --- Start of New/Updated Notes IPC Handlers ---

    // IPC handler to read only the LOCAL note tree structure for fast initial load
    ipcMain.handle('read-notes-tree', async (event) => {
        const sender = event?.sender;
        if (sender && sender !== notesWindow?.webContents && !localNotesReaders.has(sender)) {
            localNotesReaders.add(sender);
            sender.once('destroyed', () => {
                localNotesReaders.delete(sender);
                if (localNotesReaders.size === 0 && (!notesWindow || notesWindow.isDestroyed())) stopLocalNotesWatcher();
            });
        }
        if (sender) startLocalNotesWatcher();
        try {
            return await readDirectoryStructure(NOTES_DIR);
        } catch (error) {
            console.error('读取本地笔记结构失败:', error);
            return { error: error.message };
        }
    });

    // IPC handler to trigger the ASYNCHRONOUS scanning of network notes
    ipcMain.on('scan-network-notes', () => {
        scanAndCacheNetworkNotes();
    });

    // IPC handler to get the cached network notes tree for faster startup
    ipcMain.handle('get-cached-network-notes', async () => {
        try {
            if (!await fs.pathExists(SETTINGS_FILE)) {
                networkNotesTreeCache = [];
                return [];
            }

            const settings = await fs.readJson(SETTINGS_FILE);
            if (getConfiguredNetworkPaths(settings).length === 0) {
                networkNotesTreeCache = [];
                return [];
            }

            const cached = ensureNetworkNotesCacheStore().readAllTrees();
            const sanitized = filterMusicDiaryNodes(cached);
            networkNotesTreeCache = sanitized;
            return sanitized;
        } catch (error) {
            console.error('Failed to read cached network notes:', error);
            return [];
        }
    });

    // IPC handler to write a note file
    ipcMain.handle('write-txt-note', async (event, noteData) => {
        try {
            const { title, username, timestamp, content, oldFilePath, directoryPath, ext, expectedRevision } = noteData;
            
            let filePath;
            let isNewNote = false;

            if (oldFilePath && (expectedRevision != null || await fs.pathExists(oldFilePath))) {
                // This is an existing note. Use its path. DO NOT RENAME.
                filePath = oldFilePath;
            } else {
                // This is a new note. Create a new path.
                isNewNote = true;
                const targetDir = directoryPath || NOTES_DIR;
                await fs.ensureDir(targetDir);
                const extension = ext || '.md'; // Use provided ext, or default to .md
                const newFileName = `${title}${extension}`;
                filePath = path.join(targetDir, newFileName);

                if (await fs.pathExists(filePath)) {
                    throw new Error(`A note named '${title}' already exists.`);
                }
            }

            const fileContent = `${title}-${username}-${timestamp}\n${content}`;
            if (expectedRevision != null && oldFilePath) {
                const current = await readNoteForUpdate(oldFilePath);
                if (!current || noteRevision(current) !== expectedRevision) return noteConflict();
            }
            await fs.writeFile(filePath, fileContent, { encoding: 'utf8', flag: isNewNote ? 'wx' : 'w' });
            console.log(`Note content saved to: ${filePath}`);

            // If it's a network note, trigger a background rescan
            if (await isNetworkNote(filePath)) {
                console.log(`Network note saved: ${filePath}. Triggering background rescan.`);
                setImmediate(scanAndCacheNetworkNotes);
            }
            
            const newId = `note-${Buffer.from(filePath).toString('hex')}`;
            return {
                success: true,
                filePath: filePath,
                fileName: path.basename(filePath),
                id: newId,
                isNewNote,
                revision: noteRevision(fileContent)
            };
        } catch (error) {
            console.error('[Main Process - write-txt-note] Failed to save note:', error);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to delete a file or a folder
    ipcMain.handle('delete-item', async (event, itemPath) => {
        try {
            if (await fs.pathExists(itemPath)) {
                const isNetwork = await isNetworkNote(itemPath);

                if (isNetwork) {
                    // For network paths, use direct deletion as trashItem can be unreliable.
                    await fs.remove(itemPath);
                    console.log(`Item permanently deleted (network): ${itemPath}`);
                } else {
                    // For local paths, move to trash.
                    await shell.trashItem(itemPath);
                    console.log(`Item moved to trash (local): ${itemPath}`);
                }

                if (isNetwork) {
                    console.log(`Network item deleted: ${itemPath}. Triggering background rescan.`);
                    setImmediate(scanAndCacheNetworkNotes);
                }
                
                // Let the renderer know if it should wait for a network scan or reload local immediately.
                return { success: true, networkRescanTriggered: isNetwork };
            }
            return { success: false, error: 'Item not found.' };
        } catch (error) {
            console.error('Failed to delete item:', error);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to create a new folder
    ipcMain.handle('create-note-folder', async (event, { parentPath, folderName }) => {
        try {
            const newFolderPath = path.join(parentPath, folderName);
            if (await fs.pathExists(newFolderPath)) {
                return { success: false, error: 'A folder with the same name already exists.' };
            }
            await fs.ensureDir(newFolderPath);
            console.log(`Folder created: ${newFolderPath}`);

            // If it's a network folder, trigger a background rescan
            if (await isNetworkNote(newFolderPath)) {
                console.log(`Network folder created: ${newFolderPath}. Triggering background rescan.`);
                setImmediate(scanAndCacheNetworkNotes);
            }

            const newId = `folder-${Buffer.from(newFolderPath).toString('hex')}`;
            return { success: true, path: newFolderPath, id: newId };
        } catch (error) {
            console.error('Failed to create folder:', error);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to rename a file or folder
    ipcMain.handle('rename-item', async (event, { oldPath, newName, newContentBody, ext, expectedRevision }) => {
        try {
            const parentDir = path.dirname(oldPath);
            const stat = await fs.stat(oldPath);
            const isDirectory = stat.isDirectory();
            if (isDirectory && expectedRevision != null) return noteConflict();
            let revision;
            
            const sanitizedNewName = newName.replace(/[\\/:*?"<>|]/g, '');
            if (!sanitizedNewName) {
                return { success: false, error: 'Invalid name provided.' };
            }

            const newPath = isDirectory
                ? path.join(parentDir, sanitizedNewName)
                : path.join(parentDir, sanitizedNewName + (ext || path.extname(oldPath)));

            if (oldPath === newPath) {
                // If only content is changing, not the name, we should still proceed.
                if (newContentBody === undefined) {
                    return { success: true, newPath, id: `${isDirectory ? 'folder' : 'note'}-${Buffer.from(oldPath).toString('hex')}` };
                }
            }

            if (oldPath !== newPath && await fs.pathExists(newPath)) {
                return { success: false, error: 'A file or folder with the same name already exists.' };
            }

            if (isDirectory) {
                // For directories, rename the folder AND update the parent's order file.
                await fs.rename(oldPath, newPath);
                
                const orderFilePath = path.join(parentDir, '.folder-order.json');
                if (await fs.pathExists(orderFilePath)) {
                    try {
                        const orderData = await fs.readJson(orderFilePath);
                        const oldId = `folder-${Buffer.from(oldPath).toString('hex')}`;
                        const newId = `folder-${Buffer.from(newPath).toString('hex')}`;
                        const itemIndex = orderData.order.indexOf(oldId);
                        if (itemIndex !== -1) {
                            orderData.order[itemIndex] = newId;
                            await fs.writeJson(orderFilePath, orderData, { spaces: 2 });
                        }
                    } catch (e) {
                        console.error(`Failed to update order file during folder rename: ${orderFilePath}`, e);
                        // Don't block the rename operation if order update fails
                    }
                }
            } else {
                // For notes, we need to update the content AND potentially the filename.
                const bytes = await readNoteForUpdate(oldPath);
                if (!bytes || (expectedRevision != null && noteRevision(bytes) !== expectedRevision)) {
                    return noteConflict();
                }
                const content = bytes.toString('utf8');
                const lines = content.split('\n');
                let newFileContent = newContentBody ?? content;

                if (lines.length > 0) {
                    const header = lines[0];
                    const oldContentBody = lines.slice(1).join('\n');
                    const contentBody = newContentBody !== undefined ? newContentBody : oldContentBody;
                    
                    const parts = header.split('-');
                    if (parts.length >= 3 && parseInt(parts.at(-1), 10) > 0) {
                        const timestampStr = parts.pop();
                        const username = parts.pop();
                        // The original title is parts.join('-'), but we don't need it.
                        
                        const newHeader = `${sanitizedNewName}-${username}-${timestampStr}`;
                        newFileContent = `${newHeader}\n${contentBody}`;
                    }
                }
                
                // If the path is the same, just overwrite. If different, write new and remove old.
                await fs.writeFile(newPath, newFileContent, { encoding: 'utf8', flag: oldPath === newPath ? 'w' : 'wx' });
                revision = noteRevision(newFileContent);
                if (oldPath !== newPath) {
                    await fs.remove(oldPath);
                }

                // Update order file for notes as well
                const orderFilePath = path.join(parentDir, '.folder-order.json');
                if (await fs.pathExists(orderFilePath)) {
                    try {
                        const orderData = await fs.readJson(orderFilePath);
                        const oldId = `note-${Buffer.from(oldPath).toString('hex')}`;
                        const newId = `note-${Buffer.from(newPath).toString('hex')}`;
                        const itemIndex = orderData.order.indexOf(oldId);
                        if (itemIndex !== -1) {
                            orderData.order[itemIndex] = newId;
                            await fs.writeJson(orderFilePath, orderData, { spaces: 2 });
                        }
                    } catch (e) {
                        console.error(`Failed to update order file during note rename: ${orderFilePath}`, e);
                    }
                }
            }

            console.log(`Renamed/Updated successfully: from ${oldPath} to ${newPath}`);

            // If it's a network item, trigger a background rescan
            if (await isNetworkNote(newPath)) {
                console.log(`Network item renamed/moved: ${newPath}. Triggering background rescan.`);
                setImmediate(scanAndCacheNetworkNotes);
            }
            
            const type = isDirectory ? 'folder' : 'note';
            const newId = `${type}-${Buffer.from(newPath).toString('hex')}`;
            return { success: true, newPath, newId, revision, title: sanitizedNewName };
        } catch (error) {
            if (error.code === 'ENOENT' && expectedRevision != null) return noteConflict();
            console.error('Rename failed:', error);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to move files/folders (Refactored for clarity and single source of truth)
    ipcMain.handle('notes:move-items', async (event, { sourcePaths, target }) => {
        const { destPath, targetId, position } = target;

        const moveTransaction = {
            items: [],
            renamedItems: [],
            rollback: async () => {
                console.log('Rolling back move transaction...');
                for (const item of moveTransaction.items.reverse()) {
                    if (item.moved && await fs.pathExists(item.newPath)) {
                        try {
                            await fs.move(item.newPath, item.oldPath, { overwrite: false }); // Rollback without overwriting
                            console.log(`Rolled back: ${item.newPath} -> ${item.oldPath}`);
                        } catch (rollbackError) {
                            console.error(`Failed to rollback ${item.newPath} to ${item.oldPath}:`, rollbackError);
                        }
                    }
                }
            }
        };

        try {
            // --- Step 1: Validate and prepare all move operations ---
            for (const oldPath of sourcePaths) {
                const itemName = path.basename(oldPath);
                let newPath = path.join(destPath, itemName);

                if (newPath.startsWith(oldPath + path.sep)) {
                    throw new Error('Invalid move: Cannot move a folder into itself.');
                }
                
                let wasRenamed = false;
                if (oldPath.toLowerCase() !== newPath.toLowerCase() && await fs.pathExists(newPath)) {
                    const uniquePath = await generateUniquePath(newPath);
                    moveTransaction.renamedItems.push({ oldPath: oldPath, newPath: uniquePath });
                    newPath = uniquePath;
                    wasRenamed = true;
                }
                
                moveTransaction.items.push({ oldPath, newPath, moved: false, wasRenamed });
            }

            // --- Step 2: Execute all move operations ---
            for (const item of moveTransaction.items) {
                if (item.oldPath.toLowerCase() !== item.newPath.toLowerCase()) {
                    try {
                        await fs.move(item.oldPath, item.newPath, { overwrite: false }); // Use overwrite: false
                        item.moved = true;
                    } catch (error) {
                        await moveTransaction.rollback(); // Rollback on failure
                        throw new Error(`Failed to move ${item.oldPath} to ${item.newPath}: ${error.message}`);
                    }
                }
            }

            // --- Step 3: Update order files ---
            const sourceDir = path.dirname(sourcePaths[0]);
            const itemStats = await Promise.all(moveTransaction.items.map(item => fs.stat(item.newPath)));
            
            const movedItems = moveTransaction.items.map((item, index) => {
                const type = itemStats[index].isDirectory() ? 'folder' : 'note';
                return {
                    oldId: `${type}-${Buffer.from(item.oldPath).toString('hex')}`,
                    newId: `${type}-${Buffer.from(item.newPath).toString('hex')}`,
                    id: `${type}-${Buffer.from(item.newPath).toString('hex')}`
                };
            });

            const movedIdsSet = new Set(movedItems.map(i => i.id));
            const movedOldIdsSet = new Set(movedItems.map(i => i.oldId));
            const newIdsArray = movedItems.map(i => i.id);

            if (sourceDir !== destPath) {
                const sourceOrderPath = path.join(sourceDir, '.folder-order.json');
                try {
                    const sourceOrder = (await getCompleteDisplayOrderIds(sourceDir)).filter(id => !movedOldIdsSet.has(id));
                    await writeOrRemoveOrderFile(sourceOrderPath, sourceOrder);
                } catch(e) { console.error(`Could not process source order file ${sourceOrderPath}:`, e); }
            }
            
            const destOrderPath = path.join(destPath, '.folder-order.json');
            let finalOrder = (await getCompleteDisplayOrderIds(destPath))
                .filter(id => !movedIdsSet.has(id) && !movedOldIdsSet.has(id));

            if (targetId && position !== 'inside') {
                const targetIndex = finalOrder.indexOf(targetId);
                if (targetIndex !== -1) {
                    finalOrder.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, ...newIdsArray);
                } else {
                    finalOrder.push(...newIdsArray);
                }
            } else {
                finalOrder.unshift(...newIdsArray);
            }
            await writeOrRemoveOrderFile(destOrderPath, finalOrder);


            // --- Step 4: Sync network notes if necessary ---
            const isMovingToNetwork = await isNetworkNote(destPath);
            const isMovingFromNetwork = await isNetworkNote(sourcePaths[0]);
            if (isMovingToNetwork || isMovingFromNetwork) {
                console.log(`Network items moved. Waiting for synchronous rescan.`);
                await scanAndCacheNetworkNotes(); // Synchronously wait for the scan to complete
            }

// 在移动操作成功后
            console.log(`Successfully moved ${moveTransaction.items.length} items`);
            if (moveTransaction.renamedItems.length > 0) {
            console.log(`Auto-renamed ${moveTransaction.renamedItems.length} items to avoid conflicts`);
            }
            
            return { success: true, movedItems: moveTransaction.items, renamedItems: moveTransaction.renamedItems };

        } catch (error) {
            console.error('Move operation failed:', error);
            // Rollback is already handled in the catch block inside the loop.
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('copy-note-content', async (event, filePath) => {
        try {
            const content = await fs.readFile(filePath, 'utf8');
            const lines = content.split('\n').slice(1).join('\n'); // Get content without header
            clipboard.writeText(lines);
            return { success: true };
        } catch (error) {
            console.error('Failed to copy note content:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('save-mini-note', async (event, noteData = {}) => {
        try {
            const rawTitle = String(noteData.title || '').trim();
            const content = String(noteData.content || '').trimEnd();

            if (!rawTitle && !content.trim()) {
                return { success: false, error: '空便签不会保存。' };
            }

            const title = sanitizeNoteFileName(rawTitle || content.split(/\r?\n/).find(Boolean)?.slice(0, 30) || '便签');
            const existingPath = typeof noteData.filePath === 'string' ? noteData.filePath : '';
            // Overwrite an existing note anywhere under the notes root (sub-folders included);
            // anything else is saved as a new note in the root.
            const relativeToRoot = existingPath ? path.relative(NOTES_DIR, path.resolve(existingPath)) : '';
            const isInsideNotesRoot = Boolean(relativeToRoot)
                && !relativeToRoot.startsWith('..')
                && !path.isAbsolute(relativeToRoot);
            const shouldOverwrite = isInsideNotesRoot
                && ['.md', '.txt'].includes(path.extname(existingPath).toLowerCase())
                && await fs.pathExists(existingPath);

            const targetPath = shouldOverwrite
                ? existingPath
                : await generateUniquePath(path.join(NOTES_DIR, `${title}.md`));
            const timestamp = Date.now();
            const fileContent = `${title}-mini-${timestamp}\n${content}`;

            await fs.ensureDir(NOTES_DIR);
            await fs.writeFile(targetPath, fileContent, 'utf8');

            if (!shouldOverwrite) {
                await ensureNewItemNearTop(targetPath);
            }
            notifyLocalNotesChanged();

            return {
                success: true,
                path: targetPath,
                fileName: path.basename(targetPath)
            };
        } catch (error) {
            console.error('[NoteMini] Failed to save mini note:', error);
            return { success: false, error: error.message };
        }
    });

    // IPC handler to get the root directory for notes
    ipcMain.handle('get-notes-root-dir', () => {
        return NOTES_DIR;
    });

    ipcMain.handle('open-note-mini-window', () => {
        createOrFocusNoteMiniWindow();
    });

    ipcMain.handle('open-notes-window', () => {
        createOrFocusNotesWindow();
    });

    ipcMain.handle('open-notes-with-content', async (event, data) => {
        createOrFocusNotesWindow();
        await windowService.sendPayload(WINDOW_APP_IDS.NOTES, data, {
            focus: false,
            timeoutMs: 10000,
        });
    });

    // IPC handler for searching notes  
    ipcMain.handle('search-notes', async (event, query) => {  
        if (!query) {  
            return [];  
        }  
        const lowerCaseQuery = query.toLowerCase();  
        const results = [];  
        const NOTES_MODULE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'Notemodules');  
    
        // 递归搜索函数  
        async function searchInDirectory(directory, options = {}) {
            const { skipMusicDiaryDirs = false } = options;
            try {
                const files = await fs.readdir(directory, { withFileTypes: true });
                for (const file of files) {
                    const fullPath = path.join(directory, file.name);
                    if (skipMusicDiaryDirs && file.isDirectory() && isMusicDiaryDirectoryName(file.name)) {
                        continue;
                    }
                    if (file.isDirectory()) {
                        await searchInDirectory(fullPath, options);
                    } else if (file.isFile() && (file.name.endsWith('.md') || file.name.endsWith('.txt'))) {
                        if (file.name.toLowerCase().includes(lowerCaseQuery)) {
                            results.push({
                                name: file.name,
                                path: fullPath,
                            });
                        }
                    }
                }
            } catch (error) {
                console.error(`Error searching for notes in directory ${directory}:`, error);
            }
        }
    
        // 性能优化：优先从缓存中搜索网络笔记  
        async function searchInNetworkCache() {  
            if (!networkNotesTreeCache || networkNotesTreeCache.length === 0) {  
                return;  
            }  
    
            function searchTreeNode(node) {  
                if (node.type === 'note' && node.fileName && node.fileName.toLowerCase().includes(lowerCaseQuery)) {  
                    results.push({  
                        name: node.fileName,  
                        path: node.path,  
                    });  
                }  
                if (node.children && Array.isArray(node.children)) {  
                    for (const child of node.children) {  
                        searchTreeNode(child);  
                    }  
                }  
            }  
    
            for (const rootNode of networkNotesTreeCache) {  
                searchTreeNode(rootNode);  
            }  
        }  
    
        // 1. 搜索本地笔记
        await searchInDirectory(NOTES_MODULE_DIR);
        
        // 2. 优先从缓存搜索网络笔记（性能优化）
        await searchInNetworkCache();
        
        // 3. 如果缓存不存在，则实时扫描网络路径（降级方案）
        if (!networkNotesTreeCache || networkNotesTreeCache.length === 0) {
            try {
                if (await fs.pathExists(SETTINGS_FILE)) {
                    const settings = await fs.readJson(SETTINGS_FILE);
                    const networkPaths = getConfiguredNetworkPaths(settings);
                    
                    for (const networkPath of networkPaths) {
                        if (networkPath && await fs.pathExists(networkPath)) {
                            await searchInDirectory(networkPath, { skipMusicDiaryDirs: true });
                        }
                    }
                }
            } catch (error) {
                console.error('Error searching network notes:', error);
            }
        }
    
        return results;  
    });
}

module.exports = {
    initialize,
    createOrFocusNotesWindow: () => createOrFocusNotesWindow(),
    createOrFocusNoteMiniWindow: () => createOrFocusNoteMiniWindow(),
    getNotesWindow: () => notesWindow,
    getNoteMiniWindow: () => noteMiniWindow
};
