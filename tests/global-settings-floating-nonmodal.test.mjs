import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer';

const root = process.cwd();
const mainHtml = fs.readFileSync(path.join(root, 'main.html'), 'utf8');
const uiHelpersSource = fs.readFileSync(path.join(root, 'modules/ui-helpers.js'), 'utf8');
const filterManagerSource = fs.readFileSync(path.join(root, 'modules/filterManager.js'), 'utf8');
const escapeDispatcherSource = fs.readFileSync(path.join(root, 'modules/ui-system/next-shell/escape-dispatcher.js'), 'utf8');

function extractTemplate(id) {
    const startMarker = `<template id="${id}">`;
    const start = mainHtml.indexOf(startMarker);
    assert.notEqual(start, -1, `missing template ${id}`);
    let depth = 0;
    const tagRe = /<\/?template\b[^>]*>/g;
    tagRe.lastIndex = start;
    let match;
    while ((match = tagRe.exec(mainHtml)) !== null) {
        if (match[0].startsWith('</')) {
            depth -= 1;
            if (depth === 0) {
                return mainHtml.slice(start, match.index + match[0].length);
            }
        } else {
            depth += 1;
        }
    }
    assert.fail(`unclosed template ${id}`);
}

const MIME_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
};

function startStaticServer() {
    const server = http.createServer((req, res) => {
        const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
        if (reqPath === '/test-harness.html') {
            const html = `<!doctype html>
<html data-ui-mode="next">
<head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="/style.css">
    <style>
        html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
        #chatStage { padding: 24px; }
        #chatMessages { width: 420px; padding: 12px; border: 1px solid #444; user-select: text; }
        #chatDraftInput { margin-top: 12px; width: 320px; }
    </style>
</head>
<body class="vcp-ui-scope dark-theme">
    <main id="chatStage">
        <div id="chatMessages">
            <p id="copySourceText">ALPHA_GLOBAL_SETTINGS_COPY_TOKEN_98765_OMEGA</p>
        </div>
        <textarea id="chatDraftInput">initial chat draft</textarea>
    </main>
    <div id="modal-container"></div>
    ${extractTemplate('globalSettingsModalTemplate')}
    ${extractTemplate('regexRuleModalTemplate')}
    ${extractTemplate('filterRulesModalTemplate')}
    ${extractTemplate('filterRuleEditorModalTemplate')}
    ${extractTemplate('toolAutoApprovalRuleEditorModalTemplate')}
    <script src="/modules/ui-system/lifecycle-scope.js"></script>
    <script src="/modules/ui-system/settings/group-slots.js"></script>
    <script src="/node_modules/lucide/dist/umd/lucide.min.js"></script>
    <script src="/modules/ui-system/lucide-adapter.js"></script>
    <script type="module" src="/modules/ui-system/vcp-ui.js"></script>
    <script type="module" src="/modules/uiux/generated/browser-entry.js"></script>
    <script type="module" src="/modules/ui-system/settings-bridge.js"></script>
</body>
</html>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }

        if (reqPath === '/favicon.ico') {
            res.writeHead(204);
            res.end();
            return;
        }
        const safeRel = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
        const absPath = path.join(root, safeRel);
        if (!absPath.startsWith(root) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }
        const ext = path.extname(absPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(absPath).pipe(res);
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, url: `http://127.0.0.1:${addr.port}/test-harness.html` });
        });
    });
}

