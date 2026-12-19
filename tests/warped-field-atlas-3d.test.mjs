import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { buildLayout, createPicker } from '../modules/warpedFieldAtlas/renderer/layout-3d.mjs';
import { mountAtlas } from '../modules/warpedFieldAtlas/renderer/atlas-app.js';

const pi = Math.PI, tau = 2 * pi;
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('12 圈球面螺旋：原半径、南北极、旋向和周期；不读二维展开坐标', () => {
    const angle = [0, tau, Math.fround(tau), pi, pi / 24, -pi / 2, tau + pi / 24, pi / 24 + tau / 12];
    const radius = angle.map((_, i) => 0.35 + i * 0.04);
    const ids = angle.map((_, i) => i);
    const f = { angle, radius, ids, count: angle.length };
    for (const key of ['shown', 'wx', 'wy']) Object.defineProperty(f, key, { get() { throw new Error(key); } });
    const { xyz, indices } = buildLayout(Object.freeze(f));
    assert.equal(indices.length, f.count);
    for (const i of indices) {
        const radialErr = Math.abs(Math.hypot(...xyz.slice(i * 3, i * 3 + 3)) - radius[i]);
        assert.ok(radialErr < 1e-7, `Float32 radial error ${radialErr} >= 1e-7`);
    }
    close(xyz[1], -radius[0]);
    close(xyz[4], radius[1]);
    close(xyz[7], radius[2]);
    close(xyz[11], -radius[3]);
    close(xyz[16], 0.5 * radius[5]);
    for (const i of [4, 6, 7]) {
        assert.ok(xyz[3 * i] > 0);
        close(xyz[3 * i + 2], 0);
    }
    close(xyz[13] / radius[4], xyz[19] / radius[6]);
    close(xyz[22] / radius[7] - xyz[13] / radius[4], 1 / 6);
});

test('空场、缺失 ID、无效坐标不占命中位置，零半径保留原下标', () => {
    const layout = buildLayout({ count: 8, angle: [0, null, 1, 2, 3, 4, NaN, 5],
        ids: [null, 1, 2, 3, 4, 5, 6, 7], radius: [0, 1, -1, Infinity, null, 0, 1, 0.4] });
    assert.deepEqual([...layout.indices], [5, 7]);
    assert.ok(layout.xyz.every(Number.isFinite));
    assert.equal(buildLayout({ count: 0 }).indices.length, 0);
});

test('屏幕网格跨格拾取；同像素近端优先，悬停与点击一致；缩放后网格失效', () => {
    const xyz = new Float32Array(3 * 18);
    xyz[2] = 0.2;
    xyz[5] = xyz[8] = -0.3;
    xyz[45] = 2;
    xyz[48] = 0.19;
    xyz[51] = 0.21;
    const grid = createPicker({ xyz, indices: Uint32Array.from({ length: 18 }, (_, i) => i), valid: new Uint8Array(18).fill(1) }, 10);
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    grid.update(matrix, 100, 100);
    assert.equal(grid.inspect().nodesOnScreen, 17);
    const hit = grid.pick(50, 50);
    assert.equal(hit.total, 16);
    assert.equal(hit.indices.length, 12);
    assert.deepEqual(hit.indices.slice(0, 2), [1, 2]);
    assert.deepEqual(grid.pick(50, 50, 1).indices, [1]);
    assert.equal(grid.pick(49, 50).total, 15);
    matrix[12] = 0.5;
    grid.update(matrix, 200, 100);
    assert.equal(grid.pick(50, 50).total, 0);
    assert.equal(grid.pick(150, 50).total, 15);
    assert.deepEqual(grid.position(0), { x: 150, y: 50 });
});

