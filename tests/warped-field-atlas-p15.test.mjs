// Phase 1.5 专项单元测试：
// 1. 探索布局确定性、无效节点保护、未分组/空组、0/2π 接缝与航区闭合
// 2. 候选透镜完整收集（0, 1, 2, 6, 7, 12, 13, 74, 146 重合；四角、跨深度、DPR 1/2）
// 3. 74 颗同坐标叠星全 13 页枚举 + 跨页关键词过滤 + 确认前零详情请求 + 慢请求乱序防错配
// 4. 对数曲线飞行、半途拖拽/滚轮/切场/隐藏打断零回弹、reduced-motion、Esc/Home、跨场返回、River 8/N 展开
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { buildLayout, createPicker } from '../modules/warpedFieldAtlas/renderer/layout-3d.mjs';
import { buildExploreLayout } from '../modules/warpedFieldAtlas/renderer/explore-3d.mjs';
import {
    quintic,
    logZoomBridge,
    flightDuration,
    stepLod,
    sampleFlight,
    shortestYawDelta,
    createCameraController,
    HISTORY_LIMIT,
} from '../modules/warpedFieldAtlas/renderer/flight-3d.mjs';
import { mountAtlas } from '../modules/warpedFieldAtlas/renderer/atlas-app.js';

const TAU = Math.PI * 2;

function makeThreeSpyHook(t) {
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
    const hook = registerHooks({
        resolve(name, context, next) {
            if (context.parentURL?.endsWith('/atlas-3d.mjs') && name.endsWith('/vendor/three.module.js')) {
                return { url: 'data:text/javascript,' + encodeURIComponent(spy), shortCircuit: true };
            }
            return next(name, context);
        },
    });
    t.after(() => hook.deregister());
}

function mountEnv(t, routes, { reducedMotion = false, dpr = 1 } = {}) {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const win = dom.window, doc = win.document, calls = [];
    const frames = new Set();
    win.devicePixelRatio = dpr;
    win.matchMedia = query => ({ matches: reducedMotion && query.includes('prefers-reduced-motion') });
    win.requestAnimationFrame = callback => { frames.add(callback); return callback; };
    win.cancelAnimationFrame = callback => frames.delete(callback);
    win.ResizeObserver = class { observe() {} disconnect() {} };
    win.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 800, height: 600, left: 0, top: 0 });
    const ctx = new Proxy({ measureText: text => ({ width: String(text).length * 7 }) }, { get: (o, key) => o[key] ?? (() => {}) });
    const proto = win.HTMLCanvasElement.prototype;
    proto.setPointerCapture = () => {};
    proto.hasPointerCapture = () => false;
    proto.releasePointerCapture = () => {};
    proto.getContext = function (type) {
        if (type === '2d') return ctx;
        if (type === 'webgl2') return { isContextLost: () => false };
        return null;
    };
    const status = { fields: { tag: { available: true }, chunk: { available: true } } };
    const stripScope = route => route.replace(/([?&])scope=diary(&|$)/, (_, sep, end) => (end ? sep : ''));
    const atlas = mountAtlas(doc.querySelector('main'), {
        async get(route) {
            const clean = stripScope(route);
            calls.push(clean);
            if (clean === '/status') return routes[clean] ?? status;
            if (typeof routes === 'function') return routes(clean);
            assert.ok(clean in routes, `unexpected route: ${route}`);
            const entry = routes[clean];
            return typeof entry === 'function' ? entry(clean) : entry;
        },
    });
    const q = sel => doc.querySelector(sel);
    const qAll = sel => [...doc.querySelectorAll(sel)];
    const click = label => {
        const b = qAll('button').find(item => item.textContent.trim() === label);
        assert.ok(b, `button not found: ${label}`);
        b.click();
        atlas.flush();
    };
    t.after(() => { atlas.dispose(); win.close(); });
    return { atlas, win, doc, q, qAll, click, calls, frames };
}

