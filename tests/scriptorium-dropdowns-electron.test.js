'use strict';

if (require('./helpers/electron-test-entry.cjs').runFromNode(__filename)) return;

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain, nativeTheme } = require('electron');

const projectRoot = path.resolve(__dirname, '..');
const docxHandlers = require(path.join(projectRoot, 'modules/ipc/docxHandlers.js'));

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scriptorium-dropdowns-'));
    app.getAppPath = () => projectRoot;
    await app.whenReady();

    ipcMain.handle('get-current-theme', () =>
        nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    );
    ipcMain.handle('load-agents-list', () => []);
    ipcMain.handle('load-user-avatar', () => null);
    ipcMain.handle('load-agent-avatar', () => null);
    ipcMain.on('window-lifecycle:ready', () => {});
    ipcMain.on('minimize-window', () => {});
    ipcMain.on('maximize-window', () => {});
    ipcMain.on('unmaximize-window', () => {});
    ipcMain.on('close-window', (event) => {
        const { BrowserWindow } = require('electron');
        BrowserWindow.fromWebContents(event.sender)?.close();
    });

    docxHandlers.initialize({
        mainWindow: null,
        openChildWindows: [],
        projectRoot,
        appDataRoot: dataRoot,
    });

    const win = await docxHandlers.openDocxWindow();
    try {
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
            const ready = await win.webContents.executeJavaScript(
                `(document.getElementById('font-status')?.textContent || '').includes('可用')`
            ).catch(() => false);
            if (ready) break;
            await delay(100);
        }

        win.focus();
        await delay(400);

        const result = await win.webContents.executeJavaScript(`(async () => {
            document.getElementById('welcome-new-btn').click();
            for (let i = 0; i < 30; i += 1) {
                const s = document.getElementById('page-stream')?.shadowRoot;
                if (s?.querySelector('[data-vdoc-edit-key]')) break;
                await new Promise((r) => setTimeout(r, 80));
            }
            const fontOptionCountInDom = document.getElementById('font-family-select')?.options?.length || 0;

            const shadow = document.getElementById('page-stream')?.shadowRoot;
            const blocks = [...(shadow?.querySelectorAll('[data-vdoc-edit-key]') || [])];
            const para = blocks.find((b) => !/^#/.test(b.textContent || '')) || blocks[0];
            para.click();
            await new Promise((r) => setTimeout(r, 80));
            const editable = shadow.querySelector('[data-vdoc-flow-source-editor="true"]');
            editable.focus();
            const textNode = [...editable.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.nodeValue?.trim()) || editable.firstChild;
            const range = document.createRange();
            range.selectNodeContents(textNode);
            const sel = shadow.getSelection ? shadow.getSelection() : window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            editable.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            for (let i = 0; i < 20; i += 1) {
                if (!document.getElementById('font-family-select').disabled) break;
                await new Promise((r) => setTimeout(r, 50));
            }

            const fontWrap = document.querySelector('[data-dropdown-for="font-family-select"]');
            const fontTrigger = fontWrap.querySelector('.scriptorium-dropdown-trigger');
            const enabledOnSelect = !fontTrigger.disabled;
            fontTrigger.click();
            const menu = fontWrap.querySelector('.scriptorium-dropdown-menu');
            const renderedBeforeSearch = menu.querySelectorAll('.scriptorium-dropdown-option').length;
            const search = menu.querySelector('.scriptorium-dropdown-search');
            search.focus();
            search.value = 'serif';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            const firstOpt = menu.querySelector('.scriptorium-dropdown-option');
            const chosenToolbarFont = firstOpt?.dataset?.value || '';
            firstOpt?.click();
            await new Promise((r) => setTimeout(r, 120));

            // Test Escape closes open dropdown
            const blockWrap = document.querySelector('[data-dropdown-for="block-type-select"]');
            const blockTrigger = blockWrap.querySelector('.scriptorium-dropdown-trigger');
            const blockMenu = blockWrap.querySelector('.scriptorium-dropdown-menu');
            blockTrigger.click();
            const openBeforeEsc = !blockMenu.hidden;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            const closedByEsc = blockMenu.hidden;

            // Re-activate updated paragraph and test selection context menu searchable font picker does not close parent menu
            const blocks2 = [...(shadow?.querySelectorAll('[data-vdoc-edit-key]') || [])];
            const para2 = blocks2.find((b) => !/^#/.test(b.textContent || '')) || blocks2[0];
            para2.click();
            await new Promise((r) => setTimeout(r, 80));
            const editable2 = shadow.querySelector('[data-vdoc-flow-source-editor="true"]');
            editable2.focus();
            const textNode2 = [...editable2.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.nodeValue?.trim()) || editable2.firstChild;
            const range2 = document.createRange();
            range2.selectNodeContents(textNode2);
            const sel2 = shadow.getSelection ? shadow.getSelection() : window.getSelection();
            sel2.removeAllRanges();
            sel2.addRange(range2);
            document.dispatchEvent(new Event('selectionchange'));
            editable2.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 220 }));
            await new Promise((r) => setTimeout(r, 60));
            const ctxMenu = document.getElementById('text-context-menu');
            const selWrap = document.querySelector('[data-dropdown-for="selection-font-family"]');
            const selTrigger = selWrap.querySelector('.scriptorium-dropdown-trigger');
            const selMenu = selWrap.querySelector('.scriptorium-dropdown-menu');
            selTrigger.click();
            const selSearch = selMenu.querySelector('.scriptorium-dropdown-search');
            selSearch.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            selSearch.focus();
            const ctxStillOpen = !ctxMenu.hidden;
            selSearch.value = 'sans';
            selSearch.dispatchEvent(new Event('input', { bubbles: true }));
            const ctxOpt = selMenu.querySelector('.scriptorium-dropdown-option');
            const chosenCtxFont = ctxOpt?.dataset?.value || '';
            ctxOpt?.click();
            await new Promise((r) => setTimeout(r, 120));

            const src = window.ScriptoriumAgent?.common?.getSource?.({
                sourceKind: 'markdown-hybrid',
                startLine: 1,
                endLine: 40,
            })?.source || '';

            return {
                fontOptionCountInDom,
                enabledOnSelect,
                renderedBeforeSearch,
                chosenToolbarFont,
                toolbarFontApplied: chosenToolbarFont ? src.includes(chosenToolbarFont) : true,
                openBeforeEsc,
                closedByEsc,
                ctxStillOpen,
                chosenCtxFont,
                ctxFontApplied: chosenCtxFont ? src.includes(chosenCtxFont) : true,
            };
        })()`);

        assert.ok(result.fontOptionCountInDom <= 5);
        assert.equal(result.enabledOnSelect, true, JSON.stringify(result));
        assert.ok(result.renderedBeforeSearch <= 80);
        assert.equal(result.toolbarFontApplied, true);
        assert.equal(result.openBeforeEsc, true);
        assert.equal(result.closedByEsc, true);
        assert.equal(result.ctxStillOpen, true);
        assert.equal(result.ctxFontApplied, true);
        console.log('scriptorium dropdowns electron test passed');
    } finally {
        if (!win.isDestroyed()) win.destroy();
        fs.rmSync(dataRoot, { recursive: true, force: true });
    }
}

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
