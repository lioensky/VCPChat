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
    <link rel="stylesheet" href="/styles/components/text-zoom-modal.css">
</head>
<body class="vcp-ui-scope">
    <textarea id="chatInput">draft</textarea>
    <div id="filterRulesModal" class="modal modal-floating-nonmodal vcp-ui-scope active">
        <div class="modal-content" style="left:40px;top:40px;width:320px;height:200px;"><h2>Filter</h2></div>
    </div>
</body>
</html>`;

test('tavern text zoom modal behaves as floating non-modal window with live theme sync and header safeguards', async () => {
    const server = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        if (reqPath === '/__tz_floating_test.html') {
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
        await page.goto(`http://127.0.0.1:${port}/__tz_floating_test.html`, { waitUntil: 'networkidle0' });
        await page.addScriptTag({ url: '/modules/ui-system/floating-window.js', type: 'module' });
        await page.addScriptTag({ url: '/modules/shared/text-zoom-modal.js' });
        await page.addScriptTag({ url: '/Tavernmodules/tavern-manager.js' });
        await page.addScriptTag({ url: '/modules/filterManager.js' });
        await page.waitForFunction(() => Boolean(window.VCPFloatingWindow && window.VCPTextZoom && window.TavernManager && window.filterManager));

        const result = await page.evaluate(async () => {
            window.filterManager.init({
                electronAPI: {},
                uiHelper: { openModal: () => {}, closeModal: () => {} },
                refs: { globalSettingsRef: { get: () => ({}), set: () => {} } },
            });
            document.dispatchEvent(new CustomEvent('modal-visibility-changed', { detail: { modalId: 'filterRulesModal', active: true } }));

            window.TavernManager.store = {
                version: 1,
                rules: [
                    { id: 'r1', name: '超长测试规则名称一二三四五六七八九十甲乙丙丁', type: 'system_suffix', scope: 'global', content: 'line\n'.repeat(20), enabled: true },
                    { id: 'r2', name: '原生 FC', runtimeSwitch: true, description: 'tool desc', functionDescription: 'fd', scope: 'global', enabled: true },
                ],
            };
            window.TavernManager.selectedRuleId = 'r1';
            window.TavernManager._buildManagerModal();

            const tm = document.getElementById('tavernManagerModal');
            const fr = document.getElementById('filterRulesModal');
            const chatInput = document.getElementById('chatInput');

            tm.querySelector('[data-action="zoom-content"]').click();
            await new Promise(resolve => setTimeout(resolve, 40));
            const tz = document.getElementById('vcp-text-zoom-modal');
            const dialog = tz.querySelector('.vcp-text-zoom-dialog');
            const header = dialog.querySelector('.vcp-text-zoom-header');
            const editor = dialog.querySelector('.vcp-text-zoom-editor');
            const confirmBtn = dialog.querySelector('.vcp-text-zoom-btn-confirm');
            const wrapBtn = dialog.querySelector('.vcp-zoom-wrap-btn');
            const handle = dialog.querySelector('.floating-resize-handle');

            const rect0 = dialog.getBoundingClientRect();
            const ts0 = getComputedStyle(tz);
            const ds0 = getComputedStyle(dialog);
            const initialStyles = {
                backdrop: ts0.backgroundColor,
                backdropFilter: ts0.backdropFilter,
                overlayPointerEvents: ts0.pointerEvents,
                outerAnimation: ts0.animationName,
                dialogAnimation: ds0.animationName,
                borderRadius: ds0.borderRadius,
                overflow: ds0.overflow,
                padding: ds0.padding,
                ariaModal: dialog.getAttribute('aria-modal'),
                centered: Math.abs((rect0.left + rect0.width / 2) - window.innerWidth / 2) < 4
                    && Math.abs((rect0.top + rect0.height / 2) - window.innerHeight / 2) < 4,
            };

            // Live theme sync: dark -> light -> dark
            document.body.classList.add('light-theme');
            document.body.setAttribute('data-vcp-theme', 'light');
            await new Promise(resolve => setTimeout(resolve, 350));
            const lightState = {
                hasLight: tz.classList.contains('light-theme'),
                vcpTheme: tz.dataset.vcpTheme || null,
                bg: getComputedStyle(dialog).backgroundColor,
            };
            document.body.classList.remove('light-theme');
            document.body.removeAttribute('data-vcp-theme');
            await new Promise(resolve => setTimeout(resolve, 350));
            const darkAgainState = {
                hasLight: tz.classList.contains('light-theme'),
                vcpTheme: tz.dataset.vcpTheme || null,
                bg: getComputedStyle(dialog).backgroundColor,
            };

            // Header button does not drag; dragging header keeps editor focus
            wrapBtn.click();
            const wrapDidNotDrag = Math.abs(dialog.getBoundingClientRect().left - rect0.left) < 1;
            const hr = header.getBoundingClientRect();
            header.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0, clientX: hr.left + 20, clientY: hr.top + 10, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: hr.left + 120, clientY: hr.top + 60, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: hr.left + 120, clientY: hr.top + 60, pointerType: 'mouse' }));
            const rectDragged = dialog.getBoundingClientRect();
            const editorFocusedAfterDrag = document.activeElement === editor;

            // Grow past default 920x620
            const h1 = handle.getBoundingClientRect();
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, button: 0, clientX: h1.left + 4, clientY: h1.top + 4, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: h1.left + 144, clientY: h1.top + 94, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientX: h1.left + 144, clientY: h1.top + 94, pointerType: 'mouse' }));
            const grownW = Math.round(dialog.getBoundingClientRect().width);
            const grownH = Math.round(dialog.getBoundingClientRect().height);

            // Shrink to min 540x320: single-line header + ellipsized badge + confirm clearance
            const h2 = handle.getBoundingClientRect();
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 3, button: 0, clientX: h2.left + 4, clientY: h2.top + 4, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 3, clientX: h2.left - 800, clientY: h2.top - 800, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 3, clientX: h2.left - 800, clientY: h2.top - 800, pointerType: 'mouse' }));
            const minRect = dialog.getBoundingClientRect();
            const minHandle = handle.getBoundingClientRect();
            const confirmRect = confirmBtn.getBoundingClientRect();
            const badge = header.querySelector('.vcp-text-zoom-badge');
            const minLayout = {
                minW: Math.round(minRect.width),
                minH: Math.round(minRect.height),
                headerH: Math.round(header.getBoundingClientRect().height),
                badgeEllipsized: badge.scrollWidth > badge.clientWidth,
                confirmInside: confirmRect.bottom <= minRect.bottom + 1 && confirmRect.right <= minRect.right + 1,
                confirmOverlapsHandle: !(confirmRect.right < minHandle.left || confirmRect.left > minHandle.right || confirmRect.bottom < minHandle.top || confirmRect.top > minHandle.bottom),
            };

            // Chat shortcuts not hijacked
            let chatCtrlEnterSeen = false;
            let chatEscSeen = false;
            chatInput.addEventListener('keydown', e => {
                if (e.key === 'Enter' && e.ctrlKey) chatCtrlEnterSeen = true;
                if (e.key === 'Escape') chatEscSeen = true;
            });
            chatInput.focus();
            chatInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
            chatInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            const survivedChatKeys = Boolean(document.getElementById('vcp-text-zoom-modal'));

            // Live sync & rule-switch auto-close without stealing focus from chatInput
            editor.value = 'updated text';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            const sourceSynced = tm.querySelector('textarea[data-field="content"]').value === 'updated text';
            window.TavernManager.selectedRuleId = 'r2';
            window.TavernManager._renderManagerEditPanel();
            await new Promise(resolve => setTimeout(resolve, 20));
            const autoClosedOnRuleSwitch = !document.getElementById('vcp-text-zoom-modal');
            const focusKeptOnChat = document.activeElement === chatInput;

            // Reopen on hosted description verifies persistence, 1489 yield, Esc isolation
            tm.querySelector('[data-action="zoom-content"]').click();
            await new Promise(resolve => setTimeout(resolve, 40));
            const tz2 = document.getElementById('vcp-text-zoom-modal');
            const d2 = tz2.querySelector('.vcp-text-zoom-dialog');
            const reopenRect = d2.getBoundingClientRect();
            const reopenMatches = Math.abs(reopenRect.left - minRect.left) < 2 && Math.abs(reopenRect.width - minRect.width) < 2;

            fr.style.zIndex = '1489';
            d2.querySelector('.vcp-text-zoom-header').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 4, button: 0, clientX: reopenRect.left + 20, clientY: reopenRect.top + 10, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 4, clientX: reopenRect.left + 20, clientY: reopenRect.top + 10, pointerType: 'mouse' }));
            const zYield = {
                tz: Number.parseInt(getComputedStyle(tz2).zIndex, 10),
                fr: Number.parseInt(getComputedStyle(fr).zIndex, 10),
            };

            d2.querySelector('.vcp-text-zoom-editor').focus();
            d2.querySelector('.vcp-text-zoom-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            const closedOnlyZoomByEsc = !document.getElementById('vcp-text-zoom-modal') && Boolean(document.getElementById('tavernManagerModal'));

            // JSON mode minWidth 760 protects badge/stats/status & custom modalId derives independent storageKey
            const customTz = window.VCPTextZoom.open(chatInput, {
                modalId: 'custom-json-zoom-test',
                title: '参数配置',
                badge: '非常非常非常非常长的工具规则名字',
                mode: 'json',
                floating: true,
            });
            const cd = customTz.querySelector('.vcp-text-zoom-dialog');
            const ch = cd.querySelector('.vcp-text-zoom-header');
            const cHandle = cd.querySelector('.floating-resize-handle');
            const chr = cHandle.getBoundingClientRect();
            cHandle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 5, button: 0, clientX: chr.left + 4, clientY: chr.top + 4, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 5, clientX: chr.left - 900, clientY: chr.top - 900, pointerType: 'mouse' }));
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 5, clientX: chr.left - 900, clientY: chr.top - 900, pointerType: 'mouse' }));
            const ctg = ch.querySelector('.vcp-text-zoom-title-group');
            const jsonCheck = {
                minW: Math.round(cd.getBoundingClientRect().width),
                badgeW: Math.round(ch.querySelector('.vcp-text-zoom-badge').getBoundingClientRect().width),
                tgOverflowX: ctg.scrollWidth > ctg.clientWidth + 1,
                hasCustomStorageKey: Boolean(localStorage.getItem('vcp_floating_modal_custom-json-zoom-test')),
            };
            window.VCPTextZoom.closeAll();

            // Fallback to modal when VCPFloatingWindow unavailable
            const origFW = window.VCPFloatingWindow;
            window.VCPFloatingWindow = null;
            tm.querySelector('[data-action="zoom-content"]').click();
            await new Promise(resolve => setTimeout(resolve, 30));
            const tzFallback = document.getElementById('vcp-text-zoom-modal');
            const fallbackIsModal = !tzFallback.classList.contains('modal-floating-nonmodal')
                && tzFallback.querySelector('.vcp-text-zoom-dialog').getAttribute('aria-modal') === 'true';
            window.VCPTextZoom.closeAll();
            window.VCPFloatingWindow = origFW;

            return {
                initialStyles,
                lightState,
                darkAgainState,
                wrapDidNotDrag,
                dragDx: Math.round(rectDragged.left - rect0.left),
                dragDy: Math.round(rectDragged.top - rect0.top),
                editorFocusedAfterDrag,
                grownW,
                grownH,
                minLayout,
                chatCtrlEnterSeen,
                chatEscSeen,
                survivedChatKeys,
                sourceSynced,
                autoClosedOnRuleSwitch,
                focusKeptOnChat,
                reopenMatches,
                zYield,
                closedOnlyZoomByEsc,
                jsonCheck,
                fallbackIsModal,
            };
        });

        assert.equal(result.initialStyles.backdrop, 'rgba(0, 0, 0, 0)');
        assert.equal(result.initialStyles.backdropFilter, 'none');
        assert.equal(result.initialStyles.overlayPointerEvents, 'none');
        assert.equal(result.initialStyles.outerAnimation, 'none');
        assert.equal(result.initialStyles.dialogAnimation, 'none');
        assert.equal(result.initialStyles.borderRadius, '8px');
        assert.equal(result.initialStyles.overflow, 'hidden');
        assert.equal(result.initialStyles.padding, '0px');
        assert.equal(result.initialStyles.ariaModal, 'false');
        assert.equal(result.initialStyles.centered, true);
        assert.deepEqual(result.lightState, { hasLight: true, vcpTheme: 'light', bg: 'rgb(252, 250, 244)' });
        assert.deepEqual(result.darkAgainState, { hasLight: false, vcpTheme: null, bg: 'rgb(32, 37, 42)' });
        assert.equal(result.wrapDidNotDrag, true);
        assert.ok(result.dragDx > 80 && result.dragDy > 30);
        assert.equal(result.editorFocusedAfterDrag, true);
        assert.ok(result.grownW > 920 && result.grownH > 620);
        assert.equal(result.minLayout.minW, 540);
        assert.equal(result.minLayout.minH, 320);
        assert.ok(result.minLayout.headerH <= 60);
        assert.equal(result.minLayout.badgeEllipsized, true);
        assert.equal(result.minLayout.confirmInside, true);
        assert.equal(result.minLayout.confirmOverlapsHandle, false);
        assert.equal(result.chatCtrlEnterSeen, true);
        assert.equal(result.chatEscSeen, true);
        assert.equal(result.survivedChatKeys, true);
        assert.equal(result.sourceSynced, true);
        assert.equal(result.autoClosedOnRuleSwitch, true);
        assert.equal(result.focusKeptOnChat, true);
        assert.equal(result.reopenMatches, true);
        assert.deepEqual(result.zYield, { tz: 1489, fr: 1488 });
        assert.equal(result.closedOnlyZoomByEsc, true);
        assert.equal(result.jsonCheck.minW, 760);
        assert.ok(result.jsonCheck.badgeW >= 48, `expected json badgeW >= 48, got ${result.jsonCheck.badgeW}`);
        assert.equal(result.jsonCheck.tgOverflowX, false);
        assert.equal(result.jsonCheck.hasCustomStorageKey, true);
        assert.equal(result.fallbackIsModal, true);
    } finally {
        await browser.close();
        server.close();
    }
});
