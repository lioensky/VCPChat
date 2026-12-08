'use strict';

if (require('./helpers/electron-test-entry.cjs').runFromNode(__filename)) return;

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');

const projectRoot = path.resolve(__dirname, '..');
const dataRoot = process.env.VCP_ELECTRON_TEST_DATA;
const extDir = path.join(dataRoot, 'ExternalDocs');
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
        fs.mkdirSync(path.join(extDir, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(extDir, 'README.md'), '# 主页文档\n\n正文内容。\n', 'utf8');
        fs.writeFileSync(path.join(extDir, 'plain.txt'), '纯文本测试\n', 'utf8');
        fs.writeFileSync(path.join(extDir, 'node_modules', 'pkg', 'ignored.md'), '# 不应出现\n', 'utf8');

        ipcMain.handle('get-current-theme', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
        ipcMain.on('window-lifecycle:ready', () => {});
        ipcMain.on('minimize-window', () => {});
        ipcMain.on('maximize-window', () => {});
        ipcMain.on('unmaximize-window', () => {});
        ipcMain.on('close-window', () => {});
        ipcMain.on('open-dev-tools', () => {});

        const docxHandlers = require('../modules/ipc/docxHandlers');
        docxHandlers.initialize({ mainWindow: null, openChildWindows: [], projectRoot, appDataRoot: dataRoot });
        await docxHandlers.addExternalLibraryDirectory(extDir);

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
        await until(`document.querySelector('.library-root--external')`, '外部目录挂树渲染');

        const homeTabState = await page(`return (() => {
            const bar = document.querySelector('.sidebar-tab-bar');
            const lib = document.getElementById('document-library');
            const barRect = bar.getBoundingClientRect();
            const libRect = lib.getBoundingClientRect();
            return {
                tab: document.getElementById('outline-panel').dataset.sidebarTab,
                visible: getComputedStyle(bar).display !== 'none' && barRect.height > 20,
                aboveLib: barRect.bottom <= libRect.top + 2,
                top: barRect.top,
                bottom: barRect.bottom,
            };
        })()`);
        assert.equal(homeTabState.tab, 'library');
        assert.equal(homeTabState.visible, true);
        assert.equal(homeTabState.aboveLib, true);

        const treeText = await page(`return document.getElementById('document-library-tree').textContent;`);
        assert.ok(treeText.includes('README.md'));
        assert.ok(!treeText.includes('plain.txt'));
        assert.ok(!treeText.includes('ignored.md'));

        const libHeaderBox = await page(`return (() => {
            const hdr = document.querySelector('.library-header');
            const h2 = hdr?.querySelector('h2');
            const acts = hdr?.querySelector('.library-header-actions');
            return {
                paddingLeft: getComputedStyle(hdr).paddingLeft,
                sameRow: Math.abs((h2.getBoundingClientRect().top + h2.getBoundingClientRect().height / 2) - (acts.getBoundingClientRect().top + acts.getBoundingClientRect().height / 2)) < 24,
            };
        })()`);
        assert.equal(libHeaderBox.paddingLeft, '18px');
        assert.equal(libHeaderBox.sameRow, true);

        // 打开 README.md，切换“文档大纲 / 文件夹”验证顶部条 0px 位移
        await page(`document.querySelector('.library-file[data-path$="README.md"]').click(); return true;`);
        await until(`document.getElementById('document-title').textContent === 'README.md'`, '打开 README.md');
        assert.equal(await page(`return document.getElementById('outline-panel').dataset.sidebarTab;`), 'outline');
        const tabRectInOutline = await page(`const r = document.querySelector('.sidebar-tab-bar').getBoundingClientRect(); return { top: r.top, bottom: r.bottom };`);
        await page(`document.getElementById('sidebar-tab-library').click(); return true;`);
        const tabRectAfter = await page(`const r = document.querySelector('.sidebar-tab-bar').getBoundingClientRect(); return { top: r.top, bottom: r.bottom };`);
        assert.ok(Math.abs(tabRectAfter.top - tabRectInOutline.top) < 1);
        assert.ok(Math.abs(tabRectAfter.bottom - tabRectInOutline.bottom) < 1);

        // 切至全部文档并从首页直开 plain.txt，验证左侧切换栏可见且不重叠
        await page(`document.getElementById('library-filter-btn').click(); return true;`);
        await until(`document.querySelector('.library-file[data-path$="plain.txt"]')`, '显示 plain.txt');
        await page(`document.getElementById('home-btn').click(); return true;`);
        await until(`document.body.classList.contains('home-state') && !document.body.classList.contains('scriptorium-file-view-open')`, '回到首页');
        await page(`document.querySelector('.library-file[data-path$="plain.txt"]').click(); return true;`);
        await until(`document.body.classList.contains('home-state') && document.body.classList.contains('scriptorium-file-view-open')`, '首页直开 plain.txt');
        await page(`document.getElementById('sidebar-tab-library').click(); return true;`);
        const overlayMetrics = await page(`return (() => {
            const fixedSummary = document.querySelector('.library-root:not(.library-root--external) > .library-root-summary');
            const extSummary = document.querySelector('.library-root--external > .library-root-summary');
            const lib = document.getElementById('document-library');
            const hdr = document.querySelector('.outline-header');
            return {
                libVisible: getComputedStyle(lib).display !== 'none',
                hdrHidden: getComputedStyle(hdr).display === 'none',
                fixedCols: getComputedStyle(fixedSummary).gridTemplateColumns.trim().split(/\\s+(?![^()]*\\))/).length,
                extCols: getComputedStyle(extSummary).gridTemplateColumns.trim().split(/\\s+(?![^()]*\\))/).length,
            };
        })()`);
        assert.equal(overlayMetrics.libVisible, true);
        assert.equal(overlayMetrics.hdrHidden, true);
        assert.equal(overlayMetrics.fixedCols, 3);
        assert.equal(overlayMetrics.extCols, 4);

        // 点 × 移出外部目录
        await page(`document.querySelector('.library-root-remove').click(); return true;`);
        await until(`!document.querySelector('.library-root--external')`, '移出外部目录');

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
