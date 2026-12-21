import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer';

const repoRoot = path.resolve(import.meta.dirname, '..');
const MIME = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
};

const TEST_HTML = `<!doctype html>
<html>
<head>
    <link rel="stylesheet" href="/style.css">
    <link rel="stylesheet" href="/Tavernmodules/tavern.css">
</head>
<body class="vcp-ui-scope">
    <textarea id="chatInput">draft</textarea>
    <div id="globalSettingsModal" class="modal modal-floating-nonmodal vcp-ui-scope active">
        <div class="modal-content" style="left:40px;top:40px;width:360px;height:240px;"><h2>Global</h2></div>
    </div>
    <div id="filterRulesModal" class="modal modal-floating-nonmodal vcp-ui-scope active">
        <div class="modal-content" style="left:80px;top:80px;width:360px;height:240px;"><h2>Filter</h2></div>
    </div>
</body>
</html>`;

test('tavern manager modal behaves as non-modal draggable resizable floating window with unified 1410-1489 z-index', async () => {
    const server = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        if (reqPath === '/__tavern_floating_test.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(TEST_HTML);
            return;
        }
        const filePath = path.join(repoRoot, reqPath.replace(/^\/+/, ''));
        if (filePath.startsWith(repoRoot) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'text/plain; charset=utf-8' });
            fs.createReadStream(filePath).pipe(res);
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto(`http://127.0.0.1:${port}/__tavern_floating_test.html`, { waitUntil: 'networkidle0' });
        await page.addScriptTag({ url: '/modules/ui-system/floating-window.js', type: 'module' });
        await page.addScriptTag({ url: '/Tavernmodules/tavern-manager.js' });
        await page.addScriptTag({ url: '/modules/filterManager.js' });
        await page.waitForFunction(() => Boolean(window.VCPFloatingWindow && window.TavernManager && window.filterManager));

        const result = await page.evaluate(() => {
            // Simulate ui-helpers.js capture close handler
            document.addEventListener('click', event => {
                const closeBtn = event.target?.closest?.('.close-button');
                if (!closeBtn) return;
                const modal = closeBtn.closest('.modal');
                if (!modal?.id) return;
                event.preventDefault();
                event.stopPropagation();
                modal.classList.remove('active');
                document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                    detail: { modalId: modal.id, active: false, root: modal, generation: 0 },
                }));
            }, true);

            const gs = document.getElementById('globalSettingsModal');
            const fr = document.getElementById('filterRulesModal');
            window.VCPFloatingWindow.attach(gs, { storageKey: 'test_tavern_gs', minWidth: 320, minHeight: 200 });
            window.filterManager.init({
                electronAPI: {},
                uiHelper: { openModal: () => {}, closeModal: () => {} },
                refs: { globalSettingsRef: { get: () => ({}), set: () => {} } },
            });
            document.dispatchEvent(new CustomEvent('modal-visibility-changed', { detail: { modalId: 'filterRulesModal', active: true } }));

            const input = document.getElementById('chatInput');
            input.focus();
            window.TavernManager.store = {
                version: 1,
                rules: [{ id: 'r1', name: '超长官方测试规则名字一二三四五六七八九十', type: 'system_suffix', scope: 'global', content: 'abc\n'.repeat(30), enabled: true, isBuiltin: true }],
            };
            window.TavernManager.selectedRuleId = 'r1';
            window.TavernManager._buildManagerModal();

            const tm = document.getElementById('tavernManagerModal');
            const content = tm.querySelector('.tavern-modal-content');
            const h2 = content.querySelector('h2');
            const handle = content.querySelector('.floating-resize-handle');
            const lp = content.querySelector('.tavern-manager-list-panel');
            const ep = content.querySelector('.tavern-manager-edit-panel');
            const rect0 = content.getBoundingClientRect();
            const defaultLpW = Math.round(lp.getBoundingClientRect().width);
            const focusPreserved = document.activeElement === input;
            const overlayPointerEvents = getComputedStyle(tm).pointerEvents;
            const centered = Math.abs((rect0.left + rect0.width / 2) - window.innerWidth / 2) < 4
                && Math.abs((rect0.top + rect0.height / 2) - window.innerHeight / 2) < 4;

            // Drag header
            const h2Rect = h2.getBoundingClientRect();
            h2.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0, clientX: h2Rect.left + 30, clientY: h2Rect.top + 10, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: h2Rect.left + 110, clientY: h2Rect.top + 50, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: h2Rect.left + 110, clientY: h2Rect.top + 50, pointerType: 'mouse' }));
            const rectDragged = content.getBoundingClientRect();

            // Grow past legacy 920px max-width
            const hr1 = handle.getBoundingClientRect();
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, button: 0, clientX: hr1.left + 5, clientY: hr1.top + 5, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: hr1.left + 125, clientY: hr1.top + 65, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientX: hr1.left + 125, clientY: hr1.top + 65, pointerType: 'mouse' }));
            const widthGrown = Math.round(content.getBoundingClientRect().width);

            // Shrink to min 640x380 and check layout & button clearance
            const hr2 = handle.getBoundingClientRect();
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 3, button: 0, clientX: hr2.left + 5, clientY: hr2.top + 5, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 3, clientX: hr2.left - 600, clientY: hr2.top - 600, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 3, clientX: hr2.left - 600, clientY: hr2.top - 600, pointerType: 'mouse' }));
            ep.scrollTop = ep.scrollHeight;
            const minRect = content.getBoundingClientRect();
            const minHandleRect = handle.getBoundingClientRect();
            const tb = content.querySelector('.tavern-manager-list-toolbar');
            const minButtonsOverlap = Array.from(ep.querySelectorAll('.tavern-edit-actions button')).some(btn => {
                const br = btn.getBoundingClientRect();
                return !(br.right < minHandleRect.left || br.left > minHandleRect.right || br.bottom < minHandleRect.top || br.top > minHandleRect.bottom);
            });
            const minLpW = Math.round(lp.getBoundingClientRect().width);
            const minTbOverflowX = tb.scrollWidth > tb.clientWidth + 1;

            // Z-index 1489 ceiling mutual yield including filter resize handle
            fr.style.zIndex = '1489';
            h2.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 4, button: 0, clientX: minRect.left + 20, clientY: minRect.top + 10, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 4, clientX: minRect.left + 20, clientY: minRect.top + 10, pointerType: 'mouse' }));
            const zAfterTm = {
                tm: Number.parseInt(getComputedStyle(tm).zIndex, 10),
                fr: Number.parseInt(getComputedStyle(fr).zIndex, 10),
            };
            const frHandle = fr.querySelector('.floating-resize-handle');
            const fhr = frHandle.getBoundingClientRect();
            frHandle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 5, button: 0, clientX: fhr.left + 4, clientY: fhr.top + 4, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 5, clientX: fhr.left + 4, clientY: fhr.top + 4, pointerType: 'mouse' }));
            const zAfterFrHandle = {
                tm: Number.parseInt(getComputedStyle(tm).zIndex, 10),
                fr: Number.parseInt(getComputedStyle(fr).zIndex, 10),
            };

            const contentOverflow = getComputedStyle(content).overflow;
            const contentPadding = getComputedStyle(content).padding;

            // Stale root close must not close active modal
            document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId: 'tavernManagerModal', active: false, root: document.createElement('div') },
            }));
            const survivedStaleClose = Boolean(document.getElementById('tavernManagerModal'));

            // Close via ui-helpers capture path & reopen persistence
            content.querySelector('.close-button').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            const removedAfterClose = !document.getElementById('tavernManagerModal');
            window.TavernManager._buildManagerModal();
            const reopenRect = document.querySelector('#tavernManagerModal .tavern-modal-content').getBoundingClientRect();

            return {
                focusPreserved,
                overlayPointerEvents,
                centered,
                defaultLpW,
                dragDx: Math.round(rectDragged.left - rect0.left),
                dragDy: Math.round(rectDragged.top - rect0.top),
                widthGrown,
                minW: Math.round(minRect.width),
                minH: Math.round(minRect.height),
                minLpW,
                minTbOverflowX,
                minButtonsOverlap,
                zAfterTm,
                zAfterFrHandle,
                contentOverflow,
                contentPadding,
                survivedStaleClose,
                removedAfterClose,
                reopenMatches: Math.abs(reopenRect.left - minRect.left) < 2 && Math.abs(reopenRect.width - minRect.width) < 2,
            };
        });

        await page.setViewport({ width: 700, height: 600 });
        result.narrowPadding = await page.evaluate(() => getComputedStyle(document.querySelector('#tavernManagerModal .tavern-modal-content')).padding);

        assert.equal(result.focusPreserved, true);
        assert.equal(result.overlayPointerEvents, 'none');
        assert.equal(result.centered, true);
        assert.ok(result.defaultLpW <= 290, `default left panel width ${result.defaultLpW} must stay <= 290`);
        assert.ok(result.dragDx > 60 && result.dragDy > 20);
        assert.ok(result.widthGrown > 920, `expected width > 920, got ${result.widthGrown}`);
        assert.equal(result.minW, 640);
        assert.equal(result.minH, 380);
        assert.equal(result.minLpW, 210);
        assert.equal(result.minTbOverflowX, false);
        assert.equal(result.minButtonsOverlap, false);
        assert.deepEqual(result.zAfterTm, { tm: 1489, fr: 1488 });
        assert.deepEqual(result.zAfterFrHandle, { tm: 1488, fr: 1489 });
        assert.equal(result.contentOverflow, 'hidden');
        assert.equal(result.contentPadding, '0px');
        assert.equal(result.narrowPadding, '0px');
        assert.equal(result.survivedStaleClose, true);
        assert.equal(result.removedAfterClose, true);
        assert.equal(result.reopenMatches, true);
    } finally {
        await browser.close();
        server.close();
    }
});
