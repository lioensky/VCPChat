'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(REPO_ROOT, 'PluginManagerModules', 'plugin-manager.html');
const CSS_PATH = path.join(REPO_ROOT, 'PluginManagerModules', 'plugin-manager.css');
const JS_PATH = path.join(REPO_ROOT, 'PluginManagerModules', 'plugin-manager.js');
const { installPinButton } = require('../preloads/behaviors/pinButton');

test('plugin-manager titlebar places drag container before no-drag controls and removes .shell::before drag overlay', () => {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const dom = new JSDOM(html);
    const { document } = dom.window;

    const titlebar = document.querySelector('.window-titlebar');
    const controls = document.querySelector('.window-controls');
    const shell = document.querySelector('.shell');

    assert.ok(titlebar, '.window-titlebar container must exist');
    assert.ok(controls, '.window-controls container must exist');
    assert.ok(shell, '.shell container must exist');
    assert.equal(controls.parentElement, titlebar, '.window-controls must be a descendant of .window-titlebar so no-drag follows drag in Blink LayoutTree order');
    assert.equal(
        Boolean(titlebar.compareDocumentPosition(shell) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
        true,
        '.window-titlebar must precede .shell in document order'
    );

    assert.equal(/\.shell::before\s*\{/.test(css), false, '.shell::before full-width drag strip must be retired');
    assert.match(css, /\.window-titlebar\s*\{[^}]*-webkit-app-region:\s*drag\s*;/s);
    assert.match(css, /\.window-controls\s*\{[^}]*-webkit-app-region:\s*no-drag\s*;/s);
    assert.match(css, /\.window-btn\s*\{[^}]*-webkit-app-region:\s*no-drag\s*;/s);
    assert.match(css, /html\[data-vcp-embedded-app="true"\]\s+\.window-titlebar/);
});

test('plugin-manager window buttons and universal pin button dispatch IPC actions and sync maximize/restore state', async () => {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const scriptSource = fs.readFileSync(JS_PATH, 'utf8');
    const dom = new JSDOM(html, {
        url: 'file:///D:/VCP/VCPChat/PluginManagerModules/plugin-manager.html',
        pretendToBeVisual: true,
        runScripts: 'outside-only',
    });

    const calls = [];
    let onMaximizedCb = null;
    let onUnmaximizedCb = null;
    let onPinnedCb = null;
    let pinned = false;

    const utilityAPI = {
        minimizeWindow: () => calls.push('minimize'),
        maximizeWindow: () => calls.push('maximize'),
        unmaximizeWindow: () => calls.push('unmaximize'),
        closeWindow: () => calls.push('close'),
        onWindowMaximized: (cb) => {
            onMaximizedCb = cb;
            return () => { onMaximizedCb = null; };
        },
        onWindowUnmaximized: (cb) => {
            onUnmaximizedCb = cb;
            return () => { onUnmaximizedCb = null; };
        },
        togglePinWindow: async () => {
            pinned = !pinned;
            calls.push(`pin:${pinned}`);
            onPinnedCb?.(pinned);
            return pinned;
        },
        isWindowPinned: async () => pinned,
        onWindowPinnedChanged: (cb) => {
            onPinnedCb = cb;
            return () => { onPinnedCb = null; };
        },
        loadSettings: async () => ({ currentThemeMode: 'dark', enableDistributedServer: false }),
        onThemeUpdated: () => () => {},
        pluginManagerListPlugins: async () => ({ success: true, plugins: [] }),
    };

    dom.window.utilityAPI = utilityAPI;
    dom.window.electronAPI = utilityAPI;

    const context = dom.getInternalVMContext();
    vm.runInContext(scriptSource, context, { filename: JS_PATH });
    await new Promise((r) => setTimeout(r, 15));
    if (dom.window.document.readyState === 'loading') {
        dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded', { bubbles: true }));
    }

    // Mount universal pin button via shared utility behavior inside the same DOM context
    global.window = dom.window;
    global.document = dom.window.document;
    global.requestAnimationFrame = (fn) => { fn(); return 1; };
    global.cancelAnimationFrame = () => {};
    global.MutationObserver = dom.window.MutationObserver;
    global.URLSearchParams = dom.window.URLSearchParams;
    try {
        installPinButton({}, utilityAPI);
        await new Promise((r) => setTimeout(r, 20));

        const pinBtn = dom.window.document.querySelector('.vcp-universal-pin-btn');
        const minBtn = dom.window.document.getElementById('minimize-btn');
        const maxBtn = dom.window.document.getElementById('maximize-btn');
        const closeBtn = dom.window.document.getElementById('close-btn');

        if (process.platform === 'win32') {
            assert.ok(pinBtn, 'universal pin button must mount into .window-controls on win32');
            assert.equal(pinBtn.parentElement, dom.window.document.querySelector('.window-controls'));
            assert.equal(pinBtn.nextElementSibling, minBtn, 'pin button must precede minimize button');
            pinBtn.click();
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(pinBtn.classList.contains('is-pinned'), true);
        }

        minBtn.click();
        maxBtn.click();
        assert.ok(onMaximizedCb, 'onWindowMaximized listener must be registered');
        onMaximizedCb();
        assert.equal(maxBtn.title, '向下还原');
        assert.equal(maxBtn.dataset.maximized, 'true');

        maxBtn.click();
        assert.ok(onUnmaximizedCb, 'onWindowUnmaximized listener must be registered');
        onUnmaximizedCb();
        assert.equal(maxBtn.title, '最大化');
        assert.equal(maxBtn.dataset.maximized, 'false');

        closeBtn.click();
    } finally {
        delete global.window;
        delete global.document;
        delete global.requestAnimationFrame;
        delete global.cancelAnimationFrame;
        delete global.MutationObserver;
        delete global.URLSearchParams;
    }

    const expected = process.platform === 'win32'
        ? ['pin:true', 'minimize', 'maximize', 'unmaximize', 'close']
        : ['minimize', 'maximize', 'unmaximize', 'close'];
    assert.deepEqual(calls, expected);
});