test('探索布局确定性：逐字节一致、不改原数组、无效节点不落原点、航区计数严格闭合', () => {
    // 含跨 0/2π 接缝的大团（600 节点 -> 3 航区）、单航区小团（40 节点）、空团、未知组、无效坐标节点
    const count = 650;
    const ids = [];
    const labels = [];
    const group = [];
    const angle = [];
    const radius = [];
    const flags = [];
    const quantile = [];
    for (let i = 0; i < count; i++) {
        ids.push(1000 + i);
        labels.push(`节点-${i}`);
        flags.push(i % 50 === 0 ? 1 : 0);
        quantile.push((i % 100) / 100);
        if (i < 600) {
            group.push(0);
            // 跨 0/2π 接缝分布：一半在 [0, 0.3]，一半在 [2π-0.3, 2π)
            angle.push(i < 300 ? (i / 300) * 0.3 : TAU - 0.3 + ((i - 300) / 300) * 0.29);
            radius.push(0.35 + 0.3 * ((i * 37) % 100) / 100);
        } else if (i < 640) {
            group.push(1);
            angle.push(2.0 + ((i - 600) / 40) * 0.5);
            radius.push(0.45);
        } else if (i < 645) {
            // 未知组 -> 未分组
            group.push(999);
            angle.push(4.0 + (i - 640) * 0.05);
            radius.push(0.5);
        } else {
            // 5 个无效节点（缺失 ID / NaN / 负半径）
            group.push(0);
            angle.push(i === 646 ? NaN : 1.0);
            radius.push(i === 647 ? -0.1 : i === 648 ? Infinity : 0.4);
            if (i === 645 || i === 649) ids[i] = null;
        }
    }
    const groups = [
        { label: '大团', start: 0, end: 1, count: 600 },
        { label: '小团', start: 2, end: 2.5, count: 40 },
        { label: '空团', start: 3, end: 3, count: 0 },
    ];
    const field = { count, ids, labels, group, angle, radius, flags, quantile, groups };
    for (const forbidden of ['shown', 'wx', 'wy']) {
        Object.defineProperty(field, forbidden, { get() { throw new Error(`must not read ${forbidden}`); } });
    }
    const snapBefore = {
        angle: angle.slice(),
        radius: radius.slice(),
        group: group.slice(),
        ids: ids.slice(),
    };

    const a = buildExploreLayout(field);
    const b = buildExploreLayout(field);

    // 原始数组一字未改
    assert.deepEqual(angle, snapBefore.angle);
    assert.deepEqual(radius, snapBefore.radius);
    assert.deepEqual(group, snapBefore.group);
    assert.deepEqual(ids, snapBefore.ids);

    // 逐字节确定性一致
    assert.deepEqual(new Uint8Array(a.xyz.buffer), new Uint8Array(b.xyz.buffer));
    assert.deepEqual(a.valid, b.valid);
    assert.deepEqual(a.indices, b.indices);
    assert.deepEqual(a.nodeGalaxy, b.nodeGalaxy);
    assert.deepEqual(a.nodeSector, b.nodeSector);

    // 无效节点排除，validCount === 645
    assert.equal(a.indices.length, 645);
    for (let i = 645; i < 650; i++) {
        assert.equal(a.valid[i], 0);
        assert.equal(a.nodeGalaxy[i], -1);
    }

    // 空团不生成星系，未知组归入「未分组」
    assert.equal(a.galaxies.length, 3);
    assert.ok(!a.galaxyByGroup.has(2), '空团不设可点击目标');
    assert.equal(a.galaxyByGroup.get(-1).label, '未分组');
    assert.equal(a.galaxyByGroup.get(-1).count, 5);

    // 航区切分：600 -> ceil(600/240)=3 个航区；40 -> 1 个航区 (singleSector)
    const big = a.galaxyByGroup.get(0);
    assert.equal(big.sectors.length, 3);
    assert.equal(big.singleSector, false);
    assert.equal(big.sectors.reduce((s, sec) => s + sec.count, 0), 600);
    assert.equal(big.sectors[0].label, '01 区');
    assert.equal(big.sectors[0].title, `01 区 · ${big.sectors[0].count}`);

    const small = a.galaxyByGroup.get(1);
    assert.equal(small.sectors.length, 1);
    assert.equal(small.singleSector, true);
    assert.equal(small.sectors[0].count, 40);

    // 总星系节点数严格闭合
    assert.equal(a.galaxies.reduce((s, g) => s + g.count, 0), a.indices.length);
});