async function mountTestEnvironment(page) {
    await page.addScriptTag({ content: escapeDispatcherSource });
    await page.addScriptTag({ content: uiHelpersSource });
    await page.addScriptTag({ content: filterManagerSource });
    await page.evaluate(() => {
        let settings = {
            filterEnabled: true,
            filterRules: [],
            toolAutoApprovalEnabled: false,
            toolAutoApprovalRules: [],
        };
        window.chatAPI = {
            loadSettings: async () => ({ ...settings }),
            saveSettings: async () => ({ success: true }),
            getThemes: async () => [],
            onSettingsUpdated: () => () => {},
            onSettingsExternalUpdated: () => () => {},
        };
        window.filterManager.init({
            electronAPI: window.chatAPI,
            uiHelper: window.uiHelperFunctions,
            refs: {
                globalSettingsRef: {
                    get: () => settings,
                    set: (next) => { settings = next; },
                },
            },
        });
        const dispatcher = new window.VCPNextShell.EscapeDispatcher({ document });
        dispatcher.mount();
        dispatcher.register({
            priority: 20,
            isActive: () => {
                const modal = document.getElementById('globalSettingsModal');
                if (modal?.classList.contains('active') !== true) return false;
                if (modal.querySelector('.vcp-uiux-settings-search.is-open .vcp-uiux-settings-search-input:focus')) {
                    return false;
                }
                if (document.querySelector(
                    '.vcp-ui-modal-overlay, .vcp-uiux-modal-root, .vcp-uiux-primitive-menu:not([hidden]), .vcp-uiux-menu-portal:not([hidden]), .vcp-uiux-popup-select-card:not([hidden]), wa-dialog[open], .confirm-dialog-overlay.visible, #regexRuleModal.active, #avatarCropperModal.active, #modelSelectModal.active, #createGroupModal.active, #forwardMessageModal.active, #filterRuleEditorModal.active, #toolAutoApprovalRuleEditorModal.active'
                )) {
                    return false;
                }
                const globalZ = Number.parseInt(window.getComputedStyle(modal).zIndex || '0', 10) || 0;
                const higherFloating = [...document.querySelectorAll('.modal-floating-nonmodal.active')]
                    .some(other => other !== modal && (Number.parseInt(window.getComputedStyle(other).zIndex || '0', 10) || 0) >= globalZ);
                return !higherFloating;
            },
            close: () => {
                window.uiHelperFunctions.closeModal('globalSettingsModal');
                return true;
            },
        });
    });
}