function snapshot(ids = [10, 11, 12]) {
    return {
        count: 3, ids, labels: ['甲', '乙', '丙'], group: [0, 0, 1], angle: [1, 1, 3], radius: [0.45, 0.45, 0.6],
        radiusRange: [0.35, 0.65], flags: [0, 0, 0], outside: [{ name: '场外', id: 99 }],
        groups: [{ label: '团甲', start: 1, end: 1, count: 2 }, { label: '团乙', start: 3, end: 3, count: 1 }],
        snapshot: { current: true, degree: 1, dimension: 32 }, distanceCheck: { ok: true, identical: 3 },
        geometry: { kappa: 2, phi0: 1.5, alpha: 0.15 },
    };
}
function tag(id) {
    const index = id === 99 ? null : id - 10;
    return { kind: 'tag', index, id, name: '节点' + id, inField: index != null, group: 0, radius: 0.45,
        navigation: [1, 2, -1, 100, null], chunks: { total: 0, rows: [] },
        river: { incoming: [{ index: 2, name: '丙', id: 12, weight: 1 }, { index: 1, id: 88, weight: 1 }],
            outgoing: [{ index: 2, id: 12, weight: 0.5 }, { index: null, id: 99, weight: 1 }] } };
}
const result = id => ({ query: { id, index: id - 10, radius: 0.45, label: '乙' }, theta: [10, 0, 20], distance: [2, 0, 1], contours: [] });
const status = { fields: { tag: { available: true }, chunk: { available: true } } };

function mount(t, routes, gl = false) {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const win = dom.window, doc = win.document, calls = [];
    const frames = new Set();
    win.requestAnimationFrame = callback => { frames.add(callback); return callback; };
    win.cancelAnimationFrame = callback => frames.delete(callback);
    win.ResizeObserver = class { observe() {} disconnect() {} };
    win.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 800, height: 600, left: 0, top: 0 });
    const ctx = new Proxy({ measureText: text => ({ width: text.length * 10 }) }, { get: (o, key) => o[key] ?? (() => {}) });
    const proto = win.HTMLCanvasElement.prototype;
    proto.setPointerCapture = () => {};
    proto.hasPointerCapture = () => false;
    proto.getContext = function (type) {
        if (type === '2d') return ctx;
        assert.equal(type, 'webgl2');
        assert.equal(this.className, 'wa-3d');
        return gl ? { isContextLost: () => false } : null;
    };
    const stripScope = route => route.replace(/([?&])scope=diary(&|$)/, (_, sep, end) => (end ? sep : ''));
    const atlas = mountAtlas(doc.querySelector('main'), { async get(route) {
        const clean = stripScope(route);
        calls.push(clean);
        if (clean === '/status') return routes[clean] ?? status;
        assert.ok(clean in routes, route);
        return routes[clean];
    } });
    const q = selector => doc.querySelector(selector);
    const click = label => {
        const b = [...doc.querySelectorAll('button')].find(item => item.textContent === label);
        assert.ok(b, label);
        b.click();
        atlas.flush();
    };
    t.after(() => { atlas.dispose(); win.close(); });
    return { atlas, win, doc, q, click, calls, frames };
}

test('跨场请求合并，回切后旧场失败、旧节点和过期查询都不能覆盖当前状态', async t => {
    const slow = Promise.withResolvers(), old = Promise.withResolvers(), query = Promise.withResolvers();
    const { atlas, click, q, calls } = mount(t, {
        '/field/tag': snapshot(), '/field/chunk': slow.promise,
        '/field/tag/node/10': old.promise, '/field/tag/node/11': tag(11), '/field/tag/query?node=11': query.promise,
    });
    await tick();
    const reading = atlas.select('tag', 10);
    click('Chunk 场');
    click('Tag 场');
    click('Chunk 场');
    click('Tag 场');
    await tick();
    await atlas.select('tag', 11);
    const running = atlas.runQuery(11);
    click('全景');
    slow.reject(new Error('旧场失败'));
    old.resolve(tag(10));
    query.resolve(result(11));
    await Promise.all([reading, running]);
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().view, 'panorama');
    assert.equal(q('.wa-name').textContent, '节点11');
    assert.equal(q('.wa-message').hidden, true);
    assert.equal(calls.filter(x => x === '/field/chunk').length, 1);
    assert.equal(calls.filter(x => x === '/field/tag').length, 1);
});