test('pickAll 完备性：0/1/2/6/7/12/13/74/146 重合、视窗四角、跨深度与零重复', () => {
    const counts = [0, 1, 2, 6, 7, 12, 13, 74, 146];
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    for (const n of counts) {
        const xyz = new Float32Array(3 * n);
        const valid = new Uint8Array(n).fill(1);
        const indices = Uint32Array.from({ length: n }, (_, i) => i);
        for (let i = 0; i < n; i++) {
            // 同像素中心，跨不同深度 z ∈ [-0.8, 0.8]（越负越近）
            xyz[3 * i] = 0;
            xyz[3 * i + 1] = 0;
            xyz[3 * i + 2] = 0.8 - (i / Math.max(1, n)) * 1.6;
        }
        const picker = createPicker({ xyz, valid, indices }, 10);
        picker.update(identity, 400, 300);
        const hit = picker.pickAll(200, 150);
        assert.equal(hit.total, n, `count=${n}`);
        assert.equal(hit.indices.length, n, `零截断 count=${n}`);
        assert.equal(new Set(hit.indices).size, n, `零重复 count=${n}`);
        if (n >= 2) {
            // z 最小的（下标最大 n-1）应排最前，与 pick(..., 1) 一致
            assert.equal(hit.indices[0], n - 1);
            assert.equal(picker.pick(200, 150, 1).indices[0], n - 1);
        }
    }

    // 视窗四角拾取验证：(0,0), (400,0), (0,300), (400,300)
    const corners = [
        [-1, 1, 0],   // 左上 (0, 0)
        [1, 1, 0],    // 右上 (400, 0)
        [-1, -1, 0],  // 左下 (0, 300)
        [1, -1, 0],   // 右下 (400, 300)
    ];
    const xyz = new Float32Array(corners.flat());
    const picker = createPicker({ xyz, valid: new Uint8Array(4).fill(1), indices: Uint32Array.from([0, 1, 2, 3]) }, 10);
    picker.update(identity, 400, 300);
    assert.deepEqual(picker.pickAll(0, 0).indices, [0]);
    assert.deepEqual(picker.pickAll(400, 0).indices, [1]);
    assert.deepEqual(picker.pickAll(0, 300).indices, [2]);
    assert.deepEqual(picker.pickAll(400, 300).indices, [3]);
});

test('飞行状态机：五次步阶、对数缩放拉远曲线、LOD 双阈值迟滞、40 条历史与 300ms 滚轮合并', () => {
    assert.equal(quintic(0), 0);
    assert.equal(quintic(1), 1);
    assert.ok(Math.abs(quintic(0.5) - 0.5) < 1e-12);
    // 起止导数为 0
    assert.ok(quintic(1e-4) < 1e-9);
    assert.ok(1 - quintic(1 - 1e-4) < 1e-9);

    // 对数缩放曲线：远距平移中段拉远，终点精确到达
    const bridge = logZoomBridge(1.5, 8, 8);
    assert.ok(bridge > 0.5 && bridge <= 1.55);
    const flight = {
        from: { center: [0, 0, 0], zoom: 8, yaw: 0, pitch: 0 },
        to: { center: [1.5, 0, 0], zoom: 8, yaw: 0, pitch: 0 },
        t0: 100,
        duration: 800,
        bridge,
    };
    const mid = sampleFlight(flight, 500);
    assert.equal(mid.done, false);
    assert.ok(mid.pose.zoom < 8, `远距中段应先拉远: ${mid.pose.zoom}`);
    const end = sampleFlight(flight, 900);
    assert.equal(end.done, true);
    assert.deepEqual(end.pose.center, [1.5, 0, 0]);
    assert.equal(end.pose.zoom, 8);

    // 减少动态返回 0ms
    assert.equal(flightDuration('galaxy', { reducedMotion: true }), 0);
    assert.equal(flightDuration('galaxy'), 760);
    assert.equal(flightDuration('sector'), 640);
    assert.equal(flightDuration('back'), 560);
    assert.equal(flightDuration('reset'), 660);

    // LOD 双阈值迟滞：防止临界抖动，支持大幅越级
    assert.equal(stepLod(1.85, 0), 0); // <1.9 留在全景
    assert.equal(stepLod(1.9, 0), 1);  // >=1.9 进航区
    assert.equal(stepLod(1.65, 1), 1); // >=1.6 留在航区
    assert.equal(stepLod(1.55, 1), 0); // <1.6 退全景
    assert.equal(stepLod(5.5, 1), 1);  // <5.6 留在航区
    assert.equal(stepLod(5.6, 1), 2);  // >=5.6 进单星
    assert.equal(stepLod(4.7, 2), 2);  // >=4.6 留在单星
    assert.equal(stepLod(4.5, 2), 1);  // <4.6 退航区
    assert.equal(stepLod(8.0, 0), 2);  // 大幅缩放直接跨级 0 -> 2
    assert.equal(stepLod(1.0, 2), 0);  // 大幅缩回直接跨级 2 -> 0

    // 历史栈上限 40 条 + 300ms 内连续滚轮合并
    const ctrl = createCameraController({ center: [0, 0, 0], zoom: 1, yaw: 0, pitch: 0 });
    assert.equal(ctrl.pushHistory(null, { wheel: true, now: 1000 }), true);
    assert.equal(ctrl.pushHistory(null, { wheel: true, now: 1150 }), false); // 合并
    assert.equal(ctrl.pushHistory(null, { wheel: true, now: 1350 }), false); // 距上次 200ms 仍合并
    assert.equal(ctrl.pushHistory(null, { wheel: true, now: 1700 }), true);  // >300ms 记新条
    assert.equal(ctrl.historyLength(), 2);
    for (let k = 0; k < 50; k++) ctrl.pushHistory({ step: k }, { wheel: false, now: 2000 + k });
    assert.equal(ctrl.historyLength(), HISTORY_LIMIT);
});

