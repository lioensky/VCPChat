'use strict';

if (require('./helpers/electron-test-entry.cjs').runFromNode(__filename)) return;

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain, nativeTheme } = require('electron');

const projectRoot = path.resolve(__dirname, '..');
const docxHandlers = require('../modules/ipc/docxHandlers.js');

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scriptorium-appearance-'));
    const scriptoriumDir = path.join(dataRoot, 'Scriptorium');
    fs.mkdirSync(scriptoriumDir, { recursive: true });
    const prefFilePath = path.join(scriptoriumDir, 'preferences.json');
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

    // 0. 默认未改动时 preferences.json 不自动生成；写入已有 preferences.json 后再启动可静默复用
    const freshWin = await docxHandlers.openDocxWindow();
    try {
        const freshDeadline = Date.now() + 6000;
        while (Date.now() < freshDeadline) {
            const ready = await freshWin.webContents.executeJavaScript(
                `(document.getElementById('font-status')?.textContent || '').includes('可用')`
            ).catch(() => false);
            if (ready) break;
            await delay(100);
        }
        await delay(150);
        assert.equal(
            fs.existsSync(prefFilePath),
            false,
            'Fresh boot should NOT create preferences.json automatically'
        );
        freshWin.close();
        await delay(150);
    } finally {
        if (!freshWin.isDestroyed()) freshWin.destroy();
    }

    fs.writeFileSync(
        prefFilePath,
        JSON.stringify({
            settings: {
                trustNetworkFonts: true,
                fsToolbar: 11,
                fontUi: 'sans-serif',
            },
        }, null, 2),
        'utf8'
    );

    const parentWin = await docxHandlers.openDocxWindow();
    parentWin.webContents.on('console-message', (...args) => {
        console.log('[ParentConsole]', ...args);
    });

    try {
        // 等待 shell.initialize() 及 preferences.json / 系统字体初始化完成
        const bootDeadline = Date.now() + 6000;
        while (Date.now() < bootDeadline) {
            const ready = await parentWin.webContents.executeJavaScript(`(() => {
                const fontText = document.getElementById('font-status')?.textContent || '';
                const uiVal = document.getElementById('setting-font-ui')?.value || '';
                return fontText.includes('可用') && uiVal === 'sans-serif';
            })()`).catch(() => false);
            if (ready) break;
            await delay(100);
        }

        // 1. 默认字号基准、52px 顶栏、18px 图标、内置设置浮窗存在且默认隐藏、面板高亮开关正常
        const initial = await parentWin.webContents.executeJavaScript(`(() => {
            const deckBtn = document.querySelector('.deck-button');
            const deckSvg = deckBtn.querySelector('svg');
            const titlebar = document.querySelector('.scriptorium-titlebar');
            const welcomeDesc = document.querySelector('.welcome-description');
            const settingsDialog = document.getElementById('settings-dialog');
            const outlineBtn = document.getElementById('outline-toggle-btn');
            const lineageBtn = document.getElementById('lineage-toggle-btn');
            outlineBtn.click();
            lineageBtn.click();
            const collapsed = {
                outlineActive: outlineBtn.classList.contains('active'),
                outlinePressed: outlineBtn.getAttribute('aria-pressed'),
                lineageActive: lineageBtn.classList.contains('active'),
                lineagePressed: lineageBtn.getAttribute('aria-pressed'),
            };
            outlineBtn.click();
            lineageBtn.click();
            return {
                hasSettingsDialog: Boolean(settingsDialog),
                settingsHiddenInitially: Boolean(settingsDialog?.hidden),
                settingsBackdrop: settingsDialog ? getComputedStyle(settingsDialog).backdropFilter : '',
                settingsZ: settingsDialog ? Number(getComputedStyle(settingsDialog).zIndex) : 0,
                modalBackdropZ: Number(getComputedStyle(document.querySelector('.dialog-backdrop')).zIndex),
                titlebarHeight: titlebar.getBoundingClientRect().height,
                svgWidth: deckSvg.getBoundingClientRect().width,
                welcomeReadingSize: parseFloat(getComputedStyle(welcomeDesc).fontSize),
                fontOptionCountInDom: document.getElementById('font-family-select')?.options?.length || 0,
                collapsed,
                restoredOutlineActive: outlineBtn.classList.contains('active'),
            };
        })()`);

        assert.equal(initial.hasSettingsDialog, true);
        assert.equal(initial.settingsHiddenInitially, true);
        assert.ok(!initial.settingsBackdrop || initial.settingsBackdrop === 'none');
        assert.ok(initial.settingsZ > 220 && initial.settingsZ < initial.modalBackdropZ, 'Non-modal settings must sit above start-menu yet below modal backdrop');
        assert.equal(initial.titlebarHeight, 52);
        assert.equal(initial.svgWidth, 18);
        assert.equal(initial.welcomeReadingSize, 14);
        assert.ok(initial.fontOptionCountInDom <= 5, 'Should not bloat DOM with thousands of <option> elements');
        assert.equal(initial.collapsed.outlineActive, false);
        assert.equal(initial.collapsed.outlinePressed, 'false');
        assert.equal(initial.collapsed.lineageActive, false);
        assert.equal(initial.collapsed.lineagePressed, 'false');
        assert.equal(initial.restoredOutlineActive, true);

        // 1b. 验证 preferences.json 启动加载及静默加载不误弹信任提示
        const prefBootCheck = await parentWin.webContents.executeJavaScript(`(() => {
            const toasts = [...document.querySelectorAll('#toast-region .toast')].map((n) => n.textContent);
            const trustToggle = document.getElementById('trust-network-fonts-toggle');
            return {
                presetCount: document.querySelectorAll('[data-font-preset]').length,
                trustLoadedFromFile: Boolean(trustToggle?.checked),
                startupToastCount: toasts.length,
                startupUiFont: document.documentElement.style.getPropertyValue('--scriptorium-ui'),
            };
        })()`);
        assert.equal(prefBootCheck.presetCount, 0);
        assert.equal(prefBootCheck.trustLoadedFromFile, true);
        assert.equal(prefBootCheck.startupToastCount, 0, 'Startup preferences sync should not fire network font toast');
        assert.ok(prefBootCheck.startupUiFont.includes('sans-serif'));

        // 2. 点击齿轮 Toggle 开关内置浮窗（不抢正文焦点）、拖拽并记住坐标、单步 -/+ 与 8 项字号调节
        const toggleCheck = await parentWin.webContents.executeJavaScript(`(() => {
            document.getElementById('welcome-new-btn').click();
            const searchInput = document.getElementById('library-search-input');
            if (searchInput) searchInput.focus();
            const activeBefore = document.activeElement?.id || '';
            const btn = document.getElementById('settings-btn');
            const dialog = document.getElementById('settings-dialog');
            btn.click();
            const open1 = !dialog.hidden;
            const activeAfterOpen = document.activeElement?.id || '';

            // 模拟拖拽头部并验证位置写入 localStorage 且关闭重开仍保留
            const handle = document.getElementById('settings-drag-handle');
            const rect = handle.getBoundingClientRect();
            const startX = rect.left + 20;
            const startY = rect.top + 10;
            handle.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: startX, clientY: startY, bubbles: true }));
            window.dispatchEvent(new MouseEvent('pointermove', { clientX: startX - 60, clientY: startY + 40, bubbles: true }));
            return { open1, activeBefore, activeAfterOpen, startX, startY };
        })()`);
        await delay(50);
        const dragPersistCheck = await parentWin.webContents.executeJavaScript(`(() => {
            window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
            const btn = document.getElementById('settings-btn');
            const dialog = document.getElementById('settings-dialog');
            const savedPos = JSON.parse(localStorage.getItem('scriptorium:settings-dialog-pos') || '{}');
            btn.click(); // close
            const open2 = !dialog.hidden;
            btn.click(); // reopen
            const open3 = !dialog.hidden;
            const restoredX = dialog.style.getPropertyValue('--settings-x');
            return { open2, open3, savedPos, restoredX };
        })()`);
        assert.equal(toggleCheck.open1, true);
        assert.equal(dragPersistCheck.open2, false);
        assert.equal(dragPersistCheck.open3, true);
        assert.equal(toggleCheck.activeAfterOpen, toggleCheck.activeBefore);
        assert.ok(dragPersistCheck.savedPos.x < 0, `Expected negative x drag offset, got ${JSON.stringify(dragPersistCheck.savedPos)}`);
        assert.equal(dragPersistCheck.restoredX, `${dragPersistCheck.savedPos.x}px`);

        // 在内置设置面板调节 8 项字号 + 步进按钮 + reduceBlur 开关（含 light-theme 检验）
        await parentWin.webContents.executeJavaScript(`(() => {
            const setSlider = (id, val) => {
                const el = document.getElementById(id);
                el.value = String(val);
                el.dispatchEvent(new Event('change', { bubbles: true }));
            };
            setSlider('setting-fs-toolbar', 15);
            document.querySelector('[data-setting-step="fsToolbar"][data-delta="1"]').click(); // -> 16
            setSlider('setting-fs-sidebar', 18);
            setSlider('setting-fs-inspector', 17);
            setSlider('setting-fs-popup', 16);
            setSlider('setting-fs-micro', 14);
            setSlider('setting-fs-reading', 22);
            setSlider('setting-fs-code', 20);
            setSlider('setting-fs-heading', 28);
            document.getElementById('reduce-blur-toggle').click();
            document.body.classList.add('light-theme');
        })()`);
        await delay(250);

        // 切至窄窗 980px 检验：自绘下拉触发器不溢出、outline-item-title 跟随 fsSidebar、light-theme 下 reduceBlur 保持浅底不变黑
        parentWin.setSize(980, 740);
        await delay(220);

        const afterUpdate = await parentWin.webContents.executeJavaScript(`(() => {
            const deckBtn = document.querySelector('.deck-button');
            const deckSvg = deckBtn.querySelector('svg');
            const titlebar = document.querySelector('.scriptorium-titlebar');
            const welcomeDesc = document.querySelector('.welcome-description');
            const outlineEmptyText = document.querySelector('#outline-empty p');
            const outlineItemTitle = document.querySelector('.outline-item-title');
            const lineageKicker = document.querySelector('.lineage-panel .lineage-kicker');
            const lineageHeading = document.querySelector('.lineage-panel h2');
            const settingsDialog = document.getElementById('settings-dialog');
            const blockShell = document.querySelector('.block-type-shell').getBoundingClientRect();
            const blockTrigger = document.querySelector('[data-dropdown-for="block-type-select"] .scriptorium-dropdown-trigger').getBoundingClientRect();
            const fontShell = document.querySelector('.font-shell').getBoundingClientRect();
            const fontTriggerEl = document.querySelector('[data-dropdown-for="font-family-select"] .scriptorium-dropdown-trigger');
            const fontTrigger = fontTriggerEl.getBoundingClientRect();
            const lineHeightSvg = document.querySelector('.line-height-shell svg')?.getBoundingClientRect();
            const deck = document.querySelector('.command-deck');
            const securityBtn = document.getElementById('security-review-toggle');
            const securityRect = securityBtn.getBoundingClientRect();
            const statusRect = document.querySelector('.document-statusbar').getBoundingClientRect();
            const overflowed = [...deck.querySelectorAll('button, label')]
                .map((el) => ({ id: el.id || el.className, r: el.getBoundingClientRect() }))
                .filter((x) => x.r.width > 0 && x.r.right > window.innerWidth + 1);
            const findPanel = document.getElementById('find-panel');
            findPanel.hidden = false;
            const findRect = findPanel.getBoundingClientRect();
            return {
                titlebarHeight: titlebar.getBoundingClientRect().height,
                svgWidth: deckSvg.getBoundingClientRect().width,
                deckBtnFontSize: parseFloat(getComputedStyle(deckBtn).fontSize),
                fontTriggerFontSize: parseFloat(getComputedStyle(fontTriggerEl).fontSize),
                lineHeightSvgWidth: lineHeightSvg ? Math.round(lineHeightSvg.width) : 0,
                welcomeReadingSize: parseFloat(getComputedStyle(welcomeDesc).fontSize),
                sidebarTextSize: parseFloat(getComputedStyle(outlineEmptyText).fontSize),
                outlineTitleSize: outlineItemTitle ? parseFloat(getComputedStyle(outlineItemTitle).fontSize) : 0,
                microKickerSize: parseFloat(getComputedStyle(lineageKicker).fontSize),
                headingSize: parseFloat(getComputedStyle(lineageHeading).fontSize),
                settingsPopupSize: parseFloat(getComputedStyle(settingsDialog).fontSize),
                reduceBlurAttr: document.body.dataset.scriptoriumReduceBlur,
                titlebarBackdrop: getComputedStyle(titlebar).backdropFilter,
                titlebarBg: getComputedStyle(titlebar).backgroundColor,
                blockOverflow: blockTrigger.right - blockShell.right,
                fontOverflow: fontTrigger.right - fontShell.right,
                overflowed,
                deckHeight: deck.getBoundingClientRect().height,
                deckBottom: deck.getBoundingClientRect().bottom,
                findTop: findRect.top,
                securityWidth: securityRect.width,
                securityHeight: securityRect.height,
                securityBottom: securityRect.bottom,
                statusBottom: statusRect.bottom,
                viewportHeight: window.innerHeight,
                securityDisplay: getComputedStyle(securityBtn).display,
            };
        })()`);

        assert.equal(afterUpdate.titlebarHeight, 52);
        assert.equal(afterUpdate.svgWidth, 18);
        assert.equal(afterUpdate.deckBtnFontSize, 16);
        assert.equal(afterUpdate.fontTriggerFontSize, 16);
        assert.equal(afterUpdate.lineHeightSvgWidth, 15);
        assert.equal(afterUpdate.welcomeReadingSize, 22);
        assert.equal(afterUpdate.settingsPopupSize, 16);
        assert.ok(afterUpdate.sidebarTextSize >= 16);
        if (afterUpdate.outlineTitleSize) {
            assert.equal(afterUpdate.outlineTitleSize, 18);
        }
        assert.ok(afterUpdate.microKickerSize >= 14);
        assert.ok(afterUpdate.headingSize >= 24);
        assert.equal(afterUpdate.reduceBlurAttr, 'true');
        assert.ok(!afterUpdate.titlebarBackdrop || afterUpdate.titlebarBackdrop === 'none');
        assert.ok(afterUpdate.blockOverflow <= 1);
        assert.ok(afterUpdate.fontOverflow <= 1);
        assert.deepEqual(afterUpdate.overflowed, []);
        assert.ok(afterUpdate.deckHeight > 70);
        assert.ok(afterUpdate.findTop >= afterUpdate.deckBottom);
        assert.equal(afterUpdate.securityDisplay, 'flex');
        assert.ok(afterUpdate.securityWidth > 40, `security-review-toggle squashed to ${afterUpdate.securityWidth}px`);
        assert.ok(afterUpdate.securityBottom <= afterUpdate.statusBottom + 1, 'security-review-toggle overflows bottom statusbar');
        assert.ok(afterUpdate.statusBottom <= afterUpdate.viewportHeight + 1, 'statusbar overflows viewport');

        // 3. 验证 2,440 字体自绘搜索框、在 .vdocx 中选区并搜选字体真正写入正文、禁用同步、以及单层 Escape 逐级关闭
        parentWin.focus();
        await delay(100);
        const fontSearchAndApply = await parentWin.webContents.executeJavaScript(`(async () => {
            const shadow = document.getElementById('page-stream')?.shadowRoot;
            const blocks = [...(shadow?.querySelectorAll('[data-vdoc-edit-key]') || [])];
            const para = blocks.find((b) => !/^#/.test(b.textContent || '')) || blocks[0];
            if (!para) return { skipped: true };
            para.click();
            await new Promise((r) => setTimeout(r, 80));
            const editable = shadow.querySelector('[data-vdoc-flow-source-editor="true"]');
            if (editable) {
                editable.focus();
                const textNode = [...editable.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.nodeValue?.trim()) || editable.firstChild;
                if (textNode) {
                    const range = document.createRange();
                    range.selectNodeContents(textNode);
                    const sel = shadow.getSelection ? shadow.getSelection() : window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                    document.dispatchEvent(new Event('selectionchange'));
                    editable.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                }
            }
            await new Promise((r) => setTimeout(r, 80));

            const fontWrapper = document.querySelector('[data-dropdown-for="font-family-select"]');
            const fontTrigger = fontWrapper.querySelector('.scriptorium-dropdown-trigger');
            const enabledWhenSelected = !fontTrigger.disabled;
            fontTrigger.click();
            const menu = fontWrapper.querySelector('.scriptorium-dropdown-menu');
            const renderedBeforeSearch = menu.querySelectorAll('.scriptorium-dropdown-option').length;
            const search = menu.querySelector('.scriptorium-dropdown-search');
            search.focus();
            search.value = 'serif';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            const firstOpt = menu.querySelector('.scriptorium-dropdown-option');
            const chosen = firstOpt?.dataset?.value || '';
            if (firstOpt) firstOpt.click();
            await new Promise((r) => setTimeout(r, 140));

            const appliedDisabledSynced = fontTrigger.disabled === document.getElementById('font-family-select').disabled;

            // 使用永远可用的结构块下拉验证单层 Escape：先关闭展开的下拉，再关闭设置浮窗
            const blockWrapper = document.querySelector('[data-dropdown-for="block-type-select"]');
            const blockTrigger = blockWrapper.querySelector('.scriptorium-dropdown-trigger');
            const blockMenu = blockWrapper.querySelector('.scriptorium-dropdown-menu');
            blockTrigger.click();
            const openBeforeEsc = !blockMenu.hidden;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            const dropdownClosedByEsc1 = blockMenu.hidden;
            const settingsStillOpenAfterEsc1 = !document.getElementById('settings-dialog').hidden;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            const settingsClosedByEsc2 = document.getElementById('settings-dialog').hidden;

            const sourceText = window.ScriptoriumAgent?.common?.getSource?.({
                sourceKind: 'markdown-hybrid',
                startLine: 1,
                endLine: 40,
            })?.source || '';

            return {
                skipped: false,
                enabledWhenSelected,
                renderedBeforeSearch,
                chosen,
                appliedDisabledSynced,
                sourceHasFontStyle: chosen ? sourceText.includes(chosen) : true,
                sourceTextPreview: sourceText.slice(0, 300),
                openBeforeEsc,
                dropdownClosedByEsc1,
                settingsStillOpenAfterEsc1,
                settingsClosedByEsc2,
            };
        })()`);

        assert.equal(fontSearchAndApply.skipped, false, 'Flow paragraph was not activated');
        assert.equal(fontSearchAndApply.enabledWhenSelected, true, 'fontTrigger stayed disabled even after selecting text');
        assert.ok(fontSearchAndApply.renderedBeforeSearch <= 80);
        assert.equal(fontSearchAndApply.appliedDisabledSynced, true);
        assert.equal(
            fontSearchAndApply.sourceHasFontStyle,
            true,
            `Font "${fontSearchAndApply.chosen}" not in source: ${fontSearchAndApply.sourceTextPreview}`
        );
        assert.equal(fontSearchAndApply.openBeforeEsc, true);
        assert.equal(fontSearchAndApply.dropdownClosedByEsc1, true);
        assert.equal(fontSearchAndApply.settingsStillOpenAfterEsc1, true);
        assert.equal(fontSearchAndApply.settingsClosedByEsc2, true);

        // 3b. 验证右键菜单内的 #selection-font-family 搜索不误关 #text-context-menu 并能应用字体
        const contextFontCheck = await parentWin.webContents.executeJavaScript(`(async () => {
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
            editable.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 220 }));
            await new Promise((r) => setTimeout(r, 60));

            const ctxMenu = document.getElementById('text-context-menu');
            const selWrap = document.querySelector('[data-dropdown-for="selection-font-family"]');
            const selTrigger = selWrap.querySelector('.scriptorium-dropdown-trigger');
            const selMenu = selWrap.querySelector('.scriptorium-dropdown-menu');
            const ctxOpened = Boolean(ctxMenu && !ctxMenu.hidden);
            selTrigger.click();
            const selSearch = selMenu.querySelector('.scriptorium-dropdown-search');
            selSearch.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            selSearch.focus();
            const ctxStillOpenOnSearchClick = !ctxMenu.hidden;
            selSearch.value = 'sans';
            selSearch.dispatchEvent(new Event('input', { bubbles: true }));
            const opt = selMenu.querySelector('.scriptorium-dropdown-option');
            const picked = opt?.dataset?.value || '';
            opt?.click();
            await new Promise((r) => setTimeout(r, 120));
            const srcAfter = window.ScriptoriumAgent?.common?.getSource?.({
                sourceKind: 'markdown-hybrid',
                startLine: 1,
                endLine: 40,
            })?.source || '';
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return {
                ctxOpened,
                ctxStillOpenOnSearchClick,
                picked,
                appliedInCtx: picked ? srcAfter.includes(picked) : true,
            };
        })()`);
        assert.equal(contextFontCheck.ctxOpened, true);
        assert.equal(contextFontCheck.ctxStillOpenOnSearchClick, true);
        assert.equal(contextFontCheck.appliedInCtx, true);

        // 4. 双语选字模式（主字体 + 追加回退）、恢复官方默认字体按钮、单边引号防爆破、CodeMirror 刷新及 preferences.json 持久化
        const codeAndReset = await parentWin.webContents.executeJavaScript(`(async () => {
            document.getElementById('settings-btn').click();
            const pickBtn = document.querySelector('[data-pick-font-for="fontUi"]');
            pickBtn.scrollIntoView({ block: 'nearest' });
            pickBtn.click();
            const pickerEl = document.getElementById('settings-font-picker');
            const pickerOpen = !pickerEl.hidden;
            const pickerRect = pickerEl.getBoundingClientRect();
            const pickerInViewport =
                pickerRect.left >= 0
                && pickerRect.top >= 0
                && pickerRect.right <= window.innerWidth
                && pickerRect.bottom <= window.innerHeight;

            // 模拟双语选字：先按设为主字体(primary)选第 1 个字体，再点开按追加回退(append)选第 2 个字体
            const firstPickedBtn = pickerEl.querySelector('.scriptorium-dropdown-option');
            const firstPickedName = firstPickedBtn?.textContent || '';
            firstPickedBtn?.click();
            pickBtn.click();
            pickerEl.querySelector('[data-pick-mode="append"]').click();
            const optsAfterReopen = [...pickerEl.querySelectorAll('.scriptorium-dropdown-option')];
            const secondPickedBtn = optsAfterReopen[1] || optsAfterReopen[0];
            const secondPickedName = secondPickedBtn?.textContent || '';
            secondPickedBtn?.click();
            const composedStack = document.getElementById('setting-font-ui').value;

            // 再打开一次确认 Escape 单层优先关闭选字弹层而不关设置浮窗
            pickBtn.click();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            const pickerClosedByEsc = pickerEl.hidden;
            const settingsStillOpen = !document.getElementById('settings-dialog').hidden;

            // 单独验证「恢复官方默认」字体按钮：只清空字体输入框，不重置字号
            document.getElementById('settings-reset-fonts-btn').click();
            const clearedFontUiOnly = document.getElementById('setting-font-ui').value;
            const toolbarKeptAfterFontReset = document.getElementById('setting-fs-toolbar').value;

            // 填写跨平台通用字体验证 UI 与 CodeMirror 刷新
            const monoInput = document.getElementById('setting-font-mono');
            monoInput.value = '"Cascadia Code", monospace';
            monoInput.dispatchEvent(new Event('change', { bubbles: true }));
            const uiInput = document.getElementById('setting-font-ui');
            uiInput.value = '"Segoe UI", "Noto Sans CJK SC", sans-serif';
            uiInput.dispatchEvent(new Event('change', { bubbles: true }));
            document.getElementById('html-mode-btn').click();
            await new Promise((r) => setTimeout(r, 100));
            const cm = document.querySelector('.source-editor-shell .CodeMirror');
            const cmFs = cm ? parseFloat(getComputedStyle(cm).fontSize) : 0;
            const cmFamily = cm ? getComputedStyle(cm).fontFamily : '';
            const deckBtnFamily = getComputedStyle(document.querySelector('.deck-button')).fontFamily;
            const outlineH2 = document.querySelector('.outline-panel h2');
            const outlineH2Fs = outlineH2 ? parseFloat(getComputedStyle(outlineH2).fontSize) : 0;

            // 验证单边损坏引号输入不会破坏 CSS font 简写导致字号退化
            uiInput.value = '"BrokenQuoteFont';
            uiInput.dispatchEvent(new Event('change', { bubbles: true }));
            const safeUiFontSize = parseFloat(getComputedStyle(document.querySelector('.deck-button')).fontSize);

            document.getElementById('settings-reset-appearance-btn').click();
            await new Promise((r) => setTimeout(r, 150));
            return {
                pickerOpen,
                pickerInViewport,
                firstPickedName,
                secondPickedName,
                composedStack,
                pickerClosedByEsc,
                settingsStillOpen,
                clearedFontUiOnly,
                toolbarKeptAfterFontReset,
                cmFs,
                cmFamily,
                deckBtnFamily,
                outlineH2Fs,
                safeUiFontSize,
                resetToolbarFs: parseFloat(getComputedStyle(document.querySelector('.deck-button')).fontSize),
                resetReadingFs: parseFloat(getComputedStyle(document.querySelector('.welcome-description')).fontSize),
                resetPopupFs: parseFloat(getComputedStyle(document.getElementById('settings-dialog')).fontSize),
                resetReduceBlur: document.body.dataset.scriptoriumReduceBlur,
                resetFontUiProp: document.documentElement.style.getPropertyValue('--scriptorium-ui'),
                resetTrustStillTrue: document.getElementById('trust-network-fonts-toggle').checked,
            };
        })()`);

        assert.equal(codeAndReset.pickerOpen, true);
        assert.equal(codeAndReset.pickerInViewport, true, 'Font picker flew outside viewport');
        if (codeAndReset.firstPickedName && codeAndReset.secondPickedName) {
            assert.ok(codeAndReset.composedStack.includes(codeAndReset.firstPickedName));
            assert.ok(codeAndReset.composedStack.includes(codeAndReset.secondPickedName));
        }
        assert.equal(codeAndReset.pickerClosedByEsc, true);
        assert.equal(codeAndReset.settingsStillOpen, true);
        assert.equal(codeAndReset.clearedFontUiOnly, '');
        assert.equal(codeAndReset.toolbarKeptAfterFontReset, '16');
        assert.equal(codeAndReset.cmFs, 20);
        assert.ok(codeAndReset.cmFamily.includes('Cascadia Code') || codeAndReset.cmFamily.includes('monospace'));
        assert.ok(codeAndReset.deckBtnFamily.includes('Segoe UI') || codeAndReset.deckBtnFamily.includes('Noto Sans CJK SC'));
        assert.equal(codeAndReset.outlineH2Fs, 32);
        assert.equal(codeAndReset.safeUiFontSize, 16);
        assert.equal(codeAndReset.resetToolbarFs, 11);
        assert.equal(codeAndReset.resetReadingFs, 14);
        assert.equal(codeAndReset.resetPopupFs, 12);
        assert.equal(codeAndReset.resetReduceBlur, 'false');
        assert.equal(codeAndReset.resetFontUiProp, '');
        assert.equal(codeAndReset.resetTrustStillTrue, true);

        // 验证磁盘 preferences.json 被同步写回
        await delay(120);
        const savedPrefFile = JSON.parse(fs.readFileSync(prefFilePath, 'utf8'));
        assert.equal(savedPrefFile.settings.fsToolbar, 11);
        assert.equal(savedPrefFile.settings.trustNetworkFonts, true);

        parentWin.close();
        await delay(150);
        console.log('scriptorium appearance built-in electron test passed');
    } finally {
        if (!parentWin.isDestroyed()) parentWin.destroy();
        fs.rmSync(dataRoot, { recursive: true, force: true });
    }
}

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
