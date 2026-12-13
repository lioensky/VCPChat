'use strict';

if (require('./helpers/electron-test-entry.cjs').runFromNode(__filename)) return;

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, nativeTheme } = require('electron');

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
        const frames = windowRef.webContents.mainFrame.frames.filter((f) => f.url.includes('text-viewer.html'));
        for (const child of frames) {
            try {
                const res = await child.executeJavaScript(`(${fn.toString()})()`, true);
                if (res) return res;
            } catch { /* navigating */ }
        }
        await delay(100);
    }
    throw new Error(`等待子帧超时：${what}`);
}

app.whenReady().then(async () => {
    const errors = [];
    try {
        fs.mkdirSync(notesDir, { recursive: true });
        const txtPath = path.join(dataRoot, 'ai-output.txt');
        fs.writeFileSync(txtPath, '# AI 输出总结\n\n这是**加粗**文本与 `inline` 代码。\n\n查找关键词：NebulaGate。\n', 'utf8');
        const jsonPath = path.join(dataRoot, 'config.json');
        fs.writeFileSync(jsonPath, '{"a":1}', 'utf8');

        ipcMain.handle('get-current-theme', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
        ipcMain.on('window-lifecycle:ready', () => {});
        ipcMain.on('minimize-window', () => {});
        ipcMain.on('maximize-window', () => {});
        ipcMain.on('unmaximize-window', () => {});
        ipcMain.on('close-window', () => {});
        ipcMain.on('open-dev-tools', () => {});

        const savedMdPath = path.join(notesDir, 'saved-from-txt.md');
        let nextSavePath = savedMdPath;
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: nextSavePath });

        const docxHandlers = require('../modules/ipc/docxHandlers');
        docxHandlers.initialize({ mainWindow: null, openChildWindows: [], projectRoot, appDataRoot: dataRoot });

        require('../modules/scriptorium/fileAccess').grant(txtPath);
        require('../modules/scriptorium/fileAccess').grant(jsonPath);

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
        await until(`window.ScriptoriumFileViews && window.ScriptoriumFileSession && window.ScriptoriumBubbleBridge`, '页面初始化');

        // 1. 代码文件 .json 不展示纯文本气泡按钮
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(jsonPath)});`);
        await until(`document.body.classList.contains('scriptorium-text-mode')`, '进入文本视图');
        const jsonBtns = await page(`
            const btns = Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button'));
            return {
                bubbleHidden: btns.find((b) => b.textContent === '气泡阅读')?.hidden,
                saveAsHidden: btns.find((b) => b.textContent === '另存为 .md')?.hidden,
            };
        `);
        assert.equal(jsonBtns.bubbleHidden, true);
        assert.equal(jsonBtns.saveAsHidden, true);

        // 2. 打开 .txt 显示「气泡阅读」「另存为 .md」与字号按钮，支持临时 Ctrl+滚轮调字号、复位、以及普通文本 Ctrl+F / #find-btn 查找
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(txtPath)});`);
        await until(`!Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button')).find((b) => b.textContent === '气泡阅读')?.hidden`, '显示气泡阅读按钮');

        // 2a. 验证普通文本态 Ctrl+滚轮 仅局部改变 .scriptorium-text-source 的 --scriptorium-fs-code（不改 :root），点击复位回默认
        const rootBefore = await page(`return getComputedStyle(document.documentElement).getPropertyValue('--scriptorium-fs-code').trim();`);
        const fontBtnBefore = await page(`return document.querySelector('.scriptorium-text-font-btn')?.textContent;`);
        assert.match(fontBtnBefore, /^\d+px$/);
        await page(`
            const work = document.querySelector('.scriptorium-text-work');
            work.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
            work.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
        `);
        const zoomedFont = await page(`
            const source = document.querySelector('.scriptorium-text-source');
            const btn = document.querySelector('.scriptorium-text-font-btn');
            const rootNow = getComputedStyle(document.documentElement).getPropertyValue('--scriptorium-fs-code').trim();
            return {
                sourceVar: source.style.getPropertyValue('--scriptorium-fs-code'),
                btnText: btn.textContent,
                overridden: btn.dataset.overridden,
                rootNow,
            };
        `);
        assert.equal(zoomedFont.overridden, 'true');
        assert.equal(zoomedFont.sourceVar, zoomedFont.btnText);
        assert.equal(zoomedFont.rootNow, rootBefore, '临时调整绝对字号绝不能修改全局 :root 字号');

        // 保存当前 .txt 不应复位临时字号
        await page(`
            const cm = document.querySelector('.scriptorium-text-source .CodeMirror')?.CodeMirror;
            cm.replaceRange('\\n查找关键词 NebulaGate 出现两次 NebulaGate\\n', { line: cm.lineCount(), ch: 0 });
            await window.ScriptoriumTextView.save();
        `);
        const afterSaveBtn = await page(`return document.querySelector('.scriptorium-text-font-btn')?.textContent;`);
        assert.equal(afterSaveBtn, zoomedFont.btnText, '保存文件后临时字号应保持');

        // 2b. 点击工具栏 #find-btn 与 Ctrl+F 在普通文本态展开查找条、高亮并跳转匹配，Esc 关闭清高亮
        await page(`document.getElementById('find-btn').click();`);
        await until(`document.querySelector('.scriptorium-text-findbar').hidden === false`, '点击顶栏放大镜展开文本查找条');
        await page(`
            const input = document.querySelector('.scriptorium-text-findbar input');
            input.value = 'NebulaGate';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await until(`document.querySelector('.scriptorium-text-find-count')?.textContent?.includes(' / ')`, '显示普通文本匹配计数');
        const findState = await page(`
            const count = document.querySelector('.scriptorium-text-find-count')?.textContent;
            const marks = document.querySelectorAll('.scriptorium-text-find-match').length;
            const input = document.querySelector('.scriptorium-text-findbar input');
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            const nextCount = document.querySelector('.scriptorium-text-find-count')?.textContent;
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            const hiddenAfterEsc = document.querySelector('.scriptorium-text-findbar').hidden;
            const marksAfterEsc = document.querySelectorAll('.scriptorium-text-find-match').length;
            return { count, marks, nextCount, hiddenAfterEsc, marksAfterEsc };
        `);
        assert.equal(findState.marks >= 2, true);
        assert.notEqual(findState.nextCount, findState.count, 'Enter 应跳转到下一个匹配项');
        assert.equal(findState.hiddenAfterEsc, true);
        assert.equal(findState.marksAfterEsc, 0, 'Esc 关闭后应清除全部高亮标记');

        // 测试父窗口聚焦时 Ctrl+F 同样能打开普通文本查找条，再测试点击字号按钮一键复位
        await page(`
            document.body.focus();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
        `);
        await until(`document.querySelector('.scriptorium-text-findbar').hidden === false`, 'Ctrl+F 唤起普通文本查找条');
        await page(`
            document.querySelector('.scriptorium-text-findbar button[aria-label*="关闭查找"]').click();
            document.querySelector('.scriptorium-text-font-btn').click();
        `);
        const resetFont = await page(`
            return {
                btnText: document.querySelector('.scriptorium-text-font-btn')?.textContent,
                overridden: document.querySelector('.scriptorium-text-font-btn')?.dataset.overridden,
                sourceVar: document.querySelector('.scriptorium-text-source')?.style.getPropertyValue('--scriptorium-fs-code'),
            };
        `);
        assert.equal(resetFont.btnText, fontBtnBefore);
        assert.equal(resetFont.overridden, 'false');
        assert.equal(resetFont.sourceVar, '');

        // 切到另一份文档后应自动清零临时字号与查找框残留，然后再切回 txt 测气泡阅读
        await page(`
            const work = document.querySelector('.scriptorium-text-work');
            work.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
            document.getElementById('find-btn').click();
            await window.ScriptoriumFileSession.openPath(${JSON.stringify(jsonPath)});
        `);
        const switchedFont = await page(`return { overridden: document.querySelector('.scriptorium-text-font-btn')?.dataset.overridden, findVal: document.querySelector('.scriptorium-text-findbar input')?.value };`);
        assert.equal(switchedFont.overridden, 'false', '切换不同文件后应清零临时字号覆盖');
        assert.equal(switchedFont.findVal, '', '切换不同文件后应清空查找框残留');
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(txtPath)});`);
        await until(`!Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button')).find((b) => b.textContent === '气泡阅读')?.hidden`, '切回 txt 显示气泡阅读按钮');

        await page(`
            const cm = document.querySelector('.scriptorium-text-source .CodeMirror')?.CodeMirror;
            cm.replaceRange('\\n补充未保存的一行\\n', { line: cm.lineCount(), ch: 0 });
            Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button'))
                .find((b) => b.textContent === '气泡阅读').click();
        `);
        const rendered = await untilFrame(() => {
            const el = document.getElementById('textContent');
            if (!el || !el.textContent.includes('补充未保存的一行')) return null;
            return {
                embedded: document.documentElement.classList.contains('embedded-mode'),
                text: el.textContent,
            };
        }, 'txt 气泡实时渲染');
        assert.equal(rendered.embedded, true);
        assert.match(rendered.text, /NebulaGate/);

        await untilFrame(() => {
            window.parent.postMessage({ type: 'scriptorium-embedded-zoom-step', delta: 5 }, '*');
            return true;
        }, '子帧触发 zoom-step');
        const zoomApplied = await untilFrame(() => {
            const val = document.documentElement.style.getPropertyValue('--scriptorium-embedded-zoom');
            return val === '1.05' ? val : null;
        }, 'txt 气泡独立 5% 缩放');
        assert.equal(zoomApplied, '1.05');

        await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));`);
        await until(`document.querySelector('.scriptorium-text-findbar').hidden === false`, '展开 txt 迷你查找条');

        // 3. 切回源码保留 dirty 状态，再保存后点击「另存为 .md」切至新 .md
        await page(`
            Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button'))
                .find((b) => b.textContent === '气泡阅读').click();
        `);
        assert.equal(await page(`return window.ScriptoriumTextView.doc()?.dirty;`), true);

        // 校验补后缀不静默覆盖既有 .md
        fs.writeFileSync(path.join(notesDir, 'existing.md'), '# keep', 'utf8');
        nextSavePath = path.join(notesDir, 'existing');
        const blockedRes = await page(`
            return await window.scriptoriumAPI.view('save-as-markdown', {
                sourcePath: ${JSON.stringify(txtPath)},
                content: 'should not overwrite'
            });
        `);
        assert.equal(blockedRes.success, false);
        assert.match(blockedRes.error, /已存在/);
        assert.equal(fs.readFileSync(path.join(notesDir, 'existing.md'), 'utf8'), '# keep');

        nextSavePath = savedMdPath;
        await page(`await window.ScriptoriumTextView.save();`);
        await page(`
            Array.from(document.querySelectorAll('.scriptorium-text-work .scriptorium-pane-head button'))
                .find((b) => b.textContent === '另存为 .md').click();
        `);
        await until(`window.ScriptoriumFileSession.current()?.filePath === ${JSON.stringify(savedMdPath)}`, '另存为 .md 后自动打开新 md');
        assert.equal(fs.existsSync(savedMdPath), true);

        assert.deepEqual(errors, []);
        console.log('[PR4 Txt Bubble Electron Test] PASSED');
        app.exit(0);
    } catch (error) {
        console.error('[PR4 Txt Bubble Electron Test] FAILED:', error);
        app.exit(1);
    } finally {
        if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
    }
});