test('跨场详情跳转等待快照期间切回，旧跳转不发详情请求；空场可切回', async t => {
    const slow = Promise.withResolvers();
    const { atlas, click, q, calls } = mount(t, { '/field/tag': snapshot(), '/field/chunk': slow.promise });
    await tick();
    const reading = atlas.select('chunk', 42);
    click('Tag 场');
    slow.resolve({ count: 0 });
    await reading;
    assert.equal(atlas.inspect().selected, null);
    assert.deepEqual(calls, ['/status', '/field/tag', '/field/chunk']);
    click('Chunk 场');
    await tick();
    atlas.flush();
    assert.match(q('.wa-message').textContent, /没有节点/);
    const canvas = q('.wa-stage canvas');
    canvas.dispatchEvent(new canvas.ownerDocument.defaultView.WheelEvent('wheel', { deltaY: 50 }));
    assert.equal(atlas.inspect().camera, null);
    click('三维');
    assert.equal(q('.wa-3d'), null);
    click('二维');
    click('Tag 场');
    assert.equal(atlas.inspect().nodesOnScreen, 3);
});

test('错误下标和失效详情显式提示；场外节点可看详情，不伪造场内选中', async t => {
    const { atlas, q } = mount(t, { '/field/tag': snapshot(), '/field/tag/node/10': { ...tag(10), index: 1 },
        '/field/tag/node/99': tag(99), '/field/tag/node/11': null });
    await tick();
    await atlas.select('tag', 10);
    assert.match(q('.wa-side').textContent, /过期/);
    await atlas.select('tag', 11);
    assert.match(q('.wa-side').textContent, /过期/);
    await atlas.select('tag', 99);
    assert.ok(atlas.inspect().selected.outside);
    assert.match(q('.wa-side').textContent, /未进入双曲场/);
});

test('消息查询可以没有场内下标，二维返回保留原镜头和展开', async t => {
    const data = result(11);
    data.query = { message: '示例消息', index: -1, label: '示例', radius: 0.4 };
    const { atlas, click, q } = mount(t, { '/field/tag': snapshot(), '/field/tag/node/11': tag(11), '/field/tag/query?message=abc12345': data });
    await tick();
    atlas.focus(0);
    atlas.flush();
    await atlas.select('tag', 11);
    const before = atlas.inspect().camera;
    await atlas.runQuery({ message: 'abc12345' });
    atlas.flush();
    assert.equal(atlas.inspect().view, 'query');
    assert.match(q('.wa-side').textContent, /查询 · 对话消息/);
    click('回到全景');
    assert.equal(atlas.inspect().focus, 0);
    assert.deepEqual(atlas.inspect().camera, before);
});

test('状态失败允许手动选场重试；只提供 Chunk 的快照不会误读 Tag', async t => {
    const retry = mount(t, { '/status': Promise.reject(new Error('状态不可用')), '/field/tag': snapshot() });
    await tick();
    retry.atlas.flush();
    assert.match(retry.q('.wa-message').textContent, /状态不可用/);
    retry.click('Tag 场');
    await tick();
    retry.atlas.flush();
    assert.equal(retry.atlas.inspect().nodesOnScreen, 3);
    const chunk = mount(t, {
        '/status': { fields: { tag: { available: false, reason: '没有 Tag' }, chunk: { available: true } } },
        '/field/chunk': snapshot([20, 21, 22]),
    });
    await tick();
    chunk.atlas.flush();
    assert.equal(chunk.atlas.inspect().kind, 'chunk');
    chunk.click('Tag 场');
    assert.match(chunk.q('.wa-message').textContent, /没有 Tag/);
    assert.deepEqual(chunk.calls, ['/status', '/field/chunk']);
});

test('dispose 后迟到的状态响应不会拉场、重挂 DOM 或排帧', async t => {
    const pending = Promise.withResolvers();
    const { atlas, calls, q, frames } = mount(t, { '/status': pending.promise });
    atlas.dispose();
    pending.resolve(status);
    await tick();
    assert.deepEqual(calls, ['/status']);
    assert.equal(q('.wa-root'), null);
    assert.equal(frames.size, 0);
});