test('74 颗重合星候选透镜完备性、跨页筛选、键盘确认与 River 8/N 展开减噪', async t => {
    makeThreeSpyHook(t);
    const totalNodes = 90;
    const ids = Array.from({ length: totalNodes }, (_, i) => 500 + i);
    const labels = ids.map((id, i) => (i < 74 ? `叠星-${String(i + 1).padStart(2, '0')}` : `远星-${i}`));
    const angle = ids.map((_, i) => (i < 74 ? 1.2 : 2.5 + (i - 74) * 0.2));
    const radius = ids.map((_, i) => (i < 74 ? 0.52 : 0.4 + ((i - 74) % 5) * 0.04));
    const group = ids.map((_, i) => (i < 74 ? 0 : 1));
    const fieldData = {
        count: totalNodes, ids, labels, group, angle, radius,
        radiusRange: [0.35, 0.65], flags: ids.map(() => 0), outside: [],
        groups: [
            { label: '城市漫游', start: 0, end: 2, count: 74 },
            { label: '远处星区', start: 2, end: 6, count: 16 },
        ],
        snapshot: { current: true, degree: 2, dimension: 32 },
        distanceCheck: { ok: true, identical: 32 },
        geometry: { kappa: 2, phi0: 1.5, alpha: 0.15 },
    };

    const routes = route => {
        if (route === '/field/tag') return fieldData;
        if (route.startsWith('/field/tag/node/')) {
            const id = Number(route.split('/').pop());
            const index = ids.indexOf(id);
            // 构造 12 条 River 共现边（含跨星系 wormhole），用于检验默认前 8 条与展开全部
            const incoming = [];
            for (let k = 0; k < 12; k++) {
                const target = 74 + k;
                incoming.push({
                    index: target,
                    id: ids[target],
                    name: labels[target],
                    weight: (12 - k) / 12,
                    wormhole: k < 2,
                });
            }
            return {
                kind: 'tag', id, index, name: labels[index], inField: true,
                group: group[index], radius: radius[index], quantile: 0.8, residual: 0.1, flags: 0,
                navigation: [74, 75, 76],
                chunks: { total: 0, rows: [] },
                river: { incoming, outgoing: [] },
            };
        }
        throw new Error('unexpected route ' + route);
    };

    const { atlas, win, doc, q, click, calls } = mountEnv(t, routes, { dpr: 2 });
    await tick();
    click('三维');
    await import('../modules/warpedFieldAtlas/renderer/atlas-3d.mjs');
    await tick();
    atlas.flush();

    const canvas = q('.wa-3d');
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);

    // 点击 74 颗同坐标叠星处
    const p = atlas.positionOf(0);
    canvas.dispatchEvent(new win.PointerEvent('pointerdown', { pointerId: 1, clientX: p.x, clientY: p.y }));
    canvas.dispatchEvent(new win.PointerEvent('pointerup', { pointerId: 1, clientX: p.x, clientY: p.y }));
    await tick();
    atlas.flush();

    // 确认前详情请求次数严格为 0，选中态仍为空
    assert.equal(atlas.inspect().selected, null);
    assert.equal(calls.filter(c => c.includes('/node/')).length, 0);
    assert.equal(atlas.inspect().lens.total, 74);
    assert.equal(atlas.inspect().lens.pages, 13);

    // 逐页翻阅全部 13 页，验证无遗漏、无重复
    const seen = [];
    for (let page = 1; page <= 13; page++) {
        const info = atlas.inspect().lens;
        assert.equal(info.page, page);
        seen.push(...info.items);
        if (page < 13) {
            doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
            atlas.flush();
        }
    }
    assert.equal(seen.length, 74);
    assert.equal(new Set(seen).size, 74);
    assert.equal(calls.filter(c => c.includes('/node/')).length, 0);

    // 在第 13 页（最后 2 项：索引 72、73），按数字键 '2' 精确确认第 74 颗星
    const lastExpectedIndex = seen[73];
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: '2', bubbles: true }));
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().lens, null);
    assert.equal(atlas.inspect().selected.index, lastExpectedIndex);
    assert.equal(atlas.inspect().selected.id, ids[lastExpectedIndex]);
    assert.equal(calls.filter(c => c.includes('/node/')).length, 1);

    // 验证 River 关系默认前 8 条 + 展开全部（12 条）
    assert.equal(atlas.inspect().edges, 8);
    assert.match(q('.wa-river-limit').textContent, /已显示 8 \/ 12/);
    click('展开全部');
    assert.equal(atlas.inspect().edges, 12);
    click('仅显示前 8 条');
    assert.equal(atlas.inspect().edges, 8);

    // 再次点击 74 颗叠星测试跨页筛选与 Esc 关闭不误选
    const p2 = atlas.positionOf(0);
    canvas.dispatchEvent(new win.PointerEvent('pointerdown', { pointerId: 2, clientX: p2.x, clientY: p2.y }));
    canvas.dispatchEvent(new win.PointerEvent('pointerup', { pointerId: 2, clientX: p2.x, clientY: p2.y }));
    atlas.flush();
    assert.equal(atlas.inspect().lens.total, 74);

    // Esc 应先关闭透镜，保留之前选中且不发新请求
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    atlas.flush();
    assert.equal(atlas.inspect().lens, null);
    assert.equal(atlas.inspect().selected.index, lastExpectedIndex);
    assert.equal(calls.filter(c => c.includes('/node/')).length, 1);

    // 再开透镜，跨页按名称关键词筛选「叠星-74」并点击确认
    canvas.dispatchEvent(new win.PointerEvent('pointerdown', { pointerId: 3, clientX: p2.x, clientY: p2.y }));
    canvas.dispatchEvent(new win.PointerEvent('pointerup', { pointerId: 3, clientX: p2.x, clientY: p2.y }));
    atlas.flush();
    const filter = q('.wa-lens-filter');
    filter.value = '叠星-55';
    filter.dispatchEvent(new win.Event('input'));
    atlas.flush();
    assert.equal(atlas.inspect().lens.filtered, 1);
    q('.wa-lens-item').click();
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().selected.index, 54);
    assert.equal(atlas.inspect().selected.id, 554);
});

