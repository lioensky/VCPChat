// 实时预览：共用排版函数（modules/messageImage/captureDocument.mjs）与预览面板的实时模式。
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { CAPTURE_FUNCTIONS, arrangeCapture } from '../modules/messageImage/captureDocument.mjs';
import { scaleForPixels } from '../modules/messageImage/renderer/exportMath.js';
import { openPreview } from '../modules/messageImage/renderer/preview.js';

const visible = (node) => node.style.display !== 'none';

function article(t, html) {
    const { window } = new JSDOM(`<main><div class="message-item assistant"><div class="md-content">${html}</div></div></main>`);
    t.after(() => window.close());
    window.Element.prototype.getClientRects = () => [{}];
    return { doc: window.document, targets: [window.document.querySelector('.message-item')] };
}

test('取下卡片时去掉它后面的空行和开头的外边距，再次排版先还原', (t) => {
    const { doc, targets } = article(t, `<div id="vcp-root" data-message-image-cards><section data-message-image-card="0">甲</section><br><p></p><section data-message-image-card="1" style="margin-top: 22px;">乙</section><br></div>`);
    const before = targets[0].outerHTML;
    const options = { widths: [400], background: [0, 0, 0] };
    const first = arrangeCapture(targets, { ...options, omitted: [0] });
    const root = doc.querySelector('#vcp-root');
    assert.equal(root.textContent, '乙');
    assert.ok([...root.querySelectorAll('br,p')].every((node) => !visible(node)));
    assert.equal(root.querySelector('section').style.marginTop, '0px');
    const second = arrangeCapture(targets, { ...options, omitted: [] }, first);
    assert.equal(root.textContent, '甲乙');
    assert.ok([...root.querySelectorAll('br,p')].every(visible));
    assert.equal(root.lastElementChild.previousElementSibling.style.marginTop, '22px');
    const third = arrangeCapture(targets, { ...options, omitted: [0, 1] }, second);
    assert.equal(doc.querySelector('#vcp-root'), null, '卡片全部取下时去掉整块');
    third.undo();
    assert.equal(targets[0].outerHTML.replaceAll(' style=""', ''), before);
});

test('按字号排版：正文在 400 px 宽的图片里正好显示为所选字号', (t) => {
    const { targets } = article(t, '<p style="font-size: 16px">正文</p>');
    const widthFor = (fontSize, pad) => {
        arrangeCapture(targets, { widths: [900], fontSize, pad, background: [0, 0, 0] });
        return parseFloat(targets[0].style.width);
    };
    assert.equal(widthFor(16, 0), 400);
    assert.equal(widthFor(8, 16), 768);
    assert.equal(widthFor(22, 16), 259);
});

test('注入离屏窗口的函数不引用模块内的其他名字', () => {
    const source = CAPTURE_FUNCTIONS.map(String).join('\n');
    const names = CAPTURE_FUNCTIONS.map((fn) => fn.name);
    assert.doesNotThrow(() => new Function(`${source}; return [${names.join(',')}];`)());
});

test('输出像素宽决定倍率；内容过长时降到放得下的倍率', () => {
    assert.equal(scaleForPixels(1080, 432, 2000), 2.5);
    assert.equal(scaleForPixels(1440, 240, 2000), 6);
    const lowered = scaleForPixels(1440, 432, 100_000);
    assert.ok(lowered < 1440 / 432 && 432 * 100_000 * lowered ** 2 <= 80_000_000);
});

async function until(check) {
    const deadline = Date.now() + 2000;
    while (!check()) {
        assert.ok(Date.now() < deadline, '等待面板状态超时');
        await pause(5);
    }
}

function panel(t, overrides = {}) {
    const { window } = new JSDOM('<button>来源</button>', { url: 'http://localhost/' });
    const { document } = window;
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    const names = { window, document, Image: window.Image, getComputedStyle: window.getComputedStyle };
    const saved = Object.getOwnPropertyDescriptors(globalThis);
    Object.assign(globalThis, names);
    const live = { mounts: 0, stopped: 0, layouts: [] };
    const renders = [];
    const result = openPreview({
        initialWidth: 800, initialScale: 1, primaryAction: 'copy', autoPreview: false, cards: ['1. 甲', '2. 乙'],
        live: async (_settings, stage) => {
            live.mounts++;
            const element = document.createElement('div');
            element.getBoundingClientRect = () => ({ left: 0, top: 0 });
            stage.append(element);
            return {
                element,
                layout: (settings) => { live.layouts.push(settings); return { width: 432, height: 1000 }; },
                show() {},
                cards: () => [{ index: 0, top: 0, bottom: 100, left: 0, right: 400 }, { index: 1, top: 110, bottom: 200, left: 0, right: 400 }],
                stop() { live.stopped++; element.remove(); },
            };
        },
        render: async (settings) => { renders.push(settings); return Uint8Array.of(renders.length); },
        output: async () => ({ ok: true }),
        isCurrent: () => true,
        ...overrides,
    });
    t.after(() => {
        document.querySelector('dialog [data-action="cancel"]')?.click();
        for (const key of Object.keys(names)) {
            if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
            else delete globalThis[key];
        }
        window.close();
    });
    const $ = (selector) => document.querySelector(`dialog ${selector}`);
    return { window, $, live, renders, result, ready: () => until(() => $('[data-action="copy"]') && !$('[data-action="copy"]').disabled) };
}