// 只替换 GPU 出口，仍用本地 r166 的场景、材质、几何、相机和矩阵。
// 实际着色器和 readPixels 由同目录的 Electron 冒烟覆盖。
test('三维按需加载、相机隔离、拾取与真实连线、查询切换、隐藏停帧和失败回退', async t => {
    let loads = 0;
    const vendor = new URL('../vendor/three.module.js', import.meta.url).href;
    const spy = `
        export * from '${vendor}';
        export class WebGLRenderer {
            debug = {};
            constructor({ canvas }) { this.canvas = canvas; canvas.renderer = this; }
            setDrawingBufferSize(w, h, ratio) { this.canvas.width = w * ratio; this.canvas.height = h * ratio; }
            render(scene, camera) {
                scene.updateMatrixWorld();
                camera.updateMatrixWorld();
                this.scene = scene;
            }
            dispose() { this.disposed = true; }
            forceContextLoss() { this.lost = true; }
        }
    `;
    const hook = registerHooks({ resolve(name, context, next) {
        if (context.parentURL?.endsWith('/atlas-3d.mjs') && name.endsWith('/vendor/three.module.js')) {
            loads++;
            return { url: 'data:text/javascript,' + encodeURIComponent(spy), shortCircuit: true };
        }
        return next(name, context);
    } });
    t.after(() => hook.deregister());
    const f = snapshot();
    const second = tag(11);
    second.chunks = { total: 1, rows: [{ id: 22, index: 2, diary: '合成', path: 'sample.txt', text: '片段' }] };
    const { atlas, calls, click, doc, frames, q, win } = mount(t, {
        '/field/tag': f, '/field/tag/node/10': tag(10), '/field/tag/node/11': second,
        '/field/chunk': snapshot([20, 21, 22]),
        '/field/chunk/node/22': { kind: 'chunk', id: 22, index: 2, inField: true, group: 1, diary: '合成', path: 'sample.txt',
            text: '片段', navigation: [0, 1, 99], tags: [{ id: 11, index: 1, name: '乙' }] },
        '/field/tag/query?node=11': result(11),
    }, true);
    await tick();
    atlas.focus(1);
    atlas.flush();
    const saved = [f.shown.slice(), f.wx.slice(), f.wy.slice()];
    const oldCamera = atlas.inspect().camera;
    assert.equal(loads, 0);
    click('三维');
    click('二维');
    await import('../modules/warpedFieldAtlas/renderer/atlas-3d.mjs');
    atlas.flush();
    assert.equal(loads, 1);
    assert.equal(q('.wa-3d'), null);
    click('三维');
    const canvas = q('.wa-3d');
    assert.ok(canvas && q('.wa-stage canvas').hidden && q('.wa-mini').hidden);
    const [cloud, lines] = canvas.renderer.scene.children;
    assert.ok(cloud.isPoints && lines.isLineSegments);
    assert.equal(cloud.geometry.index.count, 3);
    assert.equal(atlas.inspect().focus, null);
    const first = atlas.positionOf(0);
    const send = type => canvas.dispatchEvent(new win.PointerEvent(type, { pointerId: 1, clientX: first.x, clientY: first.y }));
    send('pointermove');
    atlas.flush();
    assert.equal(atlas.inspect().hover, 0);
    assert.deepEqual(calls, ['/status', '/field/tag']);
    send('pointerdown');
    send('pointerup');
    await tick();
    atlas.flush();
    // Phase 1.5：点击同坐标 2 颗重合星时先开候选透镜，确认前不选中、不发详情请求。
    assert.equal(atlas.inspect().selected, null);
    assert.equal(atlas.inspect().lens.total, 2);
    assert.equal(calls.length, 2, '打开候选透镜前严禁触发详情请求');
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: '1', bubbles: true }));
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().lens, null);
    assert.equal(atlas.inspect().selected.id, 10);
    assert.equal(atlas.inspect().edges, 1);
    assert.equal(q('.wa-relations .wa-static .wa-num').textContent, '已过期');
    assert.deepEqual([...lines.geometry.attributes.position.array], [...cloud.geometry.attributes.position.array.slice(0, 3),
        ...cloud.geometry.attributes.position.array.slice(6)]);
    const geometry = lines.geometry;
    q('.wa-relations button').dispatchEvent(new win.PointerEvent('pointerover', { bubbles: true }));
    atlas.flush();
    assert.equal(lines.geometry, geometry);
    assert.equal(geometry.attributes.color.getW(0), 1);
    assert.equal(q('.wa-3d-hover span').textContent, '丙');
    assert.equal(calls.length, 3);
    const yaw = atlas.inspect().camera.yaw;
    send('pointerdown');
    canvas.dispatchEvent(new win.PointerEvent('pointermove', { pointerId: 1, clientX: first.x + 40, clientY: first.y + 12 }));
    send('pointerup');
    atlas.flush();
    assert.notEqual(atlas.inspect().camera.yaw, yaw);
    assert.equal(calls.length, 3, '拖动不触发详情');
    const anchor = atlas.positionOf(0);
    canvas.dispatchEvent(new win.WheelEvent('wheel', { clientX: anchor.x, clientY: anchor.y, deltaY: -100 }));
    atlas.flush();
    assert.ok(atlas.inspect().camera.zoom > 1);
    assert.ok(Math.hypot(atlas.positionOf(0).x - anchor.x, atlas.positionOf(0).y - anchor.y) < 1);
    win.devicePixelRatio = 2;
    win.dispatchEvent(new win.Event('resize'));
    atlas.flush();
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);
    click('导航');
    assert.equal(atlas.inspect().edges, 2);
    click('不画');
    assert.equal(atlas.inspect().edges, 0);
    const input = q('.wa-search input');
    input.value = '乙';
    input.dispatchEvent(new win.Event('input'));
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().selected.id, 11);
    assert.deepEqual(atlas.positionOf(1), { x: 400, y: 300 });
    click('聚焦话题团');
    assert.equal(atlas.inspect().focus, 0);
    const colors = cloud.geometry.attributes.tint.array.slice();
    doc.body.classList.add('light-theme');
    atlas.refreshTheme();
    atlas.flush();
    assert.notDeepEqual(cloud.geometry.attributes.tint.array, colors);
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
    atlas.refreshTheme();
    assert.equal(frames.size, 0);
    assert.ok(canvas.hidden);
    Object.defineProperty(doc, 'hidden', { value: false });
    doc.dispatchEvent(new win.Event('visibilitychange'));
    atlas.flush();
    assert.ok(!canvas.hidden);
    click('二维');
    assert.equal(atlas.inspect().focus, 1);
    assert.deepEqual([f.shown, f.wx, f.wy], saved);
    assert.deepEqual(atlas.inspect().camera, oldCamera);
    click('三维');
    await atlas.runQuery(11);
    atlas.flush();
    assert.ok(canvas.hidden && q('.wa-dimension').hidden);
    assert.deepEqual(atlas.inspect().query.top, [12, 10]);
    click('黎曼切片');
    assert.match(q('.wa-plate-note').textContent, /黎曼/);
    click('坐标图');
    click('回到全景');
    assert.equal(q('.wa-3d'), canvas);
    assert.ok(!canvas.hidden);
    click('共现');
    q('.wa-side .wa-stack').click();
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().kind, 'chunk');
    assert.equal(atlas.inspect().selected.id, 22);
    assert.equal(atlas.inspect().edges, 2);
    assert.deepEqual(atlas.positionOf(2), { x: 400, y: 300 });
    q('.wa-side .wa-list button').click();
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().kind, 'tag');
    assert.equal(atlas.inspect().selected.id, 11);
    assert.equal(atlas.inspect().edges, 1);
    assert.equal(calls.filter(x => x === '/field/tag').length, 1);
    assert.equal(calls.filter(x => x === '/field/chunk').length, 1);
    const warnings = t.mock.method(console, 'warn', () => {});
    canvas.dispatchEvent(new win.Event('webglcontextlost'));
    atlas.flush();
    assert.equal(warnings.mock.callCount(), 1);
    assert.ok(canvas.renderer.disposed && canvas.renderer.lost);
    assert.equal(atlas.inspect().dimension, '2d');
    assert.equal(q('.wa-3d'), null);
    assert.match(q('.wa-plate-note').textContent, /回到二维/);
    click('三维');
    const retry = q('.wa-3d');
    assert.ok(retry && retry !== canvas);
    atlas.dispose();
    assert.ok(retry.renderer.disposed);
    assert.equal(frames.size, 0);

    const noGL = mount(t, { '/field/tag': snapshot() });
    await tick();
    noGL.click('三维');
    await tick(); // 即使命中 ESM 缓存，独立挂载的 import() 也异步完成。
    noGL.atlas.flush();
    noGL.atlas.flush(); // 回退后安排的二维帧
    assert.equal(warnings.mock.callCount(), 2);
    assert.equal(noGL.atlas.inspect().dimension, '2d');
    assert.equal(noGL.atlas.inspect().nodesOnScreen, 3);
    assert.equal(noGL.q('.wa-3d'), null);
});