test('飞行打断零回弹（拖动/滚轮/隐藏）、reduced-motion 直达、探索模式与跨场返回原镜头', async t => {
    makeThreeSpyHook(t);
    const makeField = (kind, baseId) => ({
        count: 6,
        ids: [0, 1, 2, 3, 4, 5].map(i => baseId + i),
        labels: [0, 1, 2, 3, 4, 5].map(i => `${kind}-${i}`),
        group: [0, 0, 0, 1, 1, 1],
        angle: [0.2, 0.5, 0.9, 3.2, 3.6, 4.1],
        radius: [0.42, 0.48, 0.55, 0.44, 0.52, 0.6],
        radiusRange: [0.35, 0.65],
        flags: [1, 0, 0, 1, 0, 0],
        quantile: [0.95, 0.7, 0.5, 0.92, 0.6, 0.4],
        outside: [],
        groups: [
            { label: '星系甲', start: 0, end: 1.5, count: 3 },
            { label: '星系乙', start: 3, end: 4.5, count: 3 },
        ],
        snapshot: { current: true, degree: 2, dimension: 32 },
        distanceCheck: { ok: true, identical: 32 },
        geometry: { kappa: 2, phi0: 1.5, alpha: 0.15 },
    });

    const tagField = makeField('tag', 100);
    const chunkField = makeField('chunk', 200);
    const routes = {
        '/field/tag': tagField,
        '/field/chunk': chunkField,
        '/field/tag/node/100': {
            kind: 'tag', id: 100, index: 0, name: 'tag-0', inField: true, group: 0, radius: 0.42,
            navigation: [1, 3],
            river: { incoming: [{ index: 3, id: 103, name: 'tag-3', weight: 0.9, wormhole: true }], outgoing: [] },
            chunks: { total: 1, rows: [{ index: 4, id: 204, diary: 'D', path: 'a.txt', text: '关联片段' }] },
        },
        '/field/chunk/node/204': {
            kind: 'chunk', id: 204, index: 4, name: 'chunk-4', inField: true, group: 1, radius: 0.52,
            diary: 'D', path: 'a.txt', text: '关联片段', navigation: [3, 5],
            tags: [{ index: 0, id: 100, name: 'tag-0' }],
        },
    };

    const { atlas, win, doc, q, click } = mountEnv(t, routes, { reducedMotion: false });
    await tick();
    click('三维');
    await import('../modules/warpedFieldAtlas/renderer/atlas-3d.mjs');
    await tick();
    atlas.flush();
    click('探索');
    atlas.flush();
    assert.equal(atlas.inspect().submode, 'explore');
    assert.equal(atlas.inspect().lod, 0);

    // 1. 启动飞往「星系甲」，在飞行半途用 pointerdown + 拖动打断，确认下一帧接管且绝不跳回旧终点
    atlas.enterGalaxy(0);
    atlas.flush({ settle: false, now: 1000 });
    assert.equal(atlas.inspect().flying, true);
    atlas.flush({ settle: false, now: 1300 });
    const midCam = atlas.inspect().camera;
    assert.equal(atlas.inspect().flying, true);

    const canvas = q('.wa-3d');
    canvas.dispatchEvent(new win.PointerEvent('pointerdown', { pointerId: 1, clientX: 300, clientY: 300 }));
    canvas.dispatchEvent(new win.PointerEvent('pointermove', { pointerId: 1, clientX: 330, clientY: 310 }));
    canvas.dispatchEvent(new win.PointerEvent('pointerup', { pointerId: 1, clientX: 330, clientY: 310 }));
    atlas.flush({ settle: false, now: 1350 });
    const afterInterrupt = atlas.inspect().camera;
    assert.equal(atlas.inspect().flying, false);
    assert.notEqual(afterInterrupt.yaw, midCam.yaw);

    // 时间大幅推进后，位置与倍率绝不能跳回原飞行终点
    atlas.flush({ settle: false, now: 5000 });
    assert.deepEqual(atlas.inspect().camera.center, afterInterrupt.center);
    assert.equal(atlas.inspect().camera.zoom, afterInterrupt.zoom);

    // 2. 启动飞往「星系乙」，飞行中途窗口隐藏 -> 立即冻结，恢复后绝不回弹到旧终点
    atlas.enterGalaxy(1);
    atlas.flush({ settle: false, now: 6000 });
    atlas.flush({ settle: false, now: 6250 });
    const beforeHide = atlas.inspect().camera;
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
    atlas.flush({ settle: false, now: 9000 });
    assert.equal(atlas.inspect().flying, false);
    assert.deepEqual(atlas.inspect().camera.center, beforeHide.center);

    // 3. Home 复位 & Esc 历史回退（必须精确恢复跳转前的 focus / focusSector 元数据）
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    atlas.flush();
    assert.equal(atlas.inspect().camera.zoom, 1);
    assert.equal(atlas.inspect().focus, null);
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    atlas.flush();
    assert.notEqual(atlas.inspect().camera.center[0], 0);
    assert.equal(atlas.inspect().focus, 1);

    // 3b. 全景 -> 星系 -> 航区 -> 逐级 Esc 返回：focusSector 与 focus 必须逐级清零，不残留高亮遮罩
    atlas.goHome();
    atlas.flush();
    assert.equal(atlas.inspect().focus, null);
    atlas.enterGalaxy(0);
    atlas.flush();
    assert.equal(atlas.inspect().focus, 0);
    assert.equal(atlas.inspect().focusSector, null);
    atlas.enterSector(0, 0);
    atlas.flush();
    assert.equal(atlas.inspect().focus, 0);
    assert.equal(atlas.inspect().focusSector, 0);
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    atlas.flush();
    assert.equal(atlas.inspect().focus, 0);
    assert.equal(atlas.inspect().focusSector, null);
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    atlas.flush();
    assert.equal(atlas.inspect().focus, null);
    assert.equal(atlas.inspect().focusSector, null);

    // 3c. 探索模式下手动滚轮缩出跨过 LOD 迟滞边界时逐级释放航区/星系焦点
    atlas.enterGalaxy(0);
    atlas.flush();
    atlas.enterSector(0, 0);
    atlas.flush();
    assert.equal(atlas.inspect().lod, 2);
    canvas.dispatchEvent(new win.WheelEvent('wheel', { deltaY: 1600, clientX: 400, clientY: 300, cancelable: true }));
    atlas.flush();
    assert.equal(atlas.inspect().lod, 1);
    assert.equal(atlas.inspect().focusSector, null);
    assert.equal(atlas.inspect().focus, 0);
    canvas.dispatchEvent(new win.WheelEvent('wheel', { deltaY: 1600, clientX: 400, clientY: 300, cancelable: true }));
    atlas.flush();
    assert.equal(atlas.inspect().lod, 0);
    assert.equal(atlas.inspect().focusSector, null);
    assert.equal(atlas.inspect().focus, null);

    // 4. 跨场跳转 Tag -> Chunk 并通过跨场返回按钮恢复原场原镜头
    await atlas.select('tag', 100);
    atlas.flush();
    const savedTagCam = atlas.inspect().camera;
    q('.wa-side .wa-stack').click();
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().kind, 'chunk');
    assert.equal(atlas.inspect().selected.id, 204);
    assert.equal(atlas.inspect().crossOrigin.fromKind, 'tag');
    q('.wa-3d-cross').click();
    await tick();
    atlas.flush();
    assert.equal(atlas.inspect().kind, 'tag');
    assert.equal(atlas.inspect().selected.id, 100);
    assert.ok(Math.hypot(
        atlas.inspect().camera.center[0] - savedTagCam.center[0],
        atlas.inspect().camera.center[1] - savedTagCam.center[1],
        atlas.inspect().camera.center[2] - savedTagCam.center[2],
    ) < 1e-5);

    // 5. prefers-reduced-motion: reduce 下 0ms 直达终态
    const rm = mountEnv(t, routes, { reducedMotion: true });
    await tick();
    rm.click('三维');
    await tick();
    rm.atlas.flush();
    rm.click('探索');
    rm.atlas.flush();
    rm.atlas.enterGalaxy(1);
    rm.atlas.flush({ settle: false, now: 1000 });
    assert.equal(rm.atlas.inspect().flying, false, 'reduced-motion 下 0ms 直达终态');
    assert.ok(rm.atlas.inspect().camera.zoom > 2);
});

