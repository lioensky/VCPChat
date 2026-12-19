// 模板分页：断点规划（modules/messageImage/pagePlan.js）、页面尺寸（renderer/pageFormats.js）与引擎分页输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { formats, pageScale, ratios } from '../modules/messageImage/renderer/pageFormats.js';

const require = createRequire(import.meta.url);
const { fitMediaToPage, planPages } = require('../modules/messageImage/pagePlan.js');
const { createCaptureEngine } = require('../modules/messageImage/captureEngine.js');
const { placeBitmaps } = require('../modules/messageImage/stitch.js');

// 一条消息由几张卡片组成，卡片之间间距 8；卡片里每 20 一行，行间断开代价最高（级别 2）。
const cardMessage = (cards) => {
    const breaks = [];
    let y = 0;
    cards.forEach((h, i) => {
        for (let line = 20; line < h; line += 20) breaks.push([y + line, 2]);
        y += h;
        if (i < cards.length - 1) {
            breaks.push([y + 4, 0]);
            y += 8;
        }
    });
    return { height: y, breaks };
};
const shape = (plan) => plan.map((p) => [Math.round(p.height), Number(p.zoom.toFixed(2))]);

test('稍高的卡片整页缩小装进一页，不拆开；缩一缩能同页的短卡不单开一页', () => {
    assert.deepEqual(shape(planPages([cardMessage([600])], 540)), [[600, 0.9]]);
    assert.deepEqual(shape(planPages([cardMessage([300, 300, 84])], 540)), [[700, 0.77]]);
});

test('放不下时在卡片之间断开，每页单独缩放', () => {
    const plan = planPages([cardMessage([300, 300, 300, 300])], 540);
    assert.deepEqual(shape(plan), [[612, 0.88], [612, 0.88]]);
    assert.deepEqual(plan.map((p) => p.pieces.map(({ item, top, bottom, offset }) => [item, top, bottom, offset])), [
        [[0, 0, 612, 0]],
        [[0, 612, 1224, 0]],
    ]);
});

test('卡片之间的空白不放在页首：本页止于上一张卡的下沿，下一页从下一张卡的上沿开始', () => {
    const plan = planPages([{ height: 1224, breaks: [[300, 0, 308], [608, 0, 616], [916, 0, 924]] }], 540);
    assert.deepEqual(plan.map((p) => [p.height, p.pieces[0].top, p.pieces[0].bottom]), [[608, 0, 608], [608, 616, 1224]]);
});

test('卡片内优先在段落之间断开，其次才在行之间', () => {
    // 一张 1000 高的卡：段落之间（级别 1）在 500，行之间（级别 2）在 480、520
    const plan = planPages([{ height: 1000, breaks: [[480, 2], [500, 1], [520, 2]] }], 540);
    assert.deepEqual(plan.map((p) => [p.pieces[0].top, p.pieces[0].bottom]), [[0, 500], [500, 1000]]);
});

test('两条消息之间的间隔不进页高；页与页的交界处不留间隔', () => {
    const together = planPages([{ height: 200, breaks: [] }, { height: 200, breaks: [] }], 540);
    assert.equal(together.length, 1);
    assert.deepEqual(together[0].pieces.map(({ item, top, bottom, offset }) => [item, top, bottom, offset]), [[0, 0, 200, 0], [1, 0, 200, 208]]);
    const apart = planPages([{ height: 500, breaks: [] }, { height: 500, breaks: [] }], 540);
    assert.deepEqual(apart.map((p) => [p.height, p.zoom, p.pieces.map(({ item, offset }) => [item, offset])]), [
        [500, 1, [[0, 0]]],
        [500, 1, [[1, 0]]],
    ]);
});

test('超长且没有断点时按页高硬切，每页不超过可缩小的上限，不丢内容；超过 100 页时拒绝', () => {
    const long = planPages([{ height: 2000, breaks: [] }], 540);
    assert.ok(long.every((p) => p.height <= 540 / 0.7 + 1 && p.zoom >= 0.7));
    assert.equal(long.reduce((n, p) => n + p.height, 0), 2000);
    assert.throws(() => planPages([{ height: 101 * 772, breaks: [] }], 540), /100 页/);
});

test('只有竖版预设：手机按 450 宽、平板按 768 宽排版，倍率由输出像素决定', () => {
    assert.deepEqual(ratios.map(([, ratio]) => ratio), ['9:16', '9:20', '3:4']);
    assert.ok(ratios.every(([, , w, h]) => h > w));
    assert.deepEqual(formats.map((format) => [format[1], format[2], format[4], pageScale(format)]), [
        [1080, 1920, 450, 2.4], [1440, 2560, 450, 3.2],
        [1080, 2400, 450, 2.4], [1440, 3200, 450, 3.2],
        [768, 1024, 768, 1], [1536, 2048, 768, 2],
    ]);
});

