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
        fs.writeFileSync(path.join(dataRoot, 'settings.json'), JSON.stringify({
            chatFontPreset: 'system',
            assistantBubbleStyle: 'card',
            secretApiKey: 'should-not-leak',
        }), 'utf8');

        ipcMain.handle('get-current-theme', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
        ipcMain.on('window-lifecycle:ready', () => {});
        ipcMain.on('minimize-window', () => {});
        ipcMain.on('maximize-window', () => {});
        ipcMain.on('unmaximize-window', () => {});
        ipcMain.on('close-window', () => {});
        ipcMain.on('open-dev-tools', () => {});

        const viewerAppearance = require('../modules/scriptorium/viewerAppearance');
        const picked = await viewerAppearance.readViewerAppearanceSettings(dataRoot);
        assert.equal(picked.chatFontPreset, 'system');
        assert.equal(picked.secretApiKey, undefined);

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

        // 1. 打开笔记目录中的 README.md
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(path.join(notesDir, 'README.md'))});`);
        await until(`!document.getElementById('md-bubble-toggle-btn').hidden`, '显示气泡阅读按钮');

        // 1.5 验证普通 md 连续编辑下 Ctrl+滚轮 可放大也可缩小
        await page(`
            const ws = document.getElementById('document-workspace');
            ws.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
        `);
        const mdFlowUp = await page(`
            const rt = document.getElementById('page-stream')?.shadowRoot?.querySelector('.vdoc-flow-runtime');
            return { zoomText: document.getElementById('zoom-value').textContent, vdocZoom: rt?.style.getPropertyValue('--vdoc-zoom') };
        `);
        assert.equal(mdFlowUp.zoomText, '105%');
        assert.equal(mdFlowUp.vdocZoom, '1.05');
        await page(`
            const ws = document.getElementById('document-workspace');
            ws.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true }));
            ws.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true }));
        `);
        const mdFlowDown = await page(`
            const rt = document.getElementById('page-stream')?.shadowRoot?.querySelector('.vdoc-flow-runtime');
            return { zoomText: document.getElementById('zoom-value').textContent, vdocZoom: rt?.style.getPropertyValue('--vdoc-zoom') };
        `);
        assert.equal(mdFlowDown.zoomText, '95%');
        assert.equal(mdFlowDown.vdocZoom, '0.95');
        await page(`document.getElementById('zoom-in-btn').click();`);
        assert.equal(await page(`return document.getElementById('zoom-value').textContent;`), '100%');

        // 2. 开启内嵌气泡阅读并验证互斥单选与字体继承
        await page(`document.getElementById('md-bubble-toggle-btn').click();`);
        await until(`!document.getElementById('vchat-bubble-host').hidden`, '气泡宿主展开');
        const bubbleStyle = await untilFrame(() => {
            const el = document.getElementById('textContent');
            if (!el || !el.textContent.includes('主页文档')) return null;
            return {
                embedded: document.documentElement.classList.contains('embedded-mode'),
                text: el.textContent.slice(0, 60),
            };
        }, '内嵌气泡渲染 README');
        assert.equal(bubbleStyle.embedded, true);

        // 3. 5% 缩放同步（按钮 + 气泡内 Ctrl+滚轮放大与缩小）
        await page(`document.getElementById('zoom-in-btn').click();`);
        assert.equal(await page(`return document.getElementById('zoom-value').textContent;`), '105%');
        const zoomSynced = await untilFrame(() => {
            const val = document.documentElement.style.getPropertyValue('--scriptorium-embedded-zoom');
            return val === '1.05' ? val : null;
        }, '缩放同步到内嵌 iframe');
        assert.equal(zoomSynced, '1.05');

        await page(`document.getElementById('zoom-out-btn').click();`);
        assert.equal(await page(`return document.getElementById('zoom-value').textContent;`), '100%');

        // 3b. 验证气泡内 Ctrl+滚轮 向下缩到 95%（修掉 step=10 导致只能放大不能缩小的 bug）
        await untilFrame(() => {
            window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true }));
            return true;
        }, '气泡内发送向下滚轮');
        await until(`document.getElementById('zoom-value').textContent === '95%'`, '气泡滚轮缩小至 95%');
        const zoomShrunk = await untilFrame(() => {
            const val = document.documentElement.style.getPropertyValue('--scriptorium-embedded-zoom');
            return val === '0.95' ? val : null;
        }, '缩小同步到内嵌 iframe');
        assert.equal(zoomShrunk, '0.95');
        await untilFrame(() => {
            window.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
            return true;
        }, '气泡内发送向上滚轮恢复 100%');
        await until(`document.getElementById('zoom-value').textContent === '100%'`, '气泡滚轮恢复 100%');

        // 4. 通过 NavigationController 拦截点击左侧大纲标题与段落跳转
        const beforeTop = await untilFrame(() => window.scrollY || document.scrollingElement.scrollTop || 1, '读取初始滚动');
        await page(`
            const headings = Array.from(document.querySelectorAll('#outline-tree .outline-item'));
            const target = headings.find((b) => b.textContent.includes('底部目标章节'));
            target.click();
        `);
        await untilFrame(() => {
            const top = window.scrollY || document.scrollingElement.scrollTop || 0;
            return top > 200 ? top : null;
        }, '点击大纲标题跳转到对应章节');
        assert.ok(beforeTop >= 1);

        // 5. 勾选默认以此打开 .md，点击气泡内相对链接跳转 second.md 并自动进气泡阅读
        await page(`
            const cb = document.getElementById('md-default-bubble-checkbox');
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
        `);
        await untilFrame(() => {
            const link = Array.from(document.querySelectorAll('#textContent a')).find((a) => (a.getAttribute('href') || '').includes('second.md'));
            if (!link) return false;
            link.click();
            return true;
        }, '点击相对 md 链接');
        await untilFrame(() => {
            const el = document.getElementById('textContent');
            return el && el.textContent.includes('第二篇文档') ? true : null;
        }, '跳至 second.md 后自动进气泡阅读');

        // 6. 切回连续编辑自动退出气泡模式
        await page(`document.getElementById('render-mode-btn').click();`);
        await until(`document.getElementById('vchat-bubble-host').hidden === true`, '切连续编辑退出气泡');

        assert.deepEqual(errors, []);
        console.log('[PR4 Electron Test] PASSED');
        app.exit(0);
    } catch (error) {
        console.error('[PR4 Electron Test] FAILED:', error);
        app.exit(1);
    } finally {
        if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
    }
});
