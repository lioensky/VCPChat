'use strict';

// 验证共笔文坊窗口启动主题零闪烁引导、实时主题底色同步、重入竞态保护与窗口尺寸/位置/最大化持久化。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { JSDOM } = require('jsdom');

const projectRoot = path.resolve(__dirname, '..');
const primary = { x: 0, y: 0, width: 1920, height: 1040 };

function loadDocxHandlersWithMockElectron(electronMock) {
    const original = Module._load;
    Module._load = function patchedLoad(request, ...rest) {
        if (request === 'electron') return electronMock;
        return original.call(this, request, ...rest);
    };
    try {
        for (const f of Object.keys(require.cache)) {
            if (/modules[\\/](ipc[\\/]docxHandlers|services[\\/](windowService|scriptoriumFontCacheService))/.test(f)) {
                delete require.cache[f];
            }
        }
        return require('../modules/ipc/docxHandlers.js');
    } finally {
        Module._load = original;
    }
}

test('scriptorium-theme-boot synchronously applies light-theme before paint', () => {
    const bootCode = fs.readFileSync(
        path.join(projectRoot, 'ScriptoriumModules', 'scriptorium-theme-boot.js'),
        'utf8'
    );
    const html = fs.readFileSync(
        path.join(projectRoot, 'ScriptoriumModules', 'scriptorium.html'),
        'utf8'
    );
    assert.match(
        html,
        /<body class="home-state">\s*<script src="scriptorium-theme-boot\.js"><\/script>/
    );

    const runWithUrl = (url, initialClass = 'home-state') => {
        const dom = new JSDOM(`<!DOCTYPE html><html><body class="${initialClass}"></body></html>`, {
            url,
            runScripts: 'dangerously',
        });
        dom.window.eval(bootCode);
        return dom.window.document.body.classList.contains('light-theme');
    };

    assert.equal(runWithUrl('file:///ScriptoriumModules/scriptorium.html?theme=light'), true);
    assert.equal(runWithUrl('file:///ScriptoriumModules/scriptorium.html?theme=dark', 'home-state light-theme'), false);
    assert.equal(runWithUrl('file:///ScriptoriumModules/scriptorium.html'), false);
    assert.equal(runWithUrl('file:///ScriptoriumModules/scriptorium.html?theme=unknown'), false);
});