test('captureEngine 分页模式按每页的缩放逐段截取，居中贴到页宽上，返回每页一份 PNG', async () => {
    const shots = [];
    const executed = [];
    class FakeWindow {
        constructor() {
            this.webContents = {
                isDestroyed: () => false,
                once() {},
                debugger: {
                    isAttached: () => true,
                    attach() {},
                    detach() {},
                    sendCommand: async (method, params) => {
                        if (method === 'Emulation.setDeviceMetricsOverride') this.dpr = params.deviceScaleFactor;
                        if (method !== 'Page.captureScreenshot') return {};
                        shots.push(params.clip);
                        const w = Math.round(params.clip.width * this.dpr * params.clip.scale);
                        const h = Math.round(params.clip.height * this.dpr * params.clip.scale);
                        return { data: Buffer.from(`png:${w}x${h}`).toString('base64') };
                    },
                },
                executeJavaScript: async (code) => {
                    executed.push(code);
                    if (!code.includes('data-message-image-target')) return null;
                    return [
                        { x: 0, y: 0, width: 450, height: 400, breaks: [] },
                        { x: 0, y: 408, width: 450, height: 900, breaks: [[450, 0], [700, 2]] },
                    ];
                },
            };
        }
        once() {}
        isDestroyed() { return false; }
        async loadFile() {}
        destroy() {}
    }
    const nativeImage = {
        createFromBuffer(buf) {
            const [, w, h] = buf.toString('utf8').match(/^png:(\d+)x(\d+)/).map(Number);
            return { isEmpty: () => false, getSize: () => ({ width: w, height: h }), toBitmap: () => Buffer.alloc(w * h * 4) };
        },
        createFromBitmap(data, { width, height }) {
            return { toPNG: () => Buffer.from(JSON.stringify({ width, height })) };
        },
    };
    const engine = createCaptureEngine({ BrowserWindow: FakeWindow, nativeImage, hostFilePath: '/tmp/captureHost.html', idleMs: 0 });
    try {
        const pages = await engine.render({
            items: [{ html: '<div></div>', width: 450 }, { html: '<div></div>', width: 450 }],
            background: [0, 0, 0], scale: 2.4, pad: 16, gap: 8, page: { width: 1080, height: 1920 },
        });
        assert.ok(Array.isArray(pages));
        // 一页 800 CSS 像素。第一页：第一条、间隔和第二条卡片之间的断点 450 之前（858 高，缩到 800/858）；
        // 第二页从断点续上，不缩放，页高按实际内容。
        assert.deepEqual(pages.map((png) => JSON.parse(png.toString())), [
            { width: 1080, height: 1920 },
            { width: 1080, height: 450 * 2.4 },
        ]);
        const zoom = 800 / 858;
        assert.deepEqual(shots.map(({ y, height, scale }) => [y, height, Number(scale.toFixed(4))]), [
            [0, 400, Number(zoom.toFixed(4))], [408, 450, Number(zoom.toFixed(4))], [858, 450, 1],
        ]);
        const injected = executed.find((code) => code.includes('data-message-image-target'));
        assert.match(injected, /"pageCapacity":800/);
        assert.match(injected, /function measureBreaks/);
    } finally {
        engine.dispose();
    }
});

test('分页时比一页高的图等比缩到一页内，小图和 SVG 内部元素不动', () => {
    const { window } = new JSDOM('<div><img id="tall"><img id="small"><svg id="art"><svg id="inner"></svg></svg></div>');
    const doc = window.document;
    const rects = { tall: [960, 695], small: [76, 45], art: [900, 900], inner: [900, 900] };
    for (const [id, [width, height]] of Object.entries(rects)) {
        doc.getElementById(id).getBoundingClientRect = () => ({ width, height });
    }
    // 一页 540 CSS 像素时留 16px，图高 524
    fitMediaToPage([doc.querySelector('div')], 540);
    const tall = doc.getElementById('tall').style;
    assert.equal(tall.height, '524px');
    assert.equal(tall.width, `${960 * 524 / 695}px`);
    assert.equal(tall.objectFit, 'contain');
    assert.equal(doc.getElementById('small').style.height, '');
    assert.equal(doc.getElementById('art').style.height, '524px');
    assert.equal(doc.getElementById('inner').style.height, '');
    window.close();
});

test('placeBitmaps 按位置贴到底板上，空处为底色，超出底板的部分裁掉', () => {
    const red = { width: 2, height: 2, x: 1, y: 0, data: Buffer.from(Array(4).fill([0, 0, 255, 255]).flat()) };
    const green = { width: 3, height: 2, x: 2, y: 2, data: Buffer.from(Array(6).fill([0, 255, 0, 255]).flat()) };
    const { width, height, data } = placeBitmaps([red, green], { width: 4, height: 3, background: [1, 2, 3] });
    assert.deepEqual([width, height], [4, 3]);
    const at = (x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
    assert.deepEqual(at(0, 0), [3, 2, 1]);
    assert.deepEqual(at(1, 1), [0, 0, 255]);
    assert.deepEqual(at(3, 2), [0, 255, 0]);
    assert.deepEqual(at(1, 2), [3, 2, 1]);
});
