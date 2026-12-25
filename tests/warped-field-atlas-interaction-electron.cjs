'use strict';

// 双曲场图的图上交互：指针高亮图层、右键平移与框选放大、选点不闪、回到上一个节点、查询视图保持滚动位置、思维簇开关。
// 用仓库里的 Electron 运行，不是 node --test：
//   node_modules/electron/dist/electron tests/warped-field-atlas-interaction-electron.cjs
// 窗口不显示；数据全部是这里合成的，不连后端。
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-interaction-')));

const SETUP = `(async () => {
    window.__warpedFieldAtlas?.dispose();
    const { mountAtlas } = await import('./atlas-app.js');
    const host = document.createElement('div');
    host.style.height = '100vh';
    document.body.replaceChildren(host);
    const all = Array.from({ length: 80 }, (_, i) => i + 1);
    window.requests = [];
    window.heldDetails = null;      // 设成数组以后，节点详情先扣着，等 releaseDetails() 再返回
    window.releaseDetails = () => { const held = heldDetails || []; heldDetails = null; held.forEach(resolve => resolve()); };
    window.clusterNodes = 30;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const idsOf = route => (route.includes('scope=diary') ? all.slice(0, 50) : all);
    const radiusOf = id => 0.4 + (id % 5) * 0.05;
    const messages = Array.from({ length: 40 }, (_, i) => ({
        hash: 'fixture-' + String(i).padStart(4, '0'), at: 1700000000000, text: ('合成消息 ' + i + ' ').repeat(12),
    }));
    window.atlas = mountAtlas(host, { async get(route) {
        requests.push(route);
        if (route === '/status') return { fields: { tag: { available: true }, chunk: { available: true } }, messages: { available: true } };
        if (route.startsWith('/messages')) return { rows: messages };
        const ids = idsOf(route);
        const chunk = route.startsWith('/field/chunk');
        const diaryOf = id => id % 2 ? 'Maple' : 'Pine';
        if (route.includes('/query?')) return {
            query: { id: ids[0], index: 0, label: '节点 ' + ids[0], radius: radiusOf(ids[0]) },
            theta: ids.map((_, i) => i * 2), distance: ids.map((_, i) => i * 0.1), contours: [],
        };
        if (route.includes('/node/')) {
            const id = Number(route.split('?')[0].split('/').pop());
            if (heldDetails) await new Promise(resolve => heldDetails.push(resolve));
            if (chunk) return { id, kind: 'chunk', inField: true, index: ids.indexOf(id), group: 0, radius: radiusOf(id),
                diary: diaryOf(id), path: id + '.txt', text: 'Sample ' + id, navigation: [], tags: [], flags: 0 };
            return { id, kind: 'tag', name: '节点 ' + id, inField: true, index: ids.indexOf(id), group: 0, radius: radiusOf(id),
                quantile: 0.5, residual: 1, flags: 0, navigation: [], river: { incoming: [], outgoing: [] }, chunks: { total: 0, rows: [] } };
        }
        return { ids, count: ids.length, labels: ids.map(id => '节点 ' + id), angle: ids.map(id => id * 0.07), radius: ids.map(radiusOf),
            radiusRange: [0.35, 0.65], flags: ids.map(() => 0), group: ids.map(() => 0), groups: chunk ? [{ start: 0, end: 6, label: 'Maple / Pine', count: ids.length,
                sources: ['Maple', 'Pine'].map(diary => ({ diary, count: ids.length / 2 })) }] : [], outside: [],
            ...(chunk ? { diaries: ids.map(diaryOf) } : {}),
            snapshot: { degree: 8, dimension: 16, current: true }, distanceCheck: { ok: true, identical: 1 }, clusterNodes: window.clusterNodes };
    } });
    window.side = host.querySelector('.wa-side');
    window.base = host.querySelector('.wa-stage canvas:not(.wa-hover-layer):not(.wa-mini)');
    window.layer = host.querySelector('.wa-stage canvas.wa-hover-layer');
    window.settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // 底图每画一帧清一次画布：数清了几次，就知道底图重画了几次。
    window.baseDraws = 0;
    const context = base.getContext('2d');
    const clear = context.clearRect.bind(context);
    context.clearRect = (...args) => { baseDraws += 1; clear(...args); };
    window.layerInk = () => {
        const data = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height).data;
        let ink = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i]) ink += 1;
        return ink;
    };
    window.at = index => { const r = base.getBoundingClientRect(); const p = atlas.positionOf(index); return [r.left + p.x, r.top + p.y]; };
    window.blank = () => { const r = base.getBoundingClientRect(); return [r.left + 12, r.bottom - 12]; };
    window.press = text => [...document.querySelectorAll('.wa-root button')].find(b => b.textContent.includes(text)).click();
    for (let i = 0; i < 100 && !atlas.inspect().camera; i++) await wait(20);
    await document.fonts.ready;
    atlas.flush();
    await settle();
})()`;

