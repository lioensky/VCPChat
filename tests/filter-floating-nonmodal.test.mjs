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

function extractTemplate(id) {
    const startMarker = `<template id="${id}">`;
    const start = mainHtml.indexOf(startMarker);
    assert.notEqual(start, -1, `missing template ${id}`);
    const end = mainHtml.indexOf('</template>', start);
    assert.notEqual(end, -1, `unclosed template ${id}`);
    return mainHtml.slice(start, end + '</template>'.length);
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
            <p id="copySourceText">ALPHA_COPY_TARGET_TOKEN_12345_OMEGA</p>
        </div>
        <textarea id="chatDraftInput">initial draft</textarea>
    </main>
    <div id="modal-container"></div>
    ${extractTemplate('filterRulesModalTemplate')}
    ${extractTemplate('filterRuleEditorModalTemplate')}
    ${extractTemplate('toolAutoApprovalRuleEditorModalTemplate')}
</body>
</html>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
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

async function mountAppScripts(page) {
    await page.addScriptTag({ content: uiHelpersSource });
    await page.addScriptTag({ content: filterManagerSource });
    await page.evaluate(() => {
        let settings = {
            filterEnabled: true,
            filterRules: [{
                id: 'r1',
                name: 'Existing Rule',
                type: 'whitelist',
                pattern: 'TOKEN',
                matchPositions: ['contain'],
                duration: 7,
                durationInfinite: false,
                enabled: true,
                order: 1,
            }],
            toolAutoApprovalEnabled: false,
            toolAutoApprovalRules: [],
        };
        window.filterManager.init({
            electronAPI: {
                saveSettings: async () => ({ success: true }),
            },
            uiHelper: window.uiHelperFunctions,
            refs: {
                globalSettingsRef: {
                    get: () => settings,
                    set: (next) => { settings = next; },
                },
            },
        });
    });
}

test('notification behavior settings and rule editors float non-modally, preserve chat selection/focus, drag independently, stack by click, and persist positions', async (t) => {
    const { server, url } = await startStaticServer();
    t.after(() => server.close());

    const browser = await puppeteer.launch({
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    });
    t.after(() => browser.close());

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960 });
    await page.goto(url, { waitUntil: 'networkidle0' });
    await mountAppScripts(page);

    // Focus chat textarea before opening settings; non-modal dialog must NOT steal focus
    await page.focus('#chatDraftInput');
    await page.evaluate(() => window.filterManager.openFilterRulesModal());
    await page.waitForSelector('#filterRulesModal.active .modal-content');
    await new Promise(r => setTimeout(r, 40));

    const openState = await page.evaluate(() => {
        const modal = document.getElementById('filterRulesModal');
        const content = modal.querySelector('.modal-content');
        const header = content.querySelector('h2');
        const closeBtn = modal.querySelector('.close-button');
        const style = getComputedStyle(modal);
        const contentStyle = getComputedStyle(content);
        const headerStyle = getComputedStyle(header);
        const closeStyle = getComputedStyle(closeBtn);
        const contentRect = content.getBoundingClientRect();
        const closeRect = closeBtn.getBoundingClientRect();
        return {
            activeElementId: document.activeElement?.id || null,
            modalPointerEvents: style.pointerEvents,
            modalBackground: style.backgroundColor,
            contentAppRegion: contentStyle.webkitAppRegion || contentStyle.appRegion,
            headerAppRegion: headerStyle.webkitAppRegion || headerStyle.appRegion,
            closeAppRegion: closeStyle.webkitAppRegion || closeStyle.appRegion,
            closeBtnTopOffset: closeRect.top - contentRect.top,
            closeBtnRightOffset: contentRect.right - closeRect.right,
        };
    });
    assert.equal(openState.activeElementId, 'chatDraftInput', 'opening notification settings must not steal focus from chat');
    assert.equal(openState.modalPointerEvents, 'none', 'outer floating modal wrapper must not block pointer events');
    assert.equal(openState.modalBackground, 'rgba(0, 0, 0, 0)', 'floating modal must not paint a full-screen backdrop');
    assert.equal(openState.contentAppRegion, 'no-drag', 'floating modal box must declare no-drag');
    assert.equal(openState.headerAppRegion, 'no-drag', 'floating modal header must declare no-drag so top-edge drag works');
    assert.equal(openState.closeAppRegion, 'no-drag', 'floating modal close button must declare no-drag');

    // 浅色主题下两个主要操作按钮应使用高对比 --vcp-ui-on-accent，不应被 .vcp-ui-scope button 压成黑字
    const lightBtnContrast = await page.evaluate(() => {
        document.body.classList.add('light-theme');
        document.body.setAttribute('data-vcp-theme', 'light');
        const addFilter = document.getElementById('addFilterRuleBtn');
        const addApproval = document.getElementById('addToolAutoApprovalRuleBtn');
        const text0 = getComputedStyle(document.querySelector('#filterRulesModal .modal-content')).color;
        const filterColor = getComputedStyle(addFilter).color;
        const approvalColor = getComputedStyle(addApproval).color;
        document.body.classList.remove('light-theme');
        document.body.removeAttribute('data-vcp-theme');
        return { text0, filterColor, approvalColor };
    });
    assert.notEqual(lightBtnContrast.filterColor, lightBtnContrast.text0, 'addFilterRuleBtn must not inherit dark text on accent background');
    assert.notEqual(lightBtnContrast.approvalColor, lightBtnContrast.text0, 'addToolAutoApprovalRuleBtn must not inherit dark text on accent background');
    assert.ok(openState.closeBtnTopOffset >= 0 && openState.closeBtnTopOffset < 20 && openState.closeBtnRightOffset >= 0 && openState.closeBtnRightOffset < 24,
        `close button must stay pinned to top-right corner of modal-content (top=${openState.closeBtnTopOffset}, right=${openState.closeBtnRightOffset})`);

    const boxOf = async (selector) => {
        const el = await page.$(selector);
        assert.ok(el, `missing element ${selector}`);
        return el.boundingBox();
    };

    // Enlarge #filterRulesModal vertically past 80vh (768px at 960px viewport) to ensure ID max-height rule does not cap custom resize
    const parentBeforeResize = await boxOf('#filterRulesModal .modal-content');
    const parentHandleStart = await boxOf('#filterRulesModal .floating-resize-handle');
    await page.mouse.move(parentHandleStart.x + parentHandleStart.width / 2, parentHandleStart.y + parentHandleStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(parentHandleStart.x + 80, 940, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const parentTallResize = await boxOf('#filterRulesModal .modal-content');
    const tallMaxHeight = await page.evaluate(() => getComputedStyle(document.querySelector('#filterRulesModal .modal-content')).maxHeight);
    assert.equal(tallMaxHeight, 'none', 'resized #filterRulesModal must lift default 80vh max-height cap');
    assert.ok(parentTallResize.height > 800,
        `#filterRulesModal height should enlarge past 80vh (768px) when dragged down (got ${parentTallResize.height})`);

    // Shrink #filterRulesModal using bottom-right resize handle while keeping top-left anchored
    const parentHandleBox = await boxOf('#filterRulesModal .floating-resize-handle');
    await page.mouse.move(parentHandleBox.x + parentHandleBox.width / 2, parentHandleBox.y + parentHandleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(parentBeforeResize.x + 360, parentBeforeResize.y + 280, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const parentAfterResize = await boxOf('#filterRulesModal .modal-content');
    assert.ok(parentAfterResize.width >= 300 && parentAfterResize.width <= parentBeforeResize.width - 200,
        `parent should shrink cleanly via corner resize (before=${parentBeforeResize.width}, after=${parentAfterResize.width})`);
    assert.ok(parentAfterResize.height >= 240 && parentAfterResize.height <= parentBeforeResize.height - 150,
        `parent height should shrink cleanly via corner resize (before=${parentBeforeResize.height}, after=${parentAfterResize.height})`);
    assert.ok(Math.abs(parentAfterResize.x - parentBeforeResize.x) <= 2 && Math.abs(parentAfterResize.y - parentBeforeResize.y) <= 2,
        'top-left corner must stay anchored during bottom-right resize');

    // Scroll body inside resized #filterRulesModal; header and resize handle must stay pinned at card bounds
    const scrollPinCheck = await page.evaluate(() => {
        const modal = document.getElementById('filterRulesModal');
        const content = modal.querySelector('.modal-content');
        const body = modal.querySelector('.floating-modal-body');
        const header = content.querySelector('h2');
        const handle = content.querySelector('.floating-resize-handle');
        body.scrollTop = 180;
        const cRect = content.getBoundingClientRect();
        const hRect = header.getBoundingClientRect();
        const gRect = handle.getBoundingClientRect();
        return {
            scrolled: body.scrollTop,
            headerTopDelta: hRect.top - cRect.top,
            handleBottomDelta: cRect.bottom - gRect.bottom,
            handleRightDelta: cRect.right - gRect.right,
        };
    });
    assert.ok(scrollPinCheck.scrolled > 0, 'body inside resized card should scroll');
    assert.ok(scrollPinCheck.headerTopDelta >= 0 && scrollPinCheck.headerTopDelta <= 30, 'header must stay pinned while scrolling');
    assert.ok(scrollPinCheck.handleBottomDelta >= 0 && scrollPinCheck.handleBottomDelta <= 10 && scrollPinCheck.handleRightDelta >= 0 && scrollPinCheck.handleRightDelta <= 10,
        'resize handle must stay pinned at bottom-right while scrolling');

    // Drag parent modal starting from the very top edge (y + 4px, left + 10px) so no top-padding dead zone exists
    const parentContentRectBeforeDrag = await boxOf('#filterRulesModal .modal-content');
    const parentHeaderBox = await boxOf('#filterRulesModal .modal-content > h2');
    assert.ok(Math.abs(parentHeaderBox.y - parentContentRectBeforeDrag.y) <= 2, 'drag handle must start right at the top edge of modal-content');
    assert.ok(Math.abs(parentHeaderBox.width - (parentContentRectBeforeDrag.width - 2)) <= 2, 'drag handle must span full width of modal-content');
    await page.mouse.move(parentContentRectBeforeDrag.x + 10, parentContentRectBeforeDrag.y + 4);
    await page.mouse.down();
    await page.mouse.move(1440 - 40, parentContentRectBeforeDrag.y - 60, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const parentDraggedRect = await boxOf('#filterRulesModal .modal-content');
    assert.ok(parentDraggedRect.x > 1100 && parentDraggedRect.x + parentDraggedRect.width > 1440,
        `parent should allow half-off-screen right parking while keeping >=140px reachable (x=${parentDraggedRect.x}, w=${parentDraggedRect.width})`);
    assert.ok(1440 - parentDraggedRect.x >= 138, 'at least ~140px of parent must stay inside viewport');

    // Select text inside underlying chat message while #filterRulesModal is open
    const textBox = await boxOf('#copySourceText');
    await page.mouse.move(textBox.x + 4, textBox.y + textBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(textBox.x + 210, textBox.y + textBox.height / 2, { steps: 8 });
    await page.mouse.up();

    const selectedChatText = await page.evaluate(() => ({
        text: window.getSelection()?.toString() || '',
        parentStillActive: document.getElementById('filterRulesModal')?.classList.contains('active'),
    }));
    assert.ok(selectedChatText.text.includes('ALPHA_COPY'), `expected chat text selection behind floating modal, got "${selectedChatText.text}"`);
    assert.equal(selectedChatText.parentStillActive, true, 'selecting text in chat must not close floating modal');

    // Open nested rule editor (#filterRuleEditorModal), enlarge it past legacy 500px cap, and drag half-off-screen left/bottom
    await page.click('#addFilterRuleBtn');
    await page.waitForSelector('#filterRuleEditorModal.active .modal-content');
    await new Promise(r => setTimeout(r, 40));

    const childHandleBox = await boxOf('#filterRuleEditorModal .floating-resize-handle');
    await page.mouse.move(childHandleBox.x + childHandleBox.width / 2, childHandleBox.y + childHandleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(childHandleBox.x + 140, childHandleBox.y - 90, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));
    const childResizedRect = await boxOf('#filterRuleEditorModal .modal-content');
    assert.ok(childResizedRect.width > 540, `child editor should enlarge past legacy 500px max-width (got ${childResizedRect.width})`);

    const childHeaderBox = await boxOf('#filterRuleEditorModal .modal-content > h2');
    await page.mouse.move(childHeaderBox.x + childHeaderBox.width - 120, childHeaderBox.y + 12);
    await page.mouse.down();
    await page.mouse.move(80, 960 - 20, { steps: 6 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));

    const childDraggedRect = await boxOf('#filterRuleEditorModal .modal-content');
    assert.ok(childDraggedRect.x < 0 && childDraggedRect.x + childDraggedRect.width >= 138,
        `child editor should allow half-off-screen left drag while keeping >=140px reachable (x=${childDraggedRect.x}, w=${childDraggedRect.width})`);
    assert.ok(childDraggedRect.y <= 960 - 48 && childDraggedRect.y + childDraggedRect.height > 960,
        `child editor should allow half-off-screen bottom drag while keeping header visible (y=${childDraggedRect.y}, h=${childDraggedRect.height})`);

    // Clicking parent modal body brings parent on top of child; clicking child header brings child back on top
    const zBefore = await page.evaluate(() => ({
        parent: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
        child: Number(getComputedStyle(document.getElementById('filterRuleEditorModal')).zIndex),
    }));
    assert.ok(zBefore.child > zBefore.parent, 'newly opened child starts above parent');

    await page.mouse.click(parentDraggedRect.x + 60, parentDraggedRect.y + 12);
    const zAfterParentClick = await page.evaluate(() => ({
        parent: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
        child: Number(getComputedStyle(document.getElementById('filterRuleEditorModal')).zIndex),
    }));
    assert.ok(zAfterParentClick.parent > zAfterParentClick.child, 'clicking parent floating modal must bring it to front');
    assert.ok(zAfterParentClick.parent < 2000, 'floating modal z-index must stay well below confirm-dialog-overlay (10002)');

    await page.mouse.click(childDraggedRect.x + childDraggedRect.width - 100, childDraggedRect.y + 18);
    const zAfterChildClick = await page.evaluate(() => ({
        parent: Number(getComputedStyle(document.getElementById('filterRulesModal')).zIndex),
        child: Number(getComputedStyle(document.getElementById('filterRuleEditorModal')).zIndex),
    }));
    assert.ok(zAfterChildClick.child > zAfterChildClick.parent, 'clicking child floating modal must bring it back to front');

    // Manual close rule: closing parent must NOT auto-close child editor
    await page.evaluate(() => document.getElementById('closeFilterRulesModal').click());
    const afterParentClose = await page.evaluate(() => ({
        parentActive: document.getElementById('filterRulesModal')?.classList.contains('active'),
        childActive: document.getElementById('filterRuleEditorModal')?.classList.contains('active'),
    }));
    assert.equal(afterParentClose.parentActive, false);
    assert.equal(afterParentClose.childActive, true, 'closing parent must leave child open when user closes manually');

    // Open toolAutoApprovalRuleEditorModal as well, move it inside viewport, and verify persistence
    await page.evaluate(() => document.getElementById('closeFilterRuleEditorModal').click());
    await page.evaluate(() => window.filterManager.openFilterRulesModal());
    await page.waitForSelector('#filterRulesModal.active .modal-content');
    await page.click('#addToolAutoApprovalRuleBtn');
    await page.waitForSelector('#toolAutoApprovalRuleEditorModal.active .modal-content');
    await new Promise(r => setTimeout(r, 30));

    const toolHeaderBox = await boxOf('#toolAutoApprovalRuleEditorModal .modal-content > h2');
    await page.mouse.move(toolHeaderBox.x + 60, toolHeaderBox.y + 12);
    await page.mouse.down();
    await page.mouse.move(260, 120, { steps: 5 });
    await page.mouse.up();
    await new Promise(r => setTimeout(r, 30));
    const toolDraggedRect = await boxOf('#toolAutoApprovalRuleEditorModal .modal-content');

    // Reload page (fresh DOM, same localStorage) and verify all 3 positions AND custom sizes are remembered!
    await page.reload({ waitUntil: 'networkidle0' });
    await mountAppScripts(page);
    await page.evaluate(() => window.filterManager.openFilterRulesModal());
    await page.waitForSelector('#filterRulesModal.active .modal-content');
    await page.click('#addFilterRuleBtn');
    await page.waitForSelector('#filterRuleEditorModal.active .modal-content');
    await page.click('#addToolAutoApprovalRuleBtn');
    await page.waitForSelector('#toolAutoApprovalRuleEditorModal.active .modal-content');
    await new Promise(r => setTimeout(r, 50));

    const restoredParent = await boxOf('#filterRulesModal .modal-content');
    const restoredChild = await boxOf('#filterRuleEditorModal .modal-content');
    const restoredTool = await boxOf('#toolAutoApprovalRuleEditorModal .modal-content');

    assert.ok(Math.abs(restoredParent.x - parentDraggedRect.x) <= 2 && Math.abs(restoredParent.y - parentDraggedRect.y) <= 2,
        `parent position should persist across reload (expected ~${parentDraggedRect.x},${parentDraggedRect.y}, got ${restoredParent.x},${restoredParent.y})`);
    assert.ok(Math.abs(restoredParent.width - parentAfterResize.width) <= 2 && Math.abs(restoredParent.height - parentAfterResize.height) <= 2,
        `parent custom size should persist across reload (expected ~${parentAfterResize.width}x${parentAfterResize.height}, got ${restoredParent.width}x${restoredParent.height})`);
    assert.ok(Math.abs(restoredChild.x - childDraggedRect.x) <= 2 && Math.abs(restoredChild.y - childDraggedRect.y) <= 2,
        `child filter editor position should persist across reload (expected ~${childDraggedRect.x},${childDraggedRect.y}, got ${restoredChild.x},${restoredChild.y})`);
    assert.ok(Math.abs(restoredChild.width - childResizedRect.width) <= 2 && Math.abs(restoredChild.height - childResizedRect.height) <= 2,
        `child custom size should persist across reload (expected ~${childResizedRect.width}x${childResizedRect.height}, got ${restoredChild.width}x${restoredChild.height})`);
    assert.ok(Math.abs(restoredTool.x - toolDraggedRect.x) <= 2 && Math.abs(restoredTool.y - toolDraggedRect.y) <= 2,
        `tool auto-approval editor position should persist across reload (expected ~${toolDraggedRect.x},${toolDraggedRect.y}, got ${restoredTool.x},${restoredTool.y})`);

    // Shrink viewport and verify floating dialogs clamp size + reachable header bounds inside smaller viewport
    await page.setViewport({ width: 900, height: 600 });
    await new Promise(r => setTimeout(r, 60));
    const clampedBoxes = await page.evaluate(() => {
        return ['filterRulesModal', 'filterRuleEditorModal', 'toolAutoApprovalRuleEditorModal'].map(id => {
            const r = document.getElementById(id).querySelector('.modal-content').getBoundingClientRect();
            return { id, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        });
    });
    for (const box of clampedBoxes) {
        assert.ok(box.width <= 900 - 16 && box.height <= 600 - 16, `${box.id} size must clamp inside smaller viewport`);
        assert.ok(box.right >= 120 && box.left <= 900 - 120, `${box.id} must remain horizontally reachable inside smaller viewport`);
        assert.ok(box.top >= 4 && box.top <= 600 - 48, `${box.id} header must remain vertically reachable inside smaller viewport`);
    }
});
