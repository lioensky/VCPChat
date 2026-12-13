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
    try {
        fs.mkdirSync(notesDir, { recursive: true });
        const mdPath = path.join(notesDir, '新建笔记-1915.md');
        fs.writeFileSync(mdPath, '# 新建笔记-1915\n\n', 'utf8');
        const navPath = path.join(notesDir, 'arrow-nav.md');
        fs.writeFileSync(navPath, '第一行\n↵\n第二行\n', 'utf8');
        const crossPath = path.join(notesDir, 'cross-region.md');
        fs.writeFileSync(crossPath, '# 标题\n\n↵\n\n正文\n', 'utf8');
        const treeSubDir = path.join(notesDir, '记忆目录', '深层子目录');
        fs.mkdirSync(treeSubDir, { recursive: true });
        fs.writeFileSync(path.join(treeSubDir, 'item.md'), '# 子项\n', 'utf8');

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
            width: 1280,
            height: 820,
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

        await windowRef.loadFile(path.join(projectRoot, 'ScriptoriumModules', 'scriptorium.html'), {
            query: { theme: 'dark' },
        });
        await until('window.ScriptoriumFileSession', '页面初始化');
        windowRef.webContents.debugger.attach('1.3');

        // 1. 激活标题并按 Enter 创建空行，验证活动编辑 DOM 使用原生 <br> 且增量 IME 全程可见无 ↵ 残留
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(mdPath)});`);
        await until(`document.getElementById('page-stream')?.shadowRoot?.querySelector('[data-vdoc-edit-key]')`, '渲染 Markdown 区域');

        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const region = sr.querySelector('[data-vdoc-edit-key]');
            const rect = region.getBoundingClientRect();
            region.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: rect.left + 10, clientY: rect.top + 5 }));
        `);
        await until(`document.getElementById('page-stream').shadowRoot.querySelector('[data-vdoc-flow-source-editor]')`, '激活标题编辑');
        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.focus();
            const r = document.createRange();
            r.selectNodeContents(ed);
            r.collapse(false);
            const sel = sr.getSelection ? sr.getSelection() : document.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true }));
        `);
        await until(`document.getElementById('page-stream').shadowRoot.querySelector('[data-vdoc-paragraph-break-line="true"]')`, 'Enter 生成空白行');

        const blankDomState = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return {
                hasLegacyMarker: Boolean(ed?.querySelector('[data-vdoc-md-marker="paragraph-break"]')),
                hasEmptyLineBr: Boolean(ed?.querySelector('br[data-vdoc-empty-line-br="true"]')),
            };
        `);
        assert.equal(blankDomState.hasLegacyMarker, false, '活动编辑区不再使用透明不可编辑的 ↵ span');
        assert.equal(blankDomState.hasEmptyLineBr, true, '活动编辑区空白行应使用原生 <br> 锚定');

        for (const partial of ['n', 'ni', 'nih', 'nihao']) {
            await windowRef.webContents.debugger.sendCommand('Input.imeSetComposition', {
                text: partial,
                selectionStart: partial.length,
                selectionEnd: partial.length,
            });
            await delay(30);
            const step = await page(`
                const sr = document.getElementById('page-stream').shadowRoot;
                const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
                const sel = sr.getSelection ? sr.getSelection() : document.getSelection();
                const anchorEl = sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode;
                const cs = anchorEl ? getComputedStyle(anchorEl) : null;
                return {
                    edText: ed?.textContent,
                    color: cs?.color,
                    letterSpacing: cs?.letterSpacing,
                };
            `);
            assert.equal(step.edText.includes(partial), true, `IME 组合阶段 "${partial}" 必须完整存在于编辑 DOM 中`);
            assert.equal(step.edText.includes('↵'), false, 'IME 组合期间绝不能混入可见 ↵');
            assert.notEqual(step.color, 'rgba(0, 0, 0, 0)', 'IME 组合文本绝不能透明');
            assert.notEqual(step.letterSpacing, '-14.72px', 'IME 组合文本绝不能被负字距折叠');
        }

        await windowRef.webContents.debugger.sendCommand('Input.insertText', { text: '你好世界' });
        await delay(150);
        const afterCommit = await page(`return window.ScriptoriumFileSession.source();`);
        assert.equal(afterCommit.includes('你好世界'), true);
        assert.equal(afterCommit.includes('↵你好世界'), false);
        assert.equal(afterCommit.includes('你好世界↵'), false);
        await page(`document.getElementById('save-btn').click();`);
        await until('window.ScriptoriumFileSession.current()?.dirty === false', '保存文档 1');
        assert.equal(fs.readFileSync(mdPath, 'utf8').includes('你好世界'), true);

        // 2. 多行编辑区内的方向键不得跳过空白行，且点击空白行后 IME 输入同样正常
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(navPath)});`);
        await until(`document.getElementById('page-stream')?.shadowRoot?.querySelector('[data-vdoc-edit-key]')`, '渲染多行区域');
        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const region = sr.querySelector('[data-vdoc-edit-key]');
            const rect = region.getBoundingClientRect();
            region.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: rect.left + 10, clientY: rect.top + 5 }));
        `);
        await until(`document.getElementById('page-stream').shadowRoot.querySelector('.vdoc-md-live-preview-run')`, '激活多行编辑');

        windowRef.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
        windowRef.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
        await delay(80);
        const onBlankAfterDown = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const sel = sr.getSelection ? sr.getSelection() : document.getSelection();
            const line = (sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode)?.closest?.('.vdoc-md-live-preview-line');
            return {
                isBlankLine: line?.dataset?.vdocParagraphBreakLine === 'true',
                text: line?.textContent,
            };
        `);
        assert.equal(onBlankAfterDown.isBlankLine, true, 'ArrowDown 必须停留在空白行，不能跳过');

        windowRef.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
        windowRef.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
        await delay(80);
        const onThirdLine = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const sel = sr.getSelection ? sr.getSelection() : document.getSelection();
            return sel?.anchorNode?.textContent;
        `);
        assert.equal(onThirdLine, '第二行');

        windowRef.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Up' });
        windowRef.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Up' });
        await delay(80);
        const onBlankAfterUp = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const sel = sr.getSelection ? sr.getSelection() : document.getSelection();
            const line = (sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode)?.closest?.('.vdoc-md-live-preview-line');
            return line?.dataset?.vdocParagraphBreakLine === 'true';
        `);
        assert.equal(onBlankAfterUp, true, 'ArrowUp 必须同样停留在空白行，不能跳过');

        await windowRef.webContents.debugger.sendCommand('Input.imeSetComposition', { text: 'ceshi', selectionStart: 5, selectionEnd: 5 });
        await delay(40);
        await windowRef.webContents.debugger.sendCommand('Input.insertText', { text: '测试' });
        await delay(150);
        const navSource = await page(`return window.ScriptoriumFileSession.source();`);
        assert.equal(navSource.replace(/\r\n/g, '\n'), '第一行\n测试\n第二行\n');
        await page(`document.getElementById('save-btn').click();`);
        await until('window.ScriptoriumFileSession.current()?.dirty === false', '保存文档 2');

        // 3. 跨编辑区域边界（# 标题 / ↵ / 正文）方向键同样不得跳过独立空白行区域，且支持在空白行 IME 打字
        await page(`await window.ScriptoriumFileSession.openPath(${JSON.stringify(crossPath)});`);
        await until(`document.getElementById('page-stream')?.shadowRoot?.querySelectorAll('[data-vdoc-edit-key]').length === 3`, '渲染三块文档');
        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const first = sr.querySelector('[data-vdoc-edit-key]');
            const rect = first.getBoundingClientRect();
            first.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: rect.left + 10, clientY: rect.top + 5 }));
        `);
        await until(`document.getElementById('page-stream').shadowRoot.querySelector('[data-vdoc-flow-source-editor]')`, '激活首块');

        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true, cancelable: true }));
        `);
        await delay(80);
        const crossBlank = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return {
                isBlank: ed?.dataset?.vdocParagraphBreakLine === 'true',
                key: ed?.closest('[data-vdoc-edit-key]')?.dataset?.vdocEditKey,
            };
        `);
        assert.equal(crossBlank.isBlank, true, '从标题按 ArrowDown 必须进入独立空白行编辑区');

        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true, cancelable: true }));
        `);
        await delay(80);
        const crossBody = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return ed?.textContent?.trim();
        `);
        assert.equal(crossBody, '正文');

        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, composed: true, cancelable: true }));
        `);
        await delay(80);
        const backToBlank = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return ed?.dataset?.vdocParagraphBreakLine === 'true';
        `);
        assert.equal(backToBlank, true, '从正文按 ArrowUp 必须回到空白行编辑区');

        // 再验证 ArrowLeft / ArrowRight 跨区域进入与离开空白行
        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, composed: true, cancelable: true }));
        `);
        await delay(60);
        const backToHeading = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return ed?.textContent?.trim();
        `);
        assert.match(backToHeading, /标题/);

        await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true, cancelable: true }));
        `);
        await delay(60);
        const forwardToBlank = await page(`
            const sr = document.getElementById('page-stream').shadowRoot;
            const ed = sr.querySelector('[data-vdoc-flow-source-editor]');
            return ed?.dataset?.vdocParagraphBreakLine === 'true';
        `);
        assert.equal(forwardToBlank, true, '从标题末尾按 ArrowRight 必须进入空白行编辑区');

        await windowRef.webContents.debugger.sendCommand('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
        await delay(40);
        await windowRef.webContents.debugger.sendCommand('Input.insertText', { text: '中文' });
        await delay(150);
        const crossSource = await page(`return window.ScriptoriumFileSession.source();`);
        assert.equal(crossSource.includes('中文'), true);
        assert.equal(crossSource.includes('↵'), false);

        // 4. 展开多级子文件夹并折叠一个根目录，重载文坊页面后保持停在首页并自动恢复展开/折叠状态
        await page(`document.getElementById('sidebar-tab-library').click();`);
        await until(`document.querySelector('#document-library-tree details.library-directory')`, '目录树就绪');
        await page(`
            const dir1 = [...document.querySelectorAll('#document-library-tree details.library-directory')].find((d) => d.dataset.dirPath?.endsWith('记忆目录'));
            dir1.querySelector(':scope > summary').click();
        `);
        await until(`([...document.querySelectorAll('#document-library-tree details.library-directory')].find((d) => d.dataset.dirPath?.endsWith('深层子目录')))`, '渲染嵌套子目录');
        await page(`
            const dir2 = [...document.querySelectorAll('#document-library-tree details.library-directory')].find((d) => d.dataset.dirPath?.endsWith('深层子目录'));
            dir2.querySelector(':scope > summary').click();
            const docsRoot = document.querySelector('#document-library-tree details.library-root[data-root-id="documents"]');
            docsRoot.querySelector(':scope > summary').click();
        `);
        await delay(120);

        await windowRef.loadFile(path.join(projectRoot, 'ScriptoriumModules', 'scriptorium.html'), {
            query: { theme: 'dark' },
        });
        await until('window.ScriptoriumFileSession', '重载后页面初始化');
        await until(`document.querySelector('#document-library-tree details.library-directory')`, '重载后目录树就绪');
        const restored = await page(`
            const dir1 = [...document.querySelectorAll('#document-library-tree details.library-directory')].find((d) => d.dataset.dirPath?.endsWith('记忆目录'));
            const dir2 = [...document.querySelectorAll('#document-library-tree details.library-directory')].find((d) => d.dataset.dirPath?.endsWith('深层子目录'));
            const docsRoot = document.querySelector('#document-library-tree details.library-root[data-root-id="documents"]');
            return {
                dir1Open: Boolean(dir1?.open),
                dir2Open: Boolean(dir2?.open),
                docsRootOpen: Boolean(docsRoot?.open),
                isHome: document.body.classList.contains('home-state'),
            };
        `);
        assert.equal(restored.isHome, true, '重开文坊应停在首页不自动重开上次文件');
        assert.equal(restored.dir1Open, true, '重载后一级展开目录保持展开');
        assert.equal(restored.dir2Open, true, '重载后二级展开目录保持展开');
        assert.equal(restored.docsRootOpen, false, '重载后手动折叠的根目录保持折叠');

        console.log('[IME Visibility & Arrow Nav Test] PASSED');
        app.exit(0);
    } catch (error) {
        console.error('[IME Visibility & Arrow Nav Test] FAILED:', error);
        app.exit(1);
    } finally {
        if (windowRef && !windowRef.isDestroyed()) windowRef.destroy();
    }
});
