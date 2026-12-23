// 模板分页：断点规划（modules/messageImage/pagePlan.js）、页面尺寸（renderer/pageFormats.js）与引擎分页输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { formats, pageScale, ratios, withFont } from '../modules/messageImage/renderer/pageFormats.js';

const require = createRequire(import.meta.url);
const { fitMediaToPage, measureBreaks, planPages } = require('../modules/messageImage/pagePlan.js');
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

test('只有竖版预设：手机按 427 宽、平板按 768 宽排版，倍率由输出像素和字号决定', () => {
    assert.deepEqual(ratios.map(([, ratio]) => ratio), ['9:16', '9:20', '3:4']);
    assert.ok(ratios.every(([, , w, h]) => h > w));
    assert.deepEqual(formats.map((format) => [format[1], format[2], format[4], pageScale(format)]), [
        [1080, 1920, 427, 2.53], [1440, 2560, 427, 3.38],
        [1080, 2400, 427, 2.53], [1440, 3200, 427, 3.38],
        [768, 1024, 768, 1], [1536, 2048, 768, 2],
    ]);
    const large = withFont(formats[0], 20);
    assert.deepEqual([large[1], large[2], large[4], pageScale(large)], [1080, 1920, 320, 3.38]);
});

test('captureEngine 分页模式按每页的缩放逐段截取，居中贴到页宽上，返回每页一份 PNG', async () => {
    const shots = [];
    const executed = [];
    const margins = [];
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
            return { isEmpty: () => false, getSize: () => ({ width: w, height: h }), toBitmap: () => Buffer.alloc(w * h * 4, 255) };
        },
        createFromBitmap(data, { width, height }) {
            let x = 0;
            while (x < width && data[4 * x] !== 255) x++;
            margins.push(x);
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
        assert.deepEqual(margins, [37, 0]); // 缩小页居中，原倍率满宽页没有额外横向留白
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

test('无 viewBox 的超高 SVG 使用原始视口，已有坐标系不变', (t) => {
    const { window } = new JSDOM('<svg></svg><svg viewBox="10 20 30 40"></svg>');
    t.after(() => window.close());
    const doc = window.document;
    const images = [...doc.querySelectorAll('svg')];
    for (const svg of images) svg.getBoundingClientRect = () => ({ width: 450, height: 1600 });
    fitMediaToPage([doc.body], 800);
    assert.deepEqual(images.map((svg) => svg.getAttribute('viewBox')), ['0 0 450 1600', '10 20 30 40']);
});

test('800 高的页面不能让 1143 高的内容突破 70% 下限', () => {
    const pages = planPages([{ height: 1143, breaks: [[600, 0]] }], 800);
    assert.deepEqual(pages.map((p) => p.height), [600, 543]);
    assert.ok(pages.every((p) => p.zoom >= 0.7));
});

// jsdom 不排版。用 data-y 指定每个盒子的上下沿，实际测断点并送入分页器。
function measured(t, height, html, lines = []) {
    const { window } = new JSDOM(`<main data-y="0 ${height}">${html}</main>`);
    t.after(() => window.close());
    window.Range.prototype.getClientRects = () => lines.map(([top, bottom]) => ({ top, bottom }));
    const item = window.document.querySelector('main');
    for (const node of window.document.querySelectorAll('[data-y]')) {
        const [top, bottom] = node.dataset.y.split(' ').map(Number);
        node.getBoundingClientRect = () => ({ top, bottom, height: bottom - top, width: 450 });
    }
    return { height, breaks: measureBreaks(item) };
}

for (const attr of ['id="vcp-root"', 'data-vcp-animation-island="a"']) {
    test(`带包装层的 ${attr} 在卡片之间断开`, (t) => {
        const cards = [0, 462, 924].map((y) => `<div class="card" data-y="${y} ${y + 450}"><p data-y="${y} ${y + 225}"></p><p data-y="${y + 225} ${y + 450}"></p></div>`);
        const item = measured(t, 1374, `<div ${attr} data-y="0 1374"><div data-y="0 1374">${cards.join('')}</div></div>`);
        assert.deepEqual(item.breaks.filter(([, level]) => !level), [[450, 0, 462], [912, 0, 924]]);
        assert.deepEqual(planPages([item], 800).map((p) => p.height), [912, 450]);
    });
}

for (const rule of ['<hr>', '<div style="background:red"></div>', '<span class="frac-line"></span>']) {
    test(`段间的 ${rule} 不当作空白跳过`, (t) => {
        const html = rule.replace('>', ' data-y="653 663">');
        const item = measured(t, 1320, `<p data-y="0 650"></p>${html}<p data-y="670 1320"></p>`);
        const pages = planPages([item], 800);
        assert.ok(pages.some(({ pieces: [p] }) => p.top <= 653 && p.bottom >= 663), JSON.stringify(item.breaks));
    });
}

test('气泡末段与底部留白、边框一起留在续页', (t) => {
    // 末段底部的零代价断点会胜过段内换行，必须让最后一行与下边框一起走。
    const item = measured(t, 1160, '<div class="md-content" data-y="0 1160"><p data-y="0 1130">正文</p></div>', [[0, 500], [500, 1120]]);
    const plan = planPages([item, { height: 100 }], 800);
    assert.deepEqual(item.breaks, [[500, 2, 500]]);
    assert.equal(plan[1].pieces[0].top, 500);
});

test('只有一个超高盒子、无自然断点时，硬切也不能只剩气泡底边', (t) => {
    const item = measured(t, 1160, '<div class="md-content" data-y="0 1160"><p data-y="0 1130"></p></div>');
    const plan = planPages([item], 800);
    assert.ok(plan[1].pieces[0].top < 1130, JSON.stringify(plan));
    assert.equal(plan[0].height + plan[1].height, 1160);
});

test('绝对定位的空装饰遮罩与超高流内空侧栏条不锁死卡片断点，流内高空色块仍不跳过', (t) => {
    const cards = [0, 462, 924].map((y) => `<div class="card" data-y="${y} ${y + 450}"><p data-y="${y} ${y + 225}"></p><p data-y="${y + 225} ${y + 450}"></p></div>`);
    const overlay = measured(t, 1374, `<div id="vcp-root" data-y="0 1374"><div style="position:absolute;inset:0" data-y="0 1374"></div>${cards.join('')}</div>`);
    assert.deepEqual(overlay.breaks.filter(([, level]) => !level), [[450, 0, 462], [912, 0, 924]]);
    assert.deepEqual(planPages([overlay], 800).map((p) => p.height), [912, 450]);

    const stripe = measured(t, 1320, '<div data-y="0 1320"><div data-y="0 1320"></div><div><p data-y="0 650"></p><p data-y="670 1320"></p></div></div>');
    assert.ok(stripe.breaks.some(([y]) => y >= 650 && y <= 670), JSON.stringify(stripe.breaks));

    const swatch = measured(t, 1520, '<p data-y="0 650"></p><div style="background:red" data-y="660 860"></div><p data-y="870 1520"></p>');
    const swatchPages = planPages([swatch], 800);
    assert.ok(swatchPages.some(({ pieces: [p] }) => p.top <= 660 && p.bottom >= 860), JSON.stringify(swatch.breaks));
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

test('带边框的小块不从中间断开；一行大字按标题处理，不留在页底', (t) => {
    const item = measured(t, 1200, `<p data-y="0 600"></p>
        <div style="border:1px solid red" data-y="610 760"><p data-y="620 680"></p><p data-y="690 750"></p></div>
        <div style="font-size:30px" data-y="800 840">小标题</div><p data-y="850 1190">正文</p>`);
    assert.ok(!item.breaks.some(([y]) => y > 610 && y < 760), JSON.stringify(item.breaks));
    assert.ok(!item.breaks.some(([y]) => y > 800 && y < 910), JSON.stringify(item.breaks));
    assert.ok(item.breaks.some(([y]) => y >= 760 && y <= 800), JSON.stringify(item.breaks));
});

test('切在卡片内的两段之间时上下各留空隙', (t) => {
    const item = measured(t, 1000, `<div id="vcp-root" data-y="0 1000"><section data-y="0 1000"><p data-y="20 480"></p><p data-y="520 980"></p></section></div>`);
    assert.deepEqual(item.breaks.filter(([y]) => y > 400 && y < 600), [[490, 1, 510]]);
});

test('头像和名字不单独留在页底', (t) => {
    const item = measured(t, 900, `<div class="name-time-block" data-y="0 20"></div><div class="md-content" data-y="30 900"><p data-y="60 880">正文</p></div>`, [[60, 90], [100, 130]]);
    assert.ok(!item.breaks.some(([y]) => y < 90), JSON.stringify(item.breaks));
});

test('placeBitmaps 的底色可以透明，颜色按不透明度预乘', () => {
    const at = (background) => [...placeBitmaps([], { width: 1, height: 1, background }).data];
    assert.deepEqual(at([10, 20, 30, 0]), [0, 0, 0, 0]);
    assert.deepEqual(at([100, 200, 50, 51]), [10, 40, 20, 51]);
    assert.deepEqual(at([10, 20, 30]), [30, 20, 10, 255]);
});