test('openDocxWindow passes initial theme query, syncs backgroundColor, guards early reopen, and persists bounds', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scriptorium-bounds-'));
    const nativeTheme = new EventEmitter();
    nativeTheme.shouldUseDarkColors = false;

    class FakeWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.backgroundColor = options.backgroundColor;
            this.shown = false;
            this.maximized = false;
            this.destroyed = false;
            this.loadedFiles = [];
            this.sentMessages = [];
            this.bounds = { x: 160, y: 80, width: 1480, height: 940 };
            this.webContents = new EventEmitter();
            this.webContents.send = (channel, payload) => {
                this.sentMessages.push({ channel, payload });
            };
            this.webContents.isDestroyed = () => false;
        }
        async loadFile(filePath, loadOptions) {
            this.loadedFiles.push({ filePath, loadOptions });
        }
        setBackgroundColor(color) { this.backgroundColor = color; }
        show() { this.shown = true; }
        focus() {}
        restore() {}
        isMinimized() { return false; }
        isVisible() { return this.shown; }
        isDestroyed() { return this.destroyed; }
        destroy() {
            this.destroyed = true;
            this.emit('closed');
        }
        isMaximized() { return this.maximized; }
        maximize() { this.maximized = true; }
        getNormalBounds() { return this.bounds; }
        getBounds() { return this.bounds; }
    }

    try {
        const electron = {
            ipcMain: { on() {}, handle() {}, removeHandler() {} },
            BrowserWindow: FakeWindow,
            app: { getAppPath: () => projectRoot },
            dialog: {},
            nativeTheme,
            screen: { getAllDisplays: () => [{ workArea: primary }] },
        };

        const docxHandlers = loadDocxHandlersWithMockElectron(electron);
        docxHandlers.initialize({
            mainWindow: null,
            openChildWindows: [],
            projectRoot,
            appDataRoot: dataRoot,
        });

        // 1. 浅色模式下首次打开 + ready-to-show 前重复调用不提前 show()，并合并最新 filePath
        const first = await docxHandlers.openDocxWindow({ filePath: '/tmp/a.vdocx' });
        assert.equal(first.options.width, 1480);
        assert.equal(first.options.height, 940);
        assert.equal(first.options.x, undefined);
        assert.equal(first.options.backgroundColor, '#F2EFE7');
        assert.deepEqual(first.loadedFiles[0].loadOptions, { query: { theme: 'light' } });

        const reopenedEarly = await docxHandlers.openDocxWindow({ filePath: '/tmp/b.vdocx' });
        assert.equal(reopenedEarly, first);
        assert.equal(first.shown, false);

        // 运行中切换主题应实时更新原生底色；ready-to-show 后补发最新 filePath
        nativeTheme.shouldUseDarkColors = true;
        nativeTheme.emit('updated');
        assert.equal(first.backgroundColor, '#171A1D');

        first.emit('ready-to-show');
        assert.equal(first.shown, true);
        assert.deepEqual(first.sentMessages, [{ channel: 'docx:open-path-request', payload: '/tmp/b.vdocx' }]);

        // 250ms 保护期内不误写盘
        first.bounds = { x: 10, y: 10, width: 640, height: 480 };
        first.emit('resize');
        await new Promise((r) => setTimeout(r, 80));
        const boundsFile = path.join(dataRoot, 'Scriptorium', 'window-bounds.json');
        assert.equal(fs.existsSync(boundsFile), false);

        // 2. 等待跟踪激活后，调整尺寸与位置应持久化，关闭后解绑 nativeTheme 监听器
        await new Promise((r) => setTimeout(r, 230));
        first.bounds = { x: 220, y: 95, width: 1320, height: 860 };
        first.emit('resize');
        await new Promise((r) => setTimeout(r, 320));
        first.emit('closed');
        assert.equal(nativeTheme.listenerCount('updated'), 0);

        const second = await docxHandlers.openDocxWindow();
        assert.deepEqual(
            [second.options.x, second.options.y, second.options.width, second.options.height],
            [220, 95, 1320, 860]
        );
        assert.equal(second.options.backgroundColor, '#171A1D');
        assert.deepEqual(second.loadedFiles[0].loadOptions, { query: { theme: 'dark' } });

        // 3. 关闭时记录最大化状态并在下次 ready-to-show 时恢复
        second.emit('ready-to-show');
        await new Promise((r) => setTimeout(r, 290));
        second.bounds = { x: 260, y: 120, width: 1280, height: 800 };
        second.maximized = true;
        second.emit('close');
        second.emit('closed');

        const third = await docxHandlers.openDocxWindow();
        assert.deepEqual(
            [third.options.x, third.options.y, third.options.width, third.options.height],
            [260, 120, 1280, 800]
        );
        third.emit('ready-to-show');
        assert.equal(third.maximized, true);
        third.emit('closed');
    } finally {
        fs.rmSync(dataRoot, { recursive: true, force: true });
    }
});

test('openDocxWindow cleans up window state and theme listeners when loadFile rejects', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scriptorium-load-fail-'));
    const nativeTheme = new EventEmitter();
    nativeTheme.shouldUseDarkColors = false;

    class FailingWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.destroyed = false;
            this.webContents = new EventEmitter();
            this.webContents.send = () => {};
            this.webContents.isDestroyed = () => false;
        }
        async loadFile() {
            throw new Error('boom load failed');
        }
        isDestroyed() { return this.destroyed; }
        destroy() {
            this.destroyed = true;
            this.emit('closed');
        }
    }

    try {
        const docxHandlers = loadDocxHandlersWithMockElectron({
            ipcMain: { on() {}, handle() {}, removeHandler() {} },
            BrowserWindow: FailingWindow,
            app: { getAppPath: () => projectRoot },
            dialog: {},
            nativeTheme,
            screen: { getAllDisplays: () => [{ workArea: primary }] },
        });
        docxHandlers.initialize({
            mainWindow: null,
            openChildWindows: [],
            projectRoot,
            appDataRoot: dataRoot,
        });

        await assert.rejects(() => docxHandlers.openDocxWindow(), /boom load failed/);
        assert.equal(docxHandlers.getDocxWindow(), null);
        assert.equal(nativeTheme.listenerCount('updated'), 0);
    } finally {
        fs.rmSync(dataRoot, { recursive: true, force: true });
    }
});