test('改设置只重排副本；复制时才生成一次 PNG，保存取消后再导出沿用同一张', async (t) => {
    const outputs = [];
    const f = panel(t, { output: async (action, bytes) => { outputs.push(bytes); return outputs.length === 1 ? { canceled: true } : { ok: true }; } });
    await f.ready();
    f.$('[data-mode="font"]').click();
    assert.equal(f.$('[data-font]').hidden, false);
    assert.equal(f.$('[data-value="size"]').textContent, '1080 × 2500 像素');
    const font = f.$('[data-setting="font"]');
    font.value = '9';
    font.dispatchEvent(new f.window.Event('input', { bubbles: true }));
    assert.equal(f.live.layouts.at(-1).font, 9);
    f.$('[data-pixels="1440"]').click();
    f.$('[data-transparent="yes"]').click();
    assert.equal(f.live.mounts, 1);
    assert.equal(f.renders.length, 0);
    f.$('[data-action="save"]').click();
    await until(() => outputs.length === 1 && !f.$('[data-action="copy"]').disabled);
    f.$('[data-action="copy"]').click();
    await f.result;
    assert.equal(f.renders.length, 1);
    assert.equal(outputs[0], outputs[1]);
    assert.deepEqual([f.renders[0].font, f.renders[0].pixels, f.renders[0].transparent, f.renders[0].scale], [9, 1440, true, 3.34]);
    assert.equal(f.live.stopped, 1);
    const saved = JSON.parse(f.window.localStorage.getItem('message-image.exportPreferences.v1'));
    assert.deepEqual([saved.font, saved.pixels, saved.transparent], [9, 1440, true]);
});

test('切换消息内容重新收集；新的排好后才撤下旧的', async (t) => {
    const f = panel(t);
    await f.ready();
    f.$('[data-setting="timestamps"]').click();
    assert.equal(f.live.stopped, 0);
    await f.ready();
    assert.deepEqual([f.live.mounts, f.live.stopped], [2, 1]);
    assert.equal(f.live.layouts.at(-1).timestamps, false);
});

test('在预览里移除一段或只留一段，撤销恢复原来的勾选', async (t) => {
    const f = panel(t);
    await f.ready();
    const over = (x, y) => f.$('.message-image-preview-stage').dispatchEvent(new f.window.MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
    await until(() => { over(Math.random(), 50); return !f.$('.message-image-preview-pick').hidden; });
    f.$('[data-pick="cut"]').click();
    assert.deepEqual(f.live.layouts.at(-1).omittedCards, [0]);
    assert.equal(f.$('[data-card="0"]').checked, false);
    assert.equal(f.$('[data-action="undo"]').hidden, false);
    f.$('[data-action="undo"]').click();
    assert.equal(f.live.layouts.at(-1).omittedCards, undefined);
    assert.equal(f.$('[data-action="undo"]').hidden, true);
    over(5, 150);
    f.$('[data-pick="only"]').click();
    assert.deepEqual(f.live.layouts.at(-1).omittedCards, [0]);
    f.$('.message-image-preview-stage').dispatchEvent(new f.window.Event('scroll'));
    over(6, 150);
    assert.equal(f.$('.message-image-preview-pick').hidden, true, '滚动时不显示按钮');
});

test('实时预览不可用时退回手动生成', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const f = panel(t, { live: async () => { throw new Error('无法排版'); } });
    await until(() => /无法排版/.test(f.$('[role="status"]')?.textContent));
    assert.equal(f.$('.message-image-preview-idle').hidden, false);
    assert.equal(f.$('[data-action="copy"]').disabled, true);
    assert.equal(warn.mock.callCount(), 1);
});

test('实时预览切换保留楼层号重新收集并传出最新状态', async (t) => {
    const f = panel(t);
    await f.ready();
    assert.equal(f.$('[data-setting="floorNumbers"]').checked, false);
    assert.equal(f.live.layouts.at(-1).floorNumbers, false);
    f.$('[data-setting="floorNumbers"]').click();
    assert.equal(f.live.stopped, 0);
    await f.ready();
    assert.deepEqual([f.live.mounts, f.live.stopped], [2, 1]);
    assert.equal(f.live.layouts.at(-1).floorNumbers, true);
});
