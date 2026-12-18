'use strict';
// 用 Electron 运行。只用合成记录，不连接后端。
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-replay-')));

async function run() {
    const win = new BrowserWindow({ width: 1280, height: 860, show: false, webPreferences: { backgroundThrottling: false } });
    try {
        const wc = win.webContents;
        const js = code => wc.executeJavaScript(code);
        const page = path.resolve(__dirname, '../modules/warpedFieldAtlas/renderer/window.html');
        await win.loadFile(page);
        const result = await js(`(async () => {
            window.__warpedFieldAtlas?.dispose();
            const html = ${JSON.stringify(fs.readFileSync(page, 'utf8'))};
            const original = new DOMParser().parseFromString(html, 'text/html');
            document.body.replaceChildren(original.getElementById('app'), original.getElementById('atlas-replay-template'));
            const { mountAtlasWindow } = await import('./window-controller.mjs');
            const { makeRecord } = await import('../../../tests/warped-field-replay-fixture.mjs');
            window.$id = id => document.getElementById(id);
            window.tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.state = mountAtlasWindow($id('app'), {
                async get(route) { if (route === '/status') return { fields: { tag: { available: false }, chunk: { available: false } } }; },
                async diaries() { return { diaries: ['示例'] }; },
                async replay() { return makeRecord(); },
            });
            $id('replay-mode').click();
            await tick();
            $id('replay-text').value = '查询';
            $id('replay-form').requestSubmit();
            await tick();
            if (!state.player) throw Error($id('replay-status').textContent);
            $id('play').click();
            const reset = document.querySelector('.wa-head .wa-reset');
            reset.click();
            $id('edit-query').click();
            const hidden = getComputedStyle($id('query-banner')).visibility === 'hidden';
            $id('replay-close-setup').click();
            return [hidden, getComputedStyle($id('query-banner')).visibility, reset.disabled, state.player.inspect().playing];
        })()`);
        assert.deepEqual(result, [true, 'visible', false, false]);
        assert.equal(await js(`$id('pace').value`), '1.5');
        await js(`$id('next').click(); $id('play').click(); $id('play').click()`);
        const paused = await js('state.player.inspect()');
        assert.equal(paused.index, 1);
        assert.deepEqual(await js('tick().then(() => state.player.inspect())'), paused);
        const focus = await js(`(() => {
            $id('pick').click();
            const row = $id('stage-list').querySelector('button');
            row.focus();
            $id('next').click();
            return [document.activeElement === row, document.querySelectorAll('.swap-ghost').length,
                $id('caption-step').textContent, $id('stage-list').querySelector('[aria-current]')?.textContent];
        })()`);
        assert.deepEqual(focus.slice(0, 2), [true, 0]);
        assert.match(focus[2], /^03/);
        assert.match(focus[3], /第 3 步/);
        assert.equal(await js(`(() => {
            const key = (key, extra) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra }));
            key('ArrowDown');
            key('Escape', { keyCode: 229 });
            const kept = !$id('stages').hidden && document.activeElement === $id('stage-list').querySelectorAll('button')[1];
            key('Escape');
            return kept && $id('stages').hidden && document.activeElement === $id('pick');
        })()`), true);
        const axis = await js(`(() => {
            const bar = $id('replay-progress');
            bar.style.width = '220px';
            bar.focus();
            bar.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
            return [state.player.inspect().key, bar.scrollWidth > bar.clientWidth, bar.scrollLeft > 0];
        })()`);
        assert.deepEqual(axis, ['hits', true, true]);
        const read = await js(`(async () => {
            const link = $id('source-toggle');
            link.scrollIntoView({ block: 'center' });
            const top = link.getBoundingClientRect().top;
            link.click();
            const reading = document.activeElement === $id('original');
            $id('back-to-rank')?.click();
            await tick();
            return [reading, document.activeElement === link, Math.abs(link.getBoundingClientRect().top - top) <= 1];
        })()`);
        assert.deepEqual(read, [true, true, true]);
        const rect = await js(`(async () => {
            const bar = $id('replay-progress');
            bar.scrollLeft = bar.scrollWidth;
            await tick();
            return bar.getBoundingClientRect().toJSON();
        })()`);
        wc.debugger.attach('1.3');
        const mouse = (type, x) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
            type, x, y: rect.top + 16, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
        });
        const scroll = () => js(`$id('replay-progress').scrollLeft`);
        const before = await scroll();
        await mouse('mousePressed', rect.left + 80);
        await mouse('mouseMoved', rect.left + 1);
        await js(`(async () => { for (let i = 0; i < 5; i++) await tick(); })()`);
        assert.ok(await scroll() < before);
        await mouse('mouseReleased', rect.left + 1);
        const after = await scroll();
        await js('tick()');
        assert.equal(await scroll(), after);
        assert.equal(await js(`state.player.inspect().index === [...$id('replay-progress').children].findIndex(s => s.getBoundingClientRect().right >= $id('replay-progress').getBoundingClientRect().left + 1)`), true);
        wc.debugger.detach();
        await js('state.dispose()');
    } finally { win.destroy(); }
}
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
