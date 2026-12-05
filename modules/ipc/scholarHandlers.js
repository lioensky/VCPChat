'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage } = require('electron');

function initializeScholar({ appDataRoot, getMainWindow, openChildWindows }) {
    const root = path.join(appDataRoot, 'Scholar');
    const configPath = path.join(root, 'openalex.json');
    let library, window, key = '';
    let credentialError = '';
    let keyWrite = false;
    let pdfRead = false;
    let importing = false;
    function canEncrypt() {
        return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
    }
    let libraryPromise;
    function getLibrary() {
        if (!libraryPromise) libraryPromise = (async () => {
            try {
                const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
                if (!canEncrypt()) throw new Error('系统凭据存储不可用');
                key = safeStorage.decryptString(Buffer.from(config.encryptedKey, 'base64'));
            } catch (error) { if (error.code !== 'ENOENT') credentialError = '无法读取已保存的密钥，可清除后重填'; }
            library = require('../scholar/library').createLibrary({ root, key: () => key });
            return library;
        })().catch(error => { libraryPromise = null; throw error; });
        return libraryPromise;
    }
    const from = (event, win) => win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
    const keyStatus = () => ({ configured: Boolean(key), warning: credentialError });
    async function setKey(value) {
        if (keyWrite) throw new Error('密钥正在保存');
        if (typeof value !== 'string' || value.length > 256 || /\s/.test(value.trim())) throw new Error('无效的 API Key');
        value = value.trim();
        keyWrite = true;
        const pending = configPath + `.${randomUUID()}.tmp`;
        try {
            if (!value) await fs.rm(configPath, { force: true });
            else {
                if (!canEncrypt()) throw new Error('系统凭据存储不可用，未保存密钥');
                const encryptedKey = safeStorage.encryptString(value).toString('base64');
                await fs.writeFile(pending, JSON.stringify({ encryptedKey }), { flag: 'wx', mode: 0o600 });
                await fs.rename(pending, configPath);
            }
            key = value;
            credentialError = '';
            return keyStatus();
        } finally { await fs.rm(pending, { force: true }).catch(() => {}); keyWrite = false; }
    }
    ipcMain.on('open-scholar', event => {
        if (!from(event, getMainWindow())) return;
        if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
        const overlay = () => ({ color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#eeeeee' : '#343941', height: 44 });
        const hasOverlay = process.platform !== 'darwin';
        const win = new BrowserWindow({ title: '学术', width: 1440, height: 800, minWidth: 690, minHeight: 460, show: false,
            titleBarStyle: 'hidden', ...(hasOverlay ? { titleBarOverlay: overlay() } : {}),
            webPreferences: { preload: path.join(__dirname, '../../preloads/scholar.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
        const updateOverlay = () => { if (!win.isDestroyed()) win.setTitleBarOverlay(overlay()); };
        if (hasOverlay) nativeTheme.on('updated', updateOverlay);
        window = win;
        openChildWindows.push(win);
        win.setMenu(null);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.once('ready-to-show', () => win.show());
        win.once('closed', () => {
            if (hasOverlay) nativeTheme.removeListener('updated', updateOverlay);
            const index = openChildWindows.indexOf(win);
            if (index !== -1) openChildWindows.splice(index, 1);
            if (window === win) window = undefined;
        });
        win.loadFile(path.join(__dirname, '../scholar/index.html')).catch(() => { if (!win.isDestroyed()) win.destroy(); });
    });
    const allowed = new Set(['search','save','list','createFolder','move','download','read','listDiscussion']);
    ipcMain.handle('scholar:request', async (event, operation, request) => {
        if (!from(event, window)) throw new Error('不允许的学术窗口来源');
        const service = await getLibrary();
        if (!from(event, window)) throw new Error('学术窗口已关闭');
        if (operation === 'importPdf') {
            if (importing) throw new Error('已有文献正在导入');
            importing = true;
            try {
                const result = await dialog.showOpenDialog(window, {
                    title: '导入本地文献', properties: ['openFile', 'multiSelections'],
                    filters: [{ name: 'PDF 文献', extensions: ['pdf'] }]
                });
                if (result.canceled || !from(event, window)) return null;
                if (result.filePaths.length > 32) throw new Error('每次最多导入 32 份 PDF');
                const items = [], failures = [];
                for (const file of result.filePaths) {
                    if (!from(event, window)) break;
                    try { items.push(await service.importPdf(file)); }
                    catch (error) { failures.push({ name: path.basename(file), error: error.code ? '无法读取或保存此文件' : error.message }); }
                }
                return { items, failures };
            } finally { importing = false; }
        }
        if (allowed.has(operation)) return service[operation](request);
        if (operation === 'keyStatus') return keyStatus();
        if (operation === 'setKey') return setKey(request);
        if (operation === 'pdfBytes') {
            if (pdfRead) throw new Error('上一份 PDF 尚在读取，请重试');
            const input = service.asset(request?.id, request?.hash, 'pdf');
            pdfRead = true;
            try {
                const handle = await fs.open(input, 'r');
                try {
                    const stat = await handle.stat();
                    if (!stat.isFile() || stat.size > 80 * 1024 * 1024) throw new Error('PDF 不可读取或超过上限');
                    const bytes = new Uint8Array(stat.size);
                    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
                    if (bytesRead !== bytes.length) throw new Error('PDF 文件读取不完整');
                    return bytes;
                } finally { await handle.close(); }
            } finally { pdfRead = false; }
        }
        throw new Error('未知的学术操作');
    });
    return require('../scholar/agent').createScholarAgent(getLibrary);
}
module.exports = { initializeScholar };