test('慢请求乱序返回与场外节点防错配：迟到回包绝不覆盖新选中、不产生跨场假边', async t => {
    makeThreeSpyHook(t);
    const slowA = Promise.withResolvers();
    const fastB = Promise.withResolvers();
    const fieldData = {
        count: 3,
        ids: [10, 11, 12],
        labels: ['甲', '乙', '丙'],
        group: [0, 0, 1],
        angle: [0.5, 1.5, 3.0],
        radius: [0.42, 0.48, 0.56],
        radiusRange: [0.35, 0.65],
        flags: [0, 0, 0],
        outside: [{ id: 99, name: '场外节点' }],
        groups: [
            { label: '团甲', start: 0, end: 2, count: 2 },
            { label: '团乙', start: 2, end: 4, count: 1 },
        ],
        snapshot: { current: true, degree: 1, dimension: 32 },
        distanceCheck: { ok: true, identical: 32 },
        geometry: { kappa: 2, phi0: 1.5, alpha: 0.15 },
    };
    const { atlas, click, q } = mountEnv(t, {
        '/field/tag': fieldData,
        '/field/tag/node/10': () => slowA.promise,
        '/field/tag/node/11': () => fastB.promise,
        '/field/tag/node/99': {
            kind: 'tag', id: 99, index: null, name: '场外节点', inField: false,
            chunks: { total: 0, rows: [] },
        },
    });
    await tick();
    click('三维');
    await import('../modules/warpedFieldAtlas/renderer/atlas-3d.mjs');
    await tick();
    atlas.flush();

    const pA = atlas.select('tag', 10);
    const pB = atlas.select('tag', 11);
    fastB.resolve({
        kind: 'tag', id: 11, index: 1, name: '乙', inField: true, group: 0, radius: 0.48,
        navigation: [2], chunks: { total: 0, rows: [] },
        river: { incoming: [{ index: 2, id: 12, name: '丙', weight: 0.8 }], outgoing: [] },
    });
    await pB;
    atlas.flush();
    assert.equal(atlas.inspect().selected.id, 11);
    assert.equal(atlas.inspect().edges, 1);

    // 迟到的旧请求（node/10）返回，严禁覆盖当前选中或产生错位边
    slowA.resolve({
        kind: 'tag', id: 10, index: 0, name: '甲', inField: true, group: 0, radius: 0.42,
        navigation: [1, 2], chunks: { total: 0, rows: [] },
        river: { incoming: [{ index: 1, id: 11, name: '乙', weight: 1 }, { index: 2, id: 12, name: '丙', weight: 1 }], outgoing: [] },
    });
    await pA;
    atlas.flush();
    assert.equal(atlas.inspect().selected.id, 11);
    assert.equal(q('.wa-name').textContent, '乙');
    assert.equal(atlas.inspect().edges, 1);

    // 场外节点：不伪造场内坐标与假边
    await atlas.select('tag', 99);
    atlas.flush();
    assert.equal(atlas.inspect().selected.outside, true);
    assert.equal(atlas.inspect().edges, 0);
    assert.match(q('.wa-side').textContent, /未进入双曲场/);
});

