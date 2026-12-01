const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const { randomUUID } = require('node:crypto');
const { replaceCallArray } = require('./fc-edit.cjs');

// Define the path to the shared AppData directory, which is one level above VchatManager
const sharedAppDataPath = path.join(__dirname, '../AppData');

function createWindow() {
    const mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'index.html'));
    // mainWindow.webContents.openDevTools(); // Uncomment for debugging
}

app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// --- IPC Handlers for File System Access ---

// Security check function to ensure paths don't escape the project directory
function isPathSafe(relativePath) {
    const absolutePath = path.join(__dirname, '..', relativePath);
    const projectRoot = path.join(__dirname, '..');
    return absolutePath.startsWith(projectRoot);
}

// Generic file reader
ipcMain.handle('fs:readFile', async (event, relativePath) => {
    if (!isPathSafe(relativePath)) {
        throw new Error(`Access denied to path: ${relativePath}`);
    }
    try {
        const fullPath = path.join(__dirname, '..', relativePath);
        return await fs.readFile(fullPath, 'utf-8');
    } catch (error) {
        // If the file doesn't exist (ENOENT), we return null silently,
        // as this is expected behavior for optional files (like history.json)
        if (error.code !== 'ENOENT') {
            console.error(`Error reading file ${relativePath}:`, error);
        }
        return null;
    }
});

// Generic file writer
ipcMain.handle('fs:writeFile', async (event, relativePath, content) => {
    if (!isPathSafe(relativePath)) {
        throw new Error(`Access denied to path: ${relativePath}`);
    }
    try {
        const fullPath = path.join(__dirname, '..', relativePath);
        await fs.writeFile(fullPath, content, 'utf-8');
        return { success: true };
    } catch (error) {
        console.error(`Error writing file ${relativePath}:`, error);
        return { success: false, error: error.message };
    }
});

// Generic directory lister
ipcMain.handle('fs:listDir', async (event, relativePath) => {
    if (!isPathSafe(relativePath)) {
        throw new Error(`Access denied to path: ${relativePath}`);
    }
    try {
        const fullPath = path.join(__dirname, '..', relativePath);
        return await fs.readdir(fullPath);
    } catch (error) {
        console.error(`Error listing directory ${relativePath}:`, error);
        return [];
    }
});

// Ensure directory exists (create if missing)
ipcMain.handle('fs:ensureDir', async (event, relativePath) => {
    if (!isPathSafe(relativePath)) {
        throw new Error(`Access denied to path: ${relativePath}`);
    }
    try {
        const fullPath = path.join(__dirname, '..', relativePath);
        await fs.mkdir(fullPath, { recursive: true });
        return { success: true };
    } catch (error) {
        console.error(`Error ensuring directory ${relativePath}:`, error);
        return { success: false, error: error.message };
    }
});

const fcWrites = new Set();
ipcMain.handle('history:edit-fc', async (_event, relativePath, messageId, snapshot, segmentIndex, source) => {
    if (typeof relativePath !== 'string' || !/^AppData\/UserData\/[\w-]+\/topics\/[\w-]+\/history\.json$/u.test(relativePath)) {
        return { success: false, error: 'Expected a topic history path.' };
    }
    const file = path.join(__dirname, '..', relativePath);
    if (fcWrites.has(file)) return { success: false, error: 'A history save is already pending.' };
    fcWrites.add(file);
    let temp;
    try {
        const root = await fs.realpath(path.join(sharedAppDataPath, 'UserData'));
        const resolved = await fs.realpath(file);
        const location = path.relative(root, resolved).split(path.sep);
        if (location.length !== 4 || location[0] === '..' || path.isAbsolute(path.relative(root, resolved))
            || location[1] !== 'topics' || location[3] !== 'history.json') throw new Error('Invalid topic history path.');
        const raw = await fs.readFile(file, 'utf8');
        const history = JSON.parse(raw);
        if (!Array.isArray(history) || typeof messageId !== 'string' || !messageId
            || !Number.isSafeInteger(segmentIndex) || segmentIndex < 0 || typeof source !== 'string') {
            throw new Error('Invalid history edit.');
        }
        const matches = history.map((message, i) => message?.id === messageId ? i : -1).filter(i => i !== -1);
        if (matches.length !== 1 || JSON.stringify(history[matches[0]]) !== snapshot) {
            throw new Error('Message changed on disk. Reload the topic before saving.');
        }
        history[matches[0]] = replaceCallArray(history[matches[0]], segmentIndex, source);
        temp = `${file}.${randomUUID()}.tmp`;
        await fs.writeFile(temp, JSON.stringify(history, null, 2), { encoding: 'utf8', flag: 'wx' });
        if (await fs.readFile(file, 'utf8') !== raw) throw new Error('History changed on disk. Reload the topic.');
        await fs.rename(temp, file);
        temp = null;
        return { success: true, history };
    } catch (error) {
        return { success: false, error: error.message };
    } finally {
        if (temp) await fs.unlink(temp).catch(() => {});
        fcWrites.delete(file);
    }
});