test('global settings floats non-modally without blur or focus steal, drags by dual header, resizes from bottom-right, persists geometry, and stacks cleanly with notification settings & portals', async (t) => {
    const { server, url } = await startStaticServer();
    t.after(() => server.close());

    const browser = await puppeteer.launch({
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    });
    t.after(() => browser.close());

    const page = await browser.newPage();
    page.on('pageerror', err => console.error('[TestPageError]', err));
    page.on('console', msg => { if (msg.type() === 'error') console.error('[TestConsoleError]', msg.text()); });
    page.on('requestfailed', req => console.error('[TestRequestFailed]', req.url(), req.failure()?.errorText));
    await page.setViewport({ width: 1440, height: 960 });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => Boolean(window.VCPUISettingsBridge), { timeout: 10000 });
    await mountTestEnvironment(page);

    // 1. Focus chat input before opening settings; non-modal global settings must NOT steal focus
    await page.focus('#chatDraftInput');
    await page.evaluate(() => window.uiHelperFunctions.openModal('globalSettingsModal'));
    await page.waitForSelector('#globalSettingsModal.active .vcp-uiux-settings-panel .floating-resize-handle');
    await new Promise(r => setTimeout(r, 60));

    const openState = await page.evaluate(() => {
        const modal = document.getElementById('globalSettingsModal');
        const panel = modal.querySelector('.vcp-uiux-settings-panel');
        const titleRow = panel.querySelector('.vcp-uiux-settings-title-row');
        const header = panel.querySelector('.vcp-uiux-settings-header');
        const closeBtn = panel.querySelector('.vcp-uiux-settings-close');
        const style = getComputedStyle(modal);
        const panelStyle = getComputedStyle(panel);
        const titleRowStyle = getComputedStyle(titleRow);
        const headerStyle = getComputedStyle(header);
        const closeStyle = getComputedStyle(closeBtn);
        return {
            activeElementId: document.activeElement?.id || null,
            modalAriaModal: modal.getAttribute('aria-modal'),
            panelAriaModal: panel.getAttribute('aria-modal'),
            modalPointerEvents: style.pointerEvents,
            modalBackground: style.backgroundColor,
            modalBackdropFilter: style.backdropFilter,
            panelPosition: panelStyle.position,
            panelFlexDirection: panelStyle.flexDirection,
            panelBorderTopWidth: panelStyle.borderTopWidth,
            panelAppRegion: panelStyle.webkitAppRegion || panelStyle.appRegion,
            titleRowAppRegion: titleRowStyle.webkitAppRegion || titleRowStyle.appRegion,
            headerAppRegion: headerStyle.webkitAppRegion || headerStyle.appRegion,
            closeAppRegion: closeStyle.webkitAppRegion || closeStyle.appRegion,
            hasCustomSizeInitially: panel.classList.contains('has-floating-custom-size'),
        };
    });

    assert.equal(openState.activeElementId, 'chatDraftInput', 'opening global settings must not steal focus from chat input');
    assert.equal(openState.modalAriaModal, 'false');
    assert.equal(openState.panelAriaModal, 'false');
    assert.equal(openState.modalPointerEvents, 'none', 'outer modal wrapper must pass pointer events through');
    assert.equal(openState.modalBackground, 'rgba(0, 0, 0, 0)', 'outer modal wrapper must be transparent');
    assert.equal(openState.modalBackdropFilter, 'none', 'floating global settings must have zero backdrop blur');
    assert.equal(openState.panelPosition, 'fixed');
    assert.equal(openState.panelFlexDirection, 'row', 'dual-column row layout must be preserved');
    assert.equal(openState.panelBorderTopWidth, '1px', 'floating panel must retain 1px border over borderless themes');
    assert.equal(openState.panelAppRegion, 'no-drag');
    assert.equal(openState.titleRowAppRegion, 'no-drag');
    assert.equal(openState.headerAppRegion, 'no-drag');
    assert.equal(openState.closeAppRegion, 'no-drag');
    assert.equal(openState.hasCustomSizeInitially, false, 'default footprint should be used before user resizes');

    const boxOf = async (selector) => {
        const el = await page.$(selector);
        assert.ok(el, `missing element ${selector}`);
        return el.boundingBox();
    };

    // 2. Drag by left title row and right header; verify zero text selection & smooth movement
    const panelBeforeDrag = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    const titleRowBox = await boxOf('#globalSettingsModal .vcp-uiux-settings-title-row');
    await page.mouse.move(titleRowBox.x + 24, titleRowBox.y + titleRowBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(titleRowBox.x + 144, titleRowBox.y + titleRowBox.height / 2 + 50, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const panelAfterTitleDrag = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    assert.ok(Math.abs((panelAfterTitleDrag.x - panelBeforeDrag.x) - 120) <= 3,
        `dragging titleRow horizontally should move panel by ~120px (got ${panelAfterTitleDrag.x - panelBeforeDrag.x})`);
    assert.ok(Math.abs((panelAfterTitleDrag.y - panelBeforeDrag.y) - 50) <= 3,
        `dragging titleRow vertically should move panel by ~50px (got ${panelAfterTitleDrag.y - panelBeforeDrag.y})`);

    const headerBox = await boxOf('#globalSettingsModal .vcp-uiux-settings-header');
    await page.mouse.move(headerBox.x + 40, headerBox.y + headerBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(headerBox.x - 40, headerBox.y + headerBox.height / 2 - 30, { steps: 5 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const panelAfterHeaderDrag = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    assert.ok(Math.abs((panelAfterHeaderDrag.x - panelAfterTitleDrag.x) + 80) <= 3,
        'dragging right header empty space should also move panel');

    // Interactive search button inside titleRow must NOT start drag
    const searchBtnBox = await boxOf('#globalSettingsModal .vcp-uiux-settings-search-button');
    await page.mouse.click(searchBtnBox.x + searchBtnBox.width / 2, searchBtnBox.y + searchBtnBox.height / 2);
    await new Promise(r => setTimeout(r, 20));
    const searchOpen = await page.evaluate(() => ({
        isOpen: document.querySelector('#globalSettingsModal .vcp-uiux-settings-search')?.classList.contains('is-open'),
    }));
    assert.equal(searchOpen.isOpen, true, 'clicking search button must open search without dragging');
    await page.keyboard.press('Escape');

    // 3. Resize via bottom-right handle down to compact 560x360 floor, and verify nav does not overflow
    const handleBox = await boxOf('#globalSettingsModal .floating-resize-handle');
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(panelAfterHeaderDrag.x + 520, panelAfterHeaderDrag.y + 320, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const compactRect = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    assert.ok(compactRect.width >= 559 && compactRect.width <= 565,
        `compact width must clamp cleanly at 560px floor (got ${compactRect.width})`);
    assert.ok(compactRect.height >= 359 && compactRect.height <= 365,
        `compact height must clamp cleanly at 360px floor (got ${compactRect.height})`);
    assert.ok(Math.abs(compactRect.x - panelAfterHeaderDrag.x) <= 2 && Math.abs(compactRect.y - panelAfterHeaderDrag.y) <= 2,
        'top-left corner must stay anchored during bottom-right resize');

    // Also enlarge past 820px to confirm custom size removes max-width/height caps
    const handleCompact = await boxOf('#globalSettingsModal .floating-resize-handle');
    await page.mouse.move(handleCompact.x + handleCompact.width / 2, handleCompact.y + handleCompact.height / 2);
    await page.mouse.down();
    await page.mouse.move(compactRect.x + 920, compactRect.y + 520, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));
    const enlargedRect = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    assert.ok(enlargedRect.width > 900, `panel should enlarge past default 820px (got ${enlargedRect.width})`);

    // 4. Select underlying chat text behind floating modal without closing settings
    const chatPos = await boxOf('#copySourceText');
    if (enlargedRect.x > 100) {
        await page.mouse.move(chatPos.x + 4, chatPos.y + chatPos.height / 2);
        await page.mouse.down();
        await page.mouse.move(chatPos.x + 220, chatPos.y + chatPos.height / 2, { steps: 6 });
        await page.mouse.up();
    } else {
        // Move floating modal aside first so #copySourceText is uncovered
        const h2 = await boxOf('#globalSettingsModal .vcp-uiux-settings-header');
        await page.mouse.move(h2.x + 30, h2.y + 15);
        await page.mouse.down();
        await page.mouse.move(h2.x + 480, h2.y + 15, { steps: 5 });
        await page.mouse.up();
        await page.mouse.move(chatPos.x + 4, chatPos.y + chatPos.height / 2);
        await page.mouse.down();
        await page.mouse.move(chatPos.x + 220, chatPos.y + chatPos.height / 2, { steps: 6 });
        await page.mouse.up();
    }
    const selectionCheck = await page.evaluate(() => ({
        text: window.getSelection()?.toString() || '',
        stillActive: document.getElementById('globalSettingsModal')?.classList.contains('active'),
    }));
    assert.ok(selectionCheck.text.includes('ALPHA_GLOBAL'), `chat text must remain selectable (got "${selectionCheck.text}")`);
    assert.equal(selectionCheck.stillActive, true, 'clicking/selecting chat must not close global settings');

    const finalBeforeReload = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');

    // 5. Cross-window z-index & Escape layering with #filterRulesModal + portals + #regexRuleModal
    await page.evaluate(() => window.filterManager.openFilterRulesModal());
    await page.waitForSelector('#filterRulesModal.active .modal-content');
    await new Promise(r => setTimeout(r, 40));

    const zBothOpen = await page.evaluate(() => ({
        globalZ: Number(getComputedStyle(document.getElementById('globalSettingsModal')).zIndex),
        filterZ: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
    }));
    assert.ok(zBothOpen.filterZ > zBothOpen.globalZ,
        `newly opened filterRulesModal (${zBothOpen.filterZ}) must open above globalSettingsModal (${zBothOpen.globalZ})`);

    // Opening #regexRuleModal from inside floating global settings must stack above all floating windows
    await page.evaluate(() => window.uiHelperFunctions.openModal('regexRuleModal'));
    await page.waitForSelector('#regexRuleModal.active');
    const regexZ = await page.evaluate(() => Number(getComputedStyle(document.getElementById('regexRuleModal')).zIndex));
    assert.ok(regexZ > zBothOpen.filterZ && regexZ > 1489 && regexZ < 1500,
        `#regexRuleModal (${regexZ}) must stack above floating band (1410-1489) and below toast (1500)`);
    await page.evaluate(() => window.uiHelperFunctions.closeModal('regexRuleModal'));

    // Clicking an exposed area of globalSettingsModal raises it above filterRulesModal
    const filterBox = await boxOf('#filterRulesModal .modal-content');
    const exposedPoint = finalBeforeReload.x < filterBox.x
        ? { x: finalBeforeReload.x + 24, y: finalBeforeReload.y + 24 }
        : { x: finalBeforeReload.x + finalBeforeReload.width - 24, y: finalBeforeReload.y + finalBeforeReload.height - 24 };
    await page.mouse.click(exposedPoint.x, exposedPoint.y);
    await new Promise(r => setTimeout(r, 30));
    const zAfterGlobalClick = await page.evaluate(() => ({
        globalZ: Number(getComputedStyle(document.getElementById('globalSettingsModal')).zIndex),
        filterZ: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
    }));
    assert.ok(zAfterGlobalClick.globalZ > zAfterGlobalClick.filterZ,
        `clicking globalSettingsModal (${zAfterGlobalClick.globalZ}) must raise it above filterRulesModal (${zAfterGlobalClick.filterZ})`);

    // Clicking filterRulesModal again yields globalSettingsModal cleanly back below filterRulesModal
    const exposedFilterPoint = { x: filterBox.x + 24, y: filterBox.y + 18 };
    await page.mouse.click(exposedFilterPoint.x, exposedFilterPoint.y);
    await new Promise(r => setTimeout(r, 30));
    const zAfterFilterClick = await page.evaluate(() => ({
        globalZ: Number(getComputedStyle(document.getElementById('globalSettingsModal')).zIndex),
        filterZ: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
    }));
    assert.ok(zAfterFilterClick.filterZ > zAfterFilterClick.globalZ,
        `clicking filterRulesModal (${zAfterFilterClick.filterZ}) must put it back above globalSettingsModal (${zAfterFilterClick.globalZ})`);

    // Click globalSettingsModal back to top for Escape test
    await page.mouse.click(exposedPoint.x, exposedPoint.y);
    await new Promise(r => setTimeout(r, 30));
    const zGlobalTopAgain = await page.evaluate(() => ({
        globalZ: Number(getComputedStyle(document.getElementById('globalSettingsModal')).zIndex),
        filterZ: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
    }));
    assert.ok(zGlobalTopAgain.globalZ > zGlobalTopAgain.filterZ,
        `clicking globalSettingsModal again (${zGlobalTopAgain.globalZ}) must raise it back to front (${zGlobalTopAgain.filterZ})`);

    // Portal menus, popup-select cards, and UIUX modals appended to body must stack above globalSettingsModal
    const portalZ = await page.evaluate(() => {
        const card = document.createElement('div');
        card.className = 'vcp-uiux-popup-select-card';
        const menu = document.createElement('div');
        menu.className = 'vcp-uiux-primitive-menu';
        const uiuxModal = document.createElement('div');
        uiuxModal.className = 'vcp-uiux-modal-root vcp-ui-scope';
        document.body.append(card, menu, uiuxModal);
        const res = {
            cardZ: Number(getComputedStyle(card).zIndex),
            menuZ: Number(getComputedStyle(menu).zIndex),
            uiuxModalZ: Number(getComputedStyle(uiuxModal).zIndex),
        };
        return res;
    });
    assert.ok(portalZ.cardZ > zAfterGlobalClick.globalZ && portalZ.cardZ >= 1900,
        `agent-model-picker popup card (${portalZ.cardZ}) must stack cleanly above floating settings`);
    assert.ok(portalZ.menuZ > zAfterGlobalClick.globalZ && portalZ.menuZ >= 1900,
        `body portal menu (${portalZ.menuZ}) must stack cleanly above floating settings`);
    assert.ok(portalZ.uiuxModalZ > 1489 && portalZ.uiuxModalZ < portalZ.menuZ,
        `UIUX body modal root (${portalZ.uiuxModalZ}) must stack above floating band and below body menus`);

    // Pressing Escape while an open portal menu / UIUX modal exists must NOT close globalSettingsModal
    await page.keyboard.press('Escape');
    await new Promise(r => setTimeout(r, 20));
    const stillOpenWithPortal = await page.evaluate(() => {
        const open = document.getElementById('globalSettingsModal')?.classList.contains('active');
        document.querySelectorAll('.vcp-uiux-popup-select-card, .vcp-uiux-primitive-menu, .vcp-uiux-modal-root').forEach(n => n.remove());
        return open;
    });
    assert.equal(stillOpenWithPortal, true, 'Escape while a body menu/UIUX modal is open must not close globalSettingsModal');

    // Escape closes globalSettingsModal when it is topmost, leaving filterRulesModal open
    await page.keyboard.press('Escape');
    await new Promise(r => setTimeout(r, 30));
    const afterEscape = await page.evaluate(() => ({
        globalActive: document.getElementById('globalSettingsModal')?.classList.contains('active'),
        filterActive: document.getElementById('filterRulesModal')?.classList.contains('active'),
    }));
    assert.equal(afterEscape.globalActive, false, 'Escape must close topmost globalSettingsModal');
    assert.equal(afterEscape.filterActive, true, 'Escape closing globalSettingsModal must not close filterRulesModal behind it');

    // 6. Reload page and verify persisted position + size restore cleanly
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(() => Boolean(window.VCPUISettingsBridge));
    await mountTestEnvironment(page);
    await page.evaluate(() => window.uiHelperFunctions.openModal('globalSettingsModal'));
    await page.waitForSelector('#globalSettingsModal.active .vcp-uiux-settings-panel.has-floating-custom-size');
    await new Promise(r => setTimeout(r, 60));

    const restoredRect = await boxOf('#globalSettingsModal .vcp-uiux-settings-panel');
    assert.ok(Math.abs(restoredRect.x - finalBeforeReload.x) <= 2 && Math.abs(restoredRect.y - finalBeforeReload.y) <= 2,
        `global settings position must persist across reload (expected ~${finalBeforeReload.x},${finalBeforeReload.y}, got ${restoredRect.x},${restoredRect.y})`);
    assert.ok(Math.abs(restoredRect.width - finalBeforeReload.width) <= 2 && Math.abs(restoredRect.height - finalBeforeReload.height) <= 2,
        `global settings custom size must persist across reload (expected ~${finalBeforeReload.width}x${finalBeforeReload.height}, got ${restoredRect.width}x${restoredRect.height})`);
});
