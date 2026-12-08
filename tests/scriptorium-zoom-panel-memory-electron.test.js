'use strict';

if (require('./helpers/electron-test-entry.cjs').runFromNode(__filename)) return;

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');

const projectRoot = path.resolve(__dirname, '..');
const dataRoot = process.env.VCP_ELECTRON_TEST_DATA;
const notesDir = path.join(dataRoot, 'Notemodules');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let windowRef = null;
const page = (body) => windowRef.webContents.executeJavaScript(`(async () => { ${body} })()`, true);
async function until(expression, what, timeout = 12000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        if (await page(`return Boolean(${expression});`)) return;
        await delay(100);
    }
    throw new Error(`等待超时：${what}`);
}

app.whenReady().then(async () => {
    const errors = [];
    try {
        fs.mkdirSync(notesDir, { recursive: true });
        fs.writeFileSync(path.join(notesDir, 'demo.md'), '# 缩放测试\n\n正文内容。\n', 'utf8');
        const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        fs.writeFileSync(path.join(notesDir, 'pic.png'), Buffer.from(pngBase64, 'base64'));

        ipcMain.handle('get-current-theme', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
        ipcMain.on('window-lifecycle:ready', () => {});
        ipcMain.on('minimize-window', () => {});
        ipcMain.on('maximize-window', () => {});
        ipcMain.on('unmaximize-window', () => {});
        ipcMain.on('close-window', () => {});
        ipcMain.on('open-dev-tools', () => {});

        const docxHandlers = require('../modules/ipc/docxHandlers');
        docxHandlers.initialize({ mainWindow: null, openChildWindows: [], projectRoot, appDataRoot: dataRoot });

        windowRef = new BrowserWindow({
            width: 1440,
            height: 900,
            show: false,
            frame: false,
            webPreferences: {
                preload: path.join(projectRoot, 'preloads', 'docx.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: false,
            },
        });
        windowRef.webContents.setAudioMuted(true);
        windowRef.webContents.on('console-message', (...args) => {
            const details = args.find((v) => v && typeof v === 'object' && typeof v.message === 'string');
            const level = details?.level ?? args[1];
            const message = details?.message ?? args[2] ?? '';
            if (/Render coordinator has been disposed/.test(message)) return;
            if (level === 3 || level === 'error') errors.push(`console:${message}`);
        });
        windowRef.webContents.on('page-error', (e) => errors.push(`pageerror:${e.message}`));

        await windowRef.loadFile(path.join(projectRoot, 'ScriptoriumModules', 'scriptorium.html'), {
            query: { theme: 'dark' },
        });
        await until(`window.ScriptoriumFileViews && window.ScriptoriumFileSession`, '页面初始化');
        await until(`document.querySelector('.library-file[title$="demo.md"]')`, '文库加载');

        // 1. 测试“显示或收起文脉 / 篇章导航”跨刷新记忆
        await page(`document.getElementById('outline-toggle-btn').click(); document.getElementById('lineage-toggle-btn').click(); return true;`);
        assert.equal(await page(`return document.body.classList.contains('outline-collapsed') && document.body.classList.contains('lineage-collapsed');`), true);
        await windowRef.reload();
        await until(`window.ScriptoriumFileViews && window.ScriptoriumFileSession`, '重载后初始化');
        assert.equal(await page(`return document.body.classList.contains('outline-collapsed') && document.body.classList.contains('lineage-collapsed');`), true);
        await page(`document.getElementById('outline-toggle-btn').click(); document.getElementById('lineage-toggle-btn').click(); return true;`);

        // 2. 打开 demo.md 测试文稿工作区双向 5% Ctrl+滚轮缩放
        await until(`document.querySelector('.library-file[title$="demo.md"]')`, '重载后文库加载');
        await page(`document.querySelector('.library-file[title$="demo.md"]').click(); return true;`);
        await until(`document.getElementById('document-title').textContent === 'demo.md'`, '打开 demo.md');
        await page(`document.getElementById('document-workspace').dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true, bubbles: true })); return true;`);
        await until(`document.getElementById('zoom-value').textContent === '95%'`, '滚轮缩小至 95%');
        await page(`document.getElementById('document-workspace').dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true, bubbles: true })); return true;`);
        await until(`document.getElementById('zoom-value').textContent === '90%'`, '滚轮缩小至 90%');
        await page(`document.getElementById('document-workspace').dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true, bubbles: true })); return true;`);
        await until(`document.getElementById('zoom-value').textContent === '95%'`, '滚轮放大至 95%');

        // 3. 图片视图测试 Ctrl+滚轮缩放
        const picPath = path.join(notesDir, 'pic.png');
        require('../modules/scriptorium/fileAccess').grant(picPath);
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(picPath)}); return true;`);
        await until(`document.body.classList.contains('scriptorium-image-mode') && document.querySelector('.scriptorium-image-scroll')`, '打开图片视图');
        await page(`document.querySelector('.scriptorium-image-scroll').dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true, bubbles: true })); return true;`);
        await until(`/%/.test(document.querySelector('.scriptorium-image-work .scriptorium-pane-head')?.textContent || '')`, '图片视图滚轮触发百分比缩放');

        assert.deepEqual(errors, []);
        if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
        app.exit(0);
    } catch (error) {
        console.error(error);
        if (errors.length) console.error('页面报错：', errors);
        if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
        app.exit(1);
    }
});
