'use strict';

// Run with the repo's Electron executable, not node --test.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function run() {
    const narrow = process.argv.includes('--narrow');
    const win = new BrowserWindow({ width: narrow ? 800 : 1200, height: narrow ? 600 : 800, frame: false, show: false,
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }) });
    const web = win.webContents;
    await win.loadFile(path.join(__dirname, '../Memomodules/memo.html'));
    win.showInactive();
    const js = code => web.executeJavaScript(code);
    const until = async (predicate, name) => {
        for (let i = 0; i < 100; i++) {
            if (await js(predicate)) return;
            await delay(20);
        }
        assert.fail(name);
    };
    await js(`
        serverBaseUrl = 'https://memo.example/';
        apiAuthHeader = 'Basic fixture';
        window.fetch = async url => {
            if (url.endsWith('/events')) return new Response('id: 1\\ndata: {"type":"terminal","status":"complete"}\\n\\n', {headers: {'content-type': 'text/event-stream'}});
            const chunks = Array.from({length: 67}, (_, i) => ({ id: i + 1, index: 'fixture',
                path: 'fixture/' + i + '.txt', recordedAt: i < 4 ? '2026-02-01' : i < 16 ? '2026-03-01' : i < 52 ? '2026-04-01' : '2026-09-01',
                text: ('line of original text\\n').repeat(22) }));
            return Response.json({ jobId: 'fixture', status: 'complete', result: { chunks,
                diagnostics: {nodes: chunks.map(c => ({id: c.id, edges: [{source:'main', mode:'query:river'}]}))} } });
        };
        window.memoFixture = selector => document.querySelector(selector);
        memoFixture('#thread-open').click();
        memoFixture('#thread-query').value = 'Multi-month reader regression';
        memoFixture('#thread-form [type=submit]').click();
    `);
    await until(`memoFixture('#thread-result').hidden === false && memoFixture('#thread-chunks').children.length > 0`, 'reader did not open');

    async function click(selector) {
        const point = await js(`(() => {
            const target = memoFixture(${JSON.stringify(selector)});
            const { x, y, width, height } = target.getBoundingClientRect();
            const px = Math.round(x + width / 2), py = Math.round(y + height / 2);
            return { x: px, y: py, hit: target.contains(document.elementFromPoint(px, py)) };
        })()`);
        assert.ok(point.hit, `${selector} cannot be hit`);
        for (const type of ['mouseDown', 'mouseUp']) {
            web.sendInputEvent({ type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
        }
    }

    async function month(period, index) {
        const selector = `#thread-toc-periods [data-period="${period}"]`;
        await click(selector);
        const geometry = `(() => {
            const s = memoFixture('#thread-reader-scroll');
            const target = memoFixture('[data-reader-idx="${index}"]');
            return { active: memoFixture(${JSON.stringify(selector)}).classList.contains('active'),
                y: target ? target.getBoundingClientRect().top - s.getBoundingClientRect().top : null,
                top: s.scrollTop, height: s.clientHeight, total: s.scrollHeight,
                outerTop: s.parentElement.scrollTop };
        })()`;
        try {
            await until(`(({active,y}) => active && y !== null && y >= -1 && y < 85)(${geometry})`,
                `did not scroll to ${period} (chunk ${index})`);
        } catch (error) {
            throw new Error(`${error.message}: ${JSON.stringify(await js(geometry))}`);
        }
    }

    const errors = [];
    const verify = async fn => { try { await fn(); } catch (error) { errors.push(error.message); } };
    await verify(async () => {
        await click('#thread-tab-graph');
        assert.equal(await js(`getComputedStyle(memoFixture('.graph-header')).webkitAppRegion`), 'no-drag', 'graph header must mask the window drag region');
    });
    await verify(async () => {
        await until(`memoFixture('#thread-tab-graph').getAttribute('aria-selected') === 'true'`, 'graph tab click did not land');
        assert.equal(await js(`getComputedStyle(memoFixture('#thread-overlay')).display`), 'none', 'reader still covers the canvas');
        assert.equal(await js(`document.elementFromPoint(30, innerHeight / 2).id`), 'neural-canvas');
        await click('#thread-tab-queue');
        await until(`memoFixture('#thread-overlay').dataset.mode === 'queue'`, 'queue tab click did not land');
    });
    await click('#thread-tab-reader');
    await verify(async () => {
        await until(`memoFixture('#thread-tab-reader').getAttribute('aria-selected') === 'true'`, 'reader tab click did not land');
        assert.equal(await js(`memoFixture('[data-reader-idx="52"]') === null`), true, 'target must start beyond page one');
        await month('2026-09', 52);
        await click('#thread-reader-compact');
        await until(`memoFixture('#thread-chunks').classList.contains('compact-mode')`, 'compact toggle did not land');
        await month('2026-03', 4);
        await month('2026-09', 52);
        await click('#thread-reader-compact');
        await until(`!memoFixture('#thread-chunks').classList.contains('compact-mode')`, 'expand toggle did not land');
        await month('2026-04', 16);
    });
    assert.deepEqual(errors, []);
    console.log('PASS: standalone hit targets, graph/queue/reader switching, paged month navigation in compact and expanded modes');
}

app.whenReady().then(run).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
});
