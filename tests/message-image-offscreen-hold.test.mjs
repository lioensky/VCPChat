// 离屏回收（modules/renderer/offscreenDomWindow.js）的 hold：导出图片前恢复被回收的消息并锁住，放开后照常回收。
// 起因：消息离视口远了正文会被清空，导出预览把这样的消息画成只有时间戳的空白图（2026-11-27 隔离测试 Chat 实测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setTimeout as pause } from 'node:timers/promises';
import { createOffscreenDomWindow } from '../modules/renderer/offscreenDomWindow.js';

function fixture(html = '<b>restored</b>') {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main');
    dom.window.requestAnimationFrame = () => 0;
    dom.window.cancelAnimationFrame = () => {};
    root.getBoundingClientRect = () => ({ top: 0, bottom: 600 });
    const item = dom.window.document.createElement('article');
    item.className = 'message-item';
    item.innerHTML = '<div class="md-content"><b>original</b></div>';
    item.getBoundingClientRect = () => ({ top: -6000, bottom: -5500, height: 500 });
    item.firstChild.getBoundingClientRect = () => ({ height: 400 });
    root.append(item);
    const restores = [];
    const owner = createOffscreenDomWindow({
        canEvict: () => true, evict() {},
        restore: async (target, valid) => {
            restores.push(target);
            if (valid()) target.firstChild.innerHTML = html;
        },
    });
    owner.initialize(root);
    owner.observe(item);
    return { item, owner, restores, close() { owner.destroy(); dom.window.close(); } };
}

test('hold 立即恢复被回收的消息，持有期间不再回收', async () => {
    const f = fixture();
    try {
        await f.owner.check();
        assert.equal(f.item.dataset.vcpDomEvicted, 'true');
        assert.equal(f.item.textContent, '');
        const release = await f.owner.hold([f.item]);
        assert.equal(f.restores.length, 1);
        assert.equal(f.item.dataset.vcpDomEvicted, undefined);
        assert.equal(f.item.textContent, 'restored');
        assert.equal(f.item.style.height, '');
        await f.owner.check();
        assert.equal(f.item.dataset.vcpDomEvicted, undefined, '持有中的消息虽然离视口很远也不回收');
        release();
        release(); // 重复放开无副作用
        await f.owner.check();
        assert.equal(f.item.dataset.vcpDomEvicted, 'true', '放开后照常回收');
    } finally { f.close(); }
});

test('两处同时持有时，放开一处仍保持', async () => {
    const f = fixture();
    try {
        const first = await f.owner.hold([f.item]);
        const second = await f.owner.hold([f.item]);
        first();
        await f.owner.check();
        assert.equal(f.item.dataset.vcpDomEvicted, undefined);
        second();
        await f.owner.check();
        assert.equal(f.item.dataset.vcpDomEvicted, 'true');
    } finally { f.close(); }
});

for (const cold of [true, false]) {
    test(cold ? '开窗列出冷消息卡片并释放持有；重新收集时内容已变化则拒绝错删' : '实时预览按勾选取下卡片，成图沿用同一份快照', async (t) => {
        const html = '<div id="vcp-root"><section>甲</section><section>乙</section></div>';
        const f = fixture(html);
        const { item, owner } = f;
        const doc = item.ownerDocument;
        const win = doc.defaultView;
        doc.querySelector('main').id = 'chatMessages';
        item.style.padding = '0';
        item.firstChild.innerHTML = html;
        item.getBoundingClientRect = () => ({ top: -6000, bottom: -5500, height: 500, width: 700 });
        win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        win.HTMLDialogElement.prototype.close = function () { this.open = false; };
        win.HTMLImageElement.prototype.decode = async () => {};
        win.HTMLCanvasElement.prototype.getContext = () => ({
            fillRect() {}, getImageData: () => ({ data: [20, 17, 14, 255] }),
        });
        const globals = { window: win, document: doc, Image: win.Image, getComputedStyle: win.getComputedStyle };
        const saved = Object.getOwnPropertyDescriptors(globalThis);
        Object.assign(globalThis, globals);
        t.after(() => {
            win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
            for (const key of Object.keys(globals)) {
                if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
                else delete globalThis[key];
            }
            f.close();
        });
        const payloads = [];
        const mod = await import('../modules/messageImage/renderer/index.js');
        mod.install({
            messageRenderer: { holdMessagesForCapture: owner.hold },
            chatAPI: {
                messageImageRender: async (payload) => { payloads.push(payload); return Uint8Array.of(1); },
                messageImageOutput: async () => ({ ok: true }),
            },
        });
        const $ = (selector) => doc.querySelector('dialog ' + selector);
        const wait = async (fn) => {
            // jsdom 不载入样式表，实时预览会等满 2.5 秒上限
            for (let i = 0; i < 500 && !fn(); i++) await pause(10);
            assert.ok(fn(), $('[role="status"]')?.textContent);
        };
        const items = [item];
        if (cold) {
            await owner.check();
            const warm = doc.createElement('article');
            warm.className = 'message-item';
            warm.style.padding = '0';
            warm.innerHTML = '<div class="md-content"><div id="vcp-root">另一条消息</div></div>';
            warm.getBoundingClientRect = () => ({ height: 50, width: 700 });
            item.after(warm);
            items.push(warm);
        }
        void mod._test.exportItems(items, 'copy');
        await wait(() => $('[data-card="1"]'));
        if (cold) assert.match($('[data-card="2"]').parentElement.textContent, /消息 2.*另一条消息/);
        await wait(() => !$('[data-action="copy"]').disabled);
        await owner.check();
        assert.equal(item.dataset.vcpDomEvicted, 'true');
        $('[data-card="0"]').click();
        const shown = () => $('iframe').contentDocument.querySelector('[id="vcp-root"]').textContent;
        assert.equal(shown(), '乙');
        $('[data-card="0"]').click();
        assert.equal(shown(), '甲乙');
        $('[data-card="0"]').click();
        assert.equal(payloads.length, 0, '调整设置不生成 PNG');
        if (cold) {
            await owner.hold([item]).then((release) => {
                item.querySelector('section').textContent = '丙';
                release();
            });
            $('[data-setting="tools"]').click();
            await wait(() => /内容已变化/.test($('[role="status"]').textContent));
        } else {
            $('[data-action="copy"]').click();
            await wait(() => !doc.querySelector('dialog'));
            assert.equal(payloads.length, 1);
            assert.deepEqual(payloads[0].layout.omitted, [0]);
            assert.match(payloads[0].items[0].html, /甲.*乙/);
        }
    });
}