test('Linus 回归：yaw 最短弧飞行、飞行中导航 DOM 零重建、返回总览与 3D 快捷键', async t => {
    makeThreeSpyHook(t);

    // 1. yaw 最短弧：转过 3 圈（6π + 0.2）飞回 0 时，位移应为 -0.2 rad 而不是 -6π rad
    const fromYaw = 3 * TAU + 0.2;
    assert.ok(Math.abs(shortestYawDelta(fromYaw, 0) - (-0.2)) < 1e-12);
    const ctrl = createCameraController({ center: [0, 0, 0], zoom: 1, yaw: fromYaw, pitch: 0 });
    ctrl.startFlight({ center: [0, 0, 0], zoom: 1, yaw: 0, pitch: 0 }, { preset: 'reset', now: 1000 });
    ctrl.step(1330); // u = 0.5
    assert.ok(Math.abs(ctrl.pose().yaw - (3 * TAU + 0.1)) < 1e-6, `yaw 应走最短弧而非疯转多圈: ${ctrl.pose().yaw}`);

    const fieldData = {
        count: 4,
        ids: [10, 11, 12, 13],
        labels: ['甲', '乙', '丙', '丁'],
        group: [0, 0, 1, 1],
        angle: [0.2, 0.8, 3.0, 3.6],
        radius: [0.42, 0.48, 0.52, 0.58],
        radiusRange: [0.35, 0.65],
        flags: [1, 0, 1, 0],
        quantile: [0.9, 0.5, 0.8, 0.4],
        outside: [],
        groups: [
            { label: '星系一', start: 0, end: 1.5, count: 2 },
            { label: '星系二', start: 2.5, end: 4.0, count: 2 },
        ],
        snapshot: { current: true, degree: 1, dimension: 32 },
        distanceCheck: { ok: true, identical: 32 },
        geometry: { kappa: 2, phi0: 1.5, alpha: 0.15 },
    };
    const { atlas, win, doc, q, click } = mountEnv(t, {
        '/field/tag': fieldData,
        '/field/tag/node/10': {
            kind: 'tag', id: 10, index: 0, name: '甲', inField: true, group: 0, radius: 0.42,
            navigation: [1], chunks: { total: 0, rows: [] },
            river: { incoming: [{ index: 2, id: 12, name: '丙', weight: 0.9 }], outgoing: [] },
        },
    });
    await tick();
    click('三维');
    await import('../modules/warpedFieldAtlas/renderer/atlas-3d.mjs');
    await tick();
    atlas.flush();
    click('探索');
    atlas.flush();

    // 2. 飞行途中每帧 zoom 变化，顶部面包屑按钮必须是同一个 DOM 节点（零重建、不吞点击）
    atlas.enterGalaxy(0);
    atlas.flush({ settle: false, now: 1000 });
    const homeBtnBefore = q('.wa-3d-crumbs button:nth-of-type(2)');
    assert.ok(homeBtnBefore);
    atlas.flush({ settle: false, now: 1200 });
    atlas.flush({ settle: false, now: 1400 });
    atlas.flush({ settle: false, now: 1600 });
    const homeBtnAfter = q('.wa-3d-crumbs button:nth-of-type(2)');
    assert.equal(homeBtnAfter, homeBtnBefore, '飞行途中 zoom 变化绝不能销毁重建面包屑 DOM');
    atlas.flush();

    // 3. 选中节点后，点击「返回总览」应清除选中并收起连线
    await atlas.select('tag', 10);
    atlas.flush();
    assert.equal(atlas.inspect().selected.id, 10);
    assert.equal(atlas.inspect().edges, 1);
    click('返回总览');
    assert.equal(atlas.inspect().selected, null);
    assert.equal(atlas.inspect().edges, 0);

    // 4. 3D 快捷键：方向键旋转、+/- 缩放、/ 聚焦搜索框
    const yaw0 = atlas.inspect().camera.yaw;
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    atlas.flush();
    assert.ok(atlas.inspect().camera.yaw > yaw0);

    const zoom0 = atlas.inspect().camera.zoom;
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: '+', bubbles: true }));
    atlas.flush();
    assert.ok(atlas.inspect().camera.zoom > zoom0);

    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: '/', bubbles: true }));
    assert.equal(doc.activeElement, q('.wa-search input'));
});
