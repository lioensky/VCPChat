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

async function untilFrame(fn, what, timeout = 12000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        const child = windowRef.webContents.mainFrame.frames.find((f) => f.url.includes('text-viewer.html'));
        if (child) {
            try {
                const res = await child.executeJavaScript(`(${fn.toString()})()`, true);
                if (res) return res;
            } catch { /* frame navigating */ }
        }
        await delay(100);
    }
    throw new Error(`等待子帧超时：${what}`);
}

app.whenReady().then(async () => {
    const errors = [];
    try {
        fs.mkdirSync(notesDir, { recursive: true });
        const filler = Array.from({ length: 28 }, (_, i) => `第 ${i + 1} 段用于拉长文档高度的测试正文内容。`).join('\n\n');
        fs.writeFileSync(path.join(notesDir, 'README.md'), `# 主页文档\n\n前往 [第二篇](./second.md)\n\n${filler}\n\n## 底部目标章节\n\n到达底部正文。\n`, 'utf8');
        fs.writeFileSync(path.join(notesDir, 'second.md'), '# 第二篇文档\n\n这里是第二篇正文。\n', 'utf8');
        fs.writeFileSync(path.join(notesDir, 'plain.txt'), '纯文本测试\n', 'utf8');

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
        await until(`document.querySelector('.library-file[title$="README.md"]')`, '加载文库 README.md');

        await page(`document.querySelector('.library-file[title$="README.md"]').click(); return true;`);
        await until(`document.getElementById('document-title').textContent === 'README.md'`, '打开 README.md');

        // 点顶栏“气泡阅读”，验证 iframe 渲染、无假标题栏、无下划线/位移残留、字号直继主聊天
        await page(`document.getElementById('md-bubble-toggle-btn').click(); return true;`);
        await until(`document.getElementById('vchat-bubble-host').hidden === false`, '气泡阅读宿主显示');
        await until(`getComputedStyle(document.getElementById('render-mode-btn')).backgroundColor === 'rgba(0, 0, 0, 0)'`, '顶栏连续编辑按钮过渡熄灭');
        const highlightState = await page(`return (() => {
            const editStyle = getComputedStyle(document.getElementById('render-mode-btn'));
            const bubbleBg = getComputedStyle(document.getElementById('md-bubble-toggle-btn')).backgroundColor;
            return {
                hasBodyClass: document.body.classList.contains('scriptorium-bubble-open'),
                editBg: editStyle.backgroundColor,
                editBoxShadow: editStyle.boxShadow,
                editTransform: editStyle.transform,
                bubbleBg,
            };
        })()`);
        assert.equal(highlightState.hasBodyClass, true);
        assert.equal(highlightState.editBg, 'rgba(0, 0, 0, 0)');
        assert.equal(highlightState.editBoxShadow, 'none');
        assert.equal(highlightState.editTransform, 'none');
        assert.notEqual(highlightState.bubbleBg, 'rgba(0, 0, 0, 0)');

        const fontInherited = await untilFrame(() => {
            const shell = document.querySelector('.viewer-message-shell');
            if (!shell) return false;
            return getComputedStyle(shell).fontSize === getComputedStyle(document.body).fontSize;
        }, '内嵌气泡字号直接继承主聊天 body');
        assert.equal(fontInherited, true);

        const embeddedHiddenTitle = await untilFrame(() => {
            const bar = document.getElementById('custom-title-bar');
            return bar ? getComputedStyle(bar).display === 'none' : false;
        }, '嵌入态隐藏窗口标题栏');
        assert.equal(embeddedHiddenTitle, true);

        // 在气泡阅读内 Ctrl+滚轮缩放
        await untilFrame(() => { window.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true })); return true; }, '气泡内放大');
        await until(`document.getElementById('zoom-value').textContent === '110%'`, '气泡内放大至 110%');
        await untilFrame(() => { window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true })); return true; }, '气泡内缩小');
        await until(`document.getElementById('zoom-value').textContent === '100%'`, '气泡内缩回 100%');

        // 点击左栏文档大纲标题跳转
        await until(`document.querySelectorAll('#outline-tree .outline-item').length >= 2`, '等待文档大纲渲染出底部目标章节');
        await page(`
            const items = Array.from(document.querySelectorAll('#outline-tree .outline-item'));
            items.find((b) => b.textContent.includes('底部目标章节')).click();
            return true;
        `);
        await untilFrame(() => window.scrollY > 150, '点击文档大纲标题后内嵌气泡滚动跳转');
        await untilFrame(() => { window.scrollTo(0, 0); return true; }, '回到顶部');

        // 文内相对链接跳转到 second.md，保持在气泡阅读中
        await untilFrame(() => {
            const a = document.querySelector('#textContent a[href="./second.md"]');
            if (!a) return false;
            a.click();
            return true;
        }, '点击相对链接');
        await until(`document.getElementById('document-title').textContent === 'second.md'`, '跳转到 second.md');
        const h1Second = await untilFrame(() => {
            const h1 = document.querySelector('#textContent h1');
            return h1 && h1.textContent.includes('第二篇文档') ? h1.textContent : '';
        }, 'iframe 原地刷新为第二篇');
        assert.ok(h1Second.includes('第二篇文档'));

        // 查找解锁翻页
        await page(`document.getElementById('find-btn').click(); const fi = document.getElementById('find-input'); fi.value = '第二'; fi.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
        await until(`document.getElementById('find-next-btn').disabled === false && document.getElementById('find-previous-btn').disabled === false`, '查找上下按钮解锁');
        await page(`document.getElementById('find-next-btn').click(); document.getElementById('find-close-btn').click(); return true;`);

        // 勾选默认以此打开 .md，切回编辑后再回首页重新打开 README.md，仍自动进气泡阅读
        await page(`const cb = document.getElementById('md-default-bubble-checkbox'); cb.checked = true; cb.dispatchEvent(new Event('change')); return true;`);
        await page(`document.getElementById('render-mode-btn').click(); return true;`);
        await until(`document.getElementById('vchat-bubble-host').hidden === true`, '切回编辑面');
        const cleared = await untilFrame(() => document.getElementById('textContent')?.children?.length === 0, 'iframe 清空沙盒');
        assert.equal(cleared, true);

        await page(`document.getElementById('home-btn').click(); return true;`);
        await until(`document.body.classList.contains('home-state')`, '回到首页');
        await page(`document.querySelector('.library-file[title$="README.md"]').click(); return true;`);
        await until(`document.getElementById('vchat-bubble-host').hidden === false`, '重新打开同一篇自动进入气泡阅读');

        // 切入纯文本覆盖层，气泡宿主要退让隐藏
        await page(`document.getElementById('home-btn').click(); return true;`);
        await until(`document.body.classList.contains('home-state')`, '回到首页准备切入纯文本');
        await page(`document.querySelector('.library-file[title$="plain.txt"]').click(); return true;`);
        await until(`document.body.classList.contains('scriptorium-file-view-open')`, '打开纯文本视图');
        const bubbleHiddenUnderOverlay = await page(`return (() => { const h = document.getElementById('vchat-bubble-host'); return h.hidden === true && getComputedStyle(h).display === 'none'; })()`);
        assert.equal(bubbleHiddenUnderOverlay, true);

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