async function run() {
    const win = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: { sandbox: true, backgroundThrottling: false } });
    try {
        await win.loadFile(path.join(__dirname, '../modules/warpedFieldAtlas/renderer/window.html'));
        const wc = win.webContents;
        const js = code => wc.executeJavaScript(code);
        await js(SETUP);
        wc.debugger.attach('1.3');
        const mouse = (type, [x, y], button = 'none', buttons = 0, shift = false) => wc.debugger.sendCommand('Input.dispatchMouseEvent',
            { type, x, y, button, buttons, modifiers: shift ? 8 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
        const click = async point => {
            await mouse('mousePressed', point, 'left', 1);
            await mouse('mouseReleased', point, 'left', 0);
            await js('settle()');
        };
        const inspect = () => js('atlas.inspect()');
        const camera = async () => (await inspect()).camera;
        const selectedId = async () => (await inspect()).selected?.id ?? null;
        const boxShown = () => js('!document.querySelector(".wa-zoom-box").hidden');
        const sideText = () => js('side.textContent');
        const shift = ([x, y], dx, dy) => [x + dx, y + dy];

        // 一、默认不画思维簇：场的请求带 scope=diary，只画出 50 个节点；后端报告了思维簇节点数，概览里有开关。
        assert.ok((await js('requests.slice()')).includes('/field/tag?scope=diary'));
        assert.equal((await inspect()).nodesOnScreen, 50);
        assert.match(await sideText(), /画出思维簇的节点30/);

        // 窗口里的第一个动作就是右键拖动：这时指针捕获可能刚拿到就丢，平移不能因此中断。
        const first = await camera();
        await mouse('mousePressed', [500, 500], 'right', 2);
        await mouse('mouseMoved', [560, 540], 'none', 2);
        await mouse('mouseReleased', [560, 540], 'right', 0);
        const moved = await camera();
        assert.ok(Math.abs(moved.x - first.x - 60) < 1 && Math.abs(moved.y - first.y - 40) < 1, '第一个动作是右键拖动时也能平移');
        await js('press("复位")');
        await js('settle()');

        // 二、指针高亮：只画在上面那一层，底图不重画；指针移开后那一层清空。
        await mouse('mouseMoved', await js('at(20)'));
        await js('settle()');
        assert.equal((await inspect()).hover, 20);
        assert.ok(await js('layerInk()') > 0, '指针下面的节点画在高亮图层上');
        const drawsBefore = await js('baseDraws');
        await mouse('mouseMoved', await js('at(33)'));
        await js('settle()');
        assert.equal((await inspect()).hover, 33);
        assert.equal(await js('baseDraws'), drawsBefore, '换一个节点高亮时底图不重画');
        await mouse('mouseMoved', await js('blank()'));
        await js('settle()');
        assert.equal((await inspect()).hover, null);
        assert.equal(await js('layerInk()'), 0, '指针移开后高亮图层是空的');

        // 三、第一次选点：详情回来之前右侧栏还是概览，不出现“正在读取”。
        await js('heldDetails = []');
        await click(await js('at(20)'));
        assert.equal(await selectedId(), 21);
        assert.match(await sideText(), /各圈节点数/);
        assert.doesNotMatch(await sideText(), /正在读取/);
        await js('releaseDetails(); heldDetails = []');
        await delay(60);
        assert.match(await sideText(), /TAG节点 21/);
        // 改选另一个：详情回来之前还显示上一个节点的详情。
        await click(await js('at(33)'));
        assert.equal(await selectedId(), 34);
        assert.match(await sideText(), /TAG节点 21/);
        assert.doesNotMatch(await sideText(), /正在读取/);
        await js('releaseDetails()');
        await delay(60);
        assert.match(await sideText(), /TAG节点 34/);

        // 四、回到上一个节点：改选以后能回去；点空白取消选择以后能恢复；节点在画面里时镜头不动。
        assert.match(await js('document.querySelector(".wa-recover").textContent'), /上一节点节点 21/);
        await js('document.querySelector(".wa-recover button").click()');
        await delay(60);
        assert.equal(await selectedId(), 21);
        await click(await js('blank()'));
        assert.equal(await selectedId(), null);
        assert.match(await js('document.querySelector(".wa-recover").textContent'), /恢复选中节点 21/);
        const still = await camera();
        await js('document.querySelector(".wa-recover button").click()');
        await delay(60);
        assert.equal(await selectedId(), 21);
        assert.deepEqual(await camera(), still);
        assert.equal(await js('requests.some(route => route.includes("/query"))'), false, '回到上一个节点不发起查询');

        // 五、手势：右键拖动平移；按住 Shift 的左键拉框放大；拉框途中按右键取消；Shift 下的小抖动不算框。
        const start = await js('at(5)');
        const initial = await camera();
        for (const leftFirst of [false, true]) {
            await mouse('mousePressed', start, 'left', 1, true);
            await mouse('mouseMoved', shift(start, 70, 60), 'none', 1, true);
            assert.equal(await boxShown(), true);
            await mouse('mousePressed', shift(start, 70, 60), 'right', 3, true);
            assert.equal(await boxShown(), false);
            await mouse('mouseReleased', shift(start, 70, 60), leftFirst ? 'left' : 'right', leftFirst ? 2 : 1);
            await mouse('mouseMoved', shift(start, 80, 70), 'none', leftFirst ? 2 : 1);
            await mouse('mouseReleased', shift(start, 80, 70), leftFirst ? 'right' : 'left', 0);
            assert.deepEqual(await camera(), initial, '取消的框不改变镜头');
        }
        await mouse('mousePressed', start, 'left', 1, true);
        await mouse('mouseReleased', shift(start, 2, 2), 'left', 0);
        assert.deepEqual(await camera(), initial);
        assert.equal(await selectedId(), 21, '按住 Shift 的点按不改选');
        await mouse('mousePressed', start, 'right', 2);
        await mouse('mouseMoved', shift(start, 45, 30), 'none', 2);
        await mouse('mouseReleased', shift(start, 45, 30), 'right', 0);
        const panned = await camera();
        assert.equal(panned.scale, initial.scale);
        assert.ok(Math.abs(panned.x - initial.x - 45) < 1 && Math.abs(panned.y - initial.y - 30) < 1);
        await mouse('mousePressed', start, 'left', 1, true);
        await mouse('mouseMoved', shift(start, -95, -68), 'none', 1, true);
        assert.equal(await boxShown(), true);
        await mouse('mouseReleased', shift(start, -95, -68), 'left', 0);
        assert.ok((await camera()).scale > panned.scale, '框选以后放大');
        assert.equal(await boxShown(), false);
        assert.equal(await selectedId(), 21);
        await js('press("复位")');
        await js('settle()');

        // 六、查询视图：右侧栏滚到下面以后，在图上点选、点空白，滚动位置都不变；滚轮照常能滚。
        await js('atlas.runQuery(1).then(() => atlas.flush())');
        await js('settle()');
        assert.equal((await inspect()).view, 'query');
        const top = await js(`(async () => {
            const picker = side.querySelector('input[placeholder="查找对话消息"]').parentElement;
            side.scrollTop += picker.getBoundingClientRect().top - side.getBoundingClientRect().top + 150;
            await settle();
            return side.scrollTop;
        })()`);
        assert.ok(top > 200, '右侧栏已经滚到对话消息那一段');
        const sample = await js(`(() => { const r = base.getBoundingClientRect(); const s = atlas.inspect().sample; return { point: [r.left + s.x, r.top + s.y], index: s.index }; })()`);
        for (let i = 0; i < 3; i++) {
            await click(sample.point);
            await delay(40);
            assert.equal(await selectedId(), sample.index + 1);
            assert.equal(await js('side.scrollTop'), top, `点选节点（第 ${i + 1} 次）`);
        }
        await click(await js('(() => { const r = base.getBoundingClientRect(); return [r.left + 10, r.top + 10]; })()'));
        assert.equal(await selectedId(), null);
        assert.equal(await js('side.scrollTop'), top, '点空白');
        const inSide = await js('(() => { const r = side.getBoundingClientRect(); return [r.left + 50, r.top + 150]; })()');
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: inSide[0], y: inSide[1], deltaX: 0, deltaY: 120 });
        await js('settle()');
        assert.ok(await js('side.scrollTop') > top, '滚轮仍能手动滚动');

        // 七、思维簇开关：打开以后请求不带 scope，画出全部 80 个节点；后端不报告思维簇节点数时没有开关。
        await js('press("回到全景")');
        await js('settle()');
        await js('press("画出思维簇的节点")');
        await delay(80);
        await js('atlas.flush()');
        assert.equal(await js('requests.at(-1)'), '/field/tag');
        assert.equal((await inspect()).nodesOnScreen, 80);
        assert.equal(await js('[...side.querySelectorAll("button")].find(b => b.textContent.includes("画出思维簇的节点")).getAttribute("aria-pressed")'), 'true');
        await js('clusterNodes = undefined');
        await js('press("画出思维簇的节点")');
        await delay(80);
        await js('atlas.flush()');
        assert.equal(await js('requests.at(-1)'), '/field/tag?scope=diary');
        assert.doesNotMatch(await sideText(), /思维簇/);

        // 查找：输入法确认不是选点，重新筛选后回车目标必须可见。
        await js(`(() => {
            const input = document.querySelector('.wa-search input');
            window.results = document.querySelector('.wa-search-list');
            window.findNodes = value => {
                input.focus();
                input.value = value;
                input.dispatchEvent(new Event('input'));
            };
            window.searchKey = (key, extra = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra }));
            findNodes('节点');
            searchKey('Enter', { isComposing: true });
            searchKey('Enter', { keyCode: 229 });
        })()`);
        assert.equal((await inspect()).selected, null, '输入法确认不选点');
        await js(`for (let i = 0; i < 13; i++) searchKey('ArrowDown')`);
        assert.ok(await js(`results.scrollTop > 0 && results.lastChild.dataset.active === 'true'`));
        await js(`findNodes('节点 '); results.children[1].focus()`);
        assert.ok(await js(`!results.hidden && results.scrollTop === 0`));
        await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); searchKey('Enter')`);
        assert.ok(await js('results.hidden'));
        assert.equal((await inspect()).selected, null);
        await js(`document.querySelector('.wa-search input').focus(); searchKey('ArrowDown')`);
        assert.ok(await js(`!results.hidden && results.children[1].dataset.active === 'true'`));
        await js(`searchKey('Enter')`);
        assert.equal((await inspect()).selected.id, 2);
        await js(`findNodes('节点'); [...document.querySelectorAll('button')].find(b => b.textContent === 'Chunk 场').click()`);
        assert.ok(await js(`results.hidden && !document.querySelector('.wa-search input').value`));
        await js('settle()');
        await js(`press('Pine')`);
        assert.equal(await js(`side.querySelectorAll('.wa-list button').length`), 25);
        await js(`side.querySelectorAll('.wa-list button')[1].click(); settle()`);
        assert.equal(await selectedId(), 4);
        await js(`press('Maple'); settle()`);
        assert.equal(await selectedId(), null);
        await js(`press('返回全景概览'); settle()`);
        await js(`press('Pine'); side.querySelector('.wa-list button').click(); settle()`);
        assert.equal(await selectedId(), 2);
        console.log('PASS: scope default, hover layer, selection without flicker, back to previous, gestures, query scroll, cluster toggle');
    } finally {
        win.destroy();
    }
}

app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
