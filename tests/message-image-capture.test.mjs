// 消息图片原生离屏光栅化引擎与静态负载收集单元测试（modules/messageImage/captureEngine.js & renderer/layout.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { collectCapturePayload, exportCards } from '../modules/messageImage/renderer/layout.js';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createCaptureEngine } = require('../modules/messageImage/captureEngine.js');
const { createCaptureSession } = require('../modules/messageImage/captureSession.js');

function createFakeElectron({ rects = [{ x: 0, y: 0, width: 100, height: 40 }], sliceWidth = 100, sliceHeight = 40, onScreenshot } = {}) {
    const events = [];
    const windows = [];
    class FakeBrowserWindow {
        constructor(options) {
            this.options = options;
            this.destroyed = false;
            this.loadedFile = null;
            this.debuggerAttached = false;
            this.listeners = new Map();
            this.commands = [];
            this.executed = [];
            this.webContents = {
                isDestroyed: () => this.destroyed,
                once: (name, fn) => {
                    if (!this.listeners.has(name)) this.listeners.set(name, []);
                    this.listeners.get(name).push(fn);
                },
                debugger: {
                    isAttached: () => this.debuggerAttached,
                    attach: () => { this.debuggerAttached = true; },
                    detach: () => { this.debuggerAttached = false; },
                    sendCommand: async (method, params) => {
                        this.commands.push({ method, params });
                        if (method === 'Page.captureScreenshot') {
                            if (onScreenshot) await onScreenshot(params, this);
                            const w = Math.max(1, Math.round(params.clip.width * (this.lastDpr || 1)));
                            const h = Math.max(1, Math.round(params.clip.height * (this.lastDpr || 1)));
                            return { data: Buffer.from(`png:${w}x${h}:${params.clip.y}`).toString('base64') };
                        }
                        if (method === 'Emulation.setDeviceMetricsOverride') {
                            this.lastDpr = params.deviceScaleFactor;
                        }
                        return {};
                    },
                },
                executeJavaScript: async (code) => {
                    this.executed.push(code);
                    if (code.includes('data-message-image-target')) return typeof rects === 'function' ? rects(code) : rects;
                    return null;
                },
            };
            windows.push(this);
            events.push('create');
        }
        once(name, fn) {
            if (!this.listeners.has(name)) this.listeners.set(name, []);
            this.listeners.get(name).push(fn);
        }
        isDestroyed() { return this.destroyed; }
        async loadFile(filePath) { this.loadedFile = filePath; }
        destroy() {
            this.destroyed = true;
            events.push('destroy');
        }
    }

    const nativeImage = {
        createFromBuffer(buf) {
            const text = buf.toString('utf8');
            const m = text.match(/^png:(\d+)x(\d+):/);
            const width = m ? Number(m[1]) : sliceWidth;
            const height = m ? Number(m[2]) : sliceHeight;
            return {
                isEmpty: () => false,
                getSize: () => ({ width, height }),
                toBitmap: () => Buffer.alloc(width * height * 4, 255),
            };
        },
        createFromBitmap(data, { width, height }) {
            return {
                toPNG: () => Buffer.from(JSON.stringify({ width, height, bytes: data.length })),
            };
        },
    };

    return { FakeBrowserWindow, nativeImage, windows, events };
}

for (const [mode, role, left, right, expected] of [
    ['panel', 'assistant', 54, 1125, [0, 154]],
    ['immersive', 'assistant', 228.5, 908.5, [228, 681]],
    ['bubble', 'user', 850, 1080, [850, 275]],
]) {
    test(`适应内容按 ${mode} 的可见左右沿截取，保留头像和名字`, async (t) => {
        const { window } = new JSDOM('', { runScripts: 'outside-only' });
        t.after(() => window.close());
        window.requestAnimationFrame = (callback) => callback();
        const rect = (a, b) => ({ left: a, right: b, top: 0, bottom: 60, width: b - a, height: 60 });
        window.Element.prototype.getBoundingClientRect = function () {
            if (this.matches('.message-item')) return rect(0, 1125);
            if (this.matches('.chat-avatar')) return role === 'user' ? rect(1085, 1125) : rect(0, 40);
            if (this.matches('.sender-name')) return rect(left, left + 100);
            return rect(left, right);
        };
        window.Range.prototype.getClientRects = () => [rect(left, left + 16)];
        const shots = [];
        const fake = createFakeElectron({ rects: (code) => window.eval(code), onScreenshot: ({ clip }) => shots.push([clip.x, clip.width]) });
        const engine = createCaptureEngine({ BrowserWindow: fake.FakeBrowserWindow, nativeImage: fake.nativeImage });
        t.after(() => engine.dispose());
        const avatar = mode === 'immersive' ? '' : '<div class="chat-avatar"></div>';
        const html = `<div class="message-item ${role}">${avatar}<div class="details-and-bubble-wrapper">
            <div class="name-time-block"><span class="sender-name">名字</span></div><div class="md-content"><p>好</p></div></div></div>`;
        await engine.render({ bodyAttrs: [['class', 'chat-presentation-' + mode]], items: [{ fit: true, width: 1125, html }] });
        assert.deepEqual(shots[0], expected);
    });
}

test('captureEngine 复用离屏窗口并在空闲超时后自动销毁，dispose 立即释放', async () => {
    const fake = createFakeElectron({ rects: [{ x: 4, y: 4, width: 120, height: 60 }] });
    const engine = createCaptureEngine({
        BrowserWindow: fake.FakeBrowserWindow,
        nativeImage: fake.nativeImage,
        hostFilePath: '/tmp/captureHost.html',
        idleMs: 60,
    });

    const payload = {
        requestId: 'r1',
        items: [{ html: '<div class="message-item">hi</div>', width: 120 }],
        background: [10, 20, 30],
        scale: 1.5,
        pad: 4,
        gap: 8,
    };

    const out1 = await engine.render(payload);
    const meta1 = JSON.parse(out1.toString('utf8'));
    assert.equal(meta1.width, 180 + 12); // 120*1.5 + 2*round(4*1.5)
    assert.equal(meta1.height, 90 + 12);
    assert.equal(fake.windows.length, 1);
    assert.equal(engine._debug.hasWindow(), true);

    // 在空闲阈值内发起第二次渲染：应复用同一离屏窗口，不重复创建；且等长主题变量改动必须使 headSig 失效
    await engine.render({
        ...payload,
        requestId: 'r2',
        scale: 1,
        headNodes: [{ type: 'style', id: 'theme', text: ':root{--a:#112233;}' }],
    });
    const out3 = await engine.render({
        ...payload,
        requestId: 'r2b',
        scale: 1,
        headNodes: [{ type: 'style', id: 'theme', text: ':root{--a:#aabbcc;}' }],
    });
    assert.ok(out3.length > 0);
    assert.equal(fake.windows.length, 1);
    assert.deepEqual(fake.events, ['create']);
    const sigs = fake.windows[0].executed
        .filter((s) => s.includes('"headSig":"'))
        .map((s) => s.match(/"headSig":"([^"]+)"/)?.[1]);
    assert.equal(new Set(sigs).size, 3);

    // 等待超过 60ms 空闲期：窗口应自动销毁释放
    await pause(110);
    assert.equal(engine._debug.hasWindow(), false);
    assert.deepEqual(fake.events, ['create', 'destroy']);

    // 再次渲染会自动重建，dispose() 立刻销毁
    await engine.render({ ...payload, requestId: 'r3' });
    assert.equal(fake.windows.length, 2);
    assert.equal(engine._debug.hasWindow(), true);
    engine.dispose();
    assert.equal(engine._debug.hasWindow(), false);
});

test('captureEngine 支持超长消息分段零缝拼接与 abort 中途打断', async () => {
    const shots = [];
    const fake = createFakeElectron({
        rects: [{ x: 0, y: 0, width: 100, height: 150 }],
        onScreenshot: async (params) => {
            shots.push(params.clip);
        },
    });
    const engine = createCaptureEngine({
        BrowserWindow: fake.FakeBrowserWindow,
        nativeImage: fake.nativeImage,
        hostFilePath: '/tmp/captureHost.html',
        idleMs: 500,
    });

    const out = await engine.render({
        requestId: 'tall-1',
        items: [{ html: '<div>tall</div>', width: 100 }],
        background: [0, 0, 0],
        scale: 1.5,
        pad: 0,
        gap: 8,
        sliceLimit: 100, // step = 66 (66 * 1.5 = 99 px), 150 -> 66 + 66 + 18
    });
    const meta = JSON.parse(out.toString('utf8'));
    assert.equal(shots.length, 3);
    assert.equal(shots[0].height, 66);
    assert.equal(shots[1].y, 66);
    assert.equal(shots[2].height, 18);
    assert.equal(meta.width, 150);
    assert.equal(meta.height, 225);

    // 模拟中途取消：第一个切片后触发 abort，立即抛出 AbortError 且不拍后续切片
    let shotCount = 0;
    const fakeAbort = createFakeElectron({
        rects: [{ x: 0, y: 0, width: 100, height: 200 }],
        onScreenshot: async () => {
            shotCount += 1;
            if (shotCount === 1) abortEngine.abort('abort-1');
        },
    });
    const abortEngine = createCaptureEngine({
        BrowserWindow: fakeAbort.FakeBrowserWindow,
        nativeImage: fakeAbort.nativeImage,
        hostFilePath: '/tmp/captureHost.html',
        idleMs: 500,
    });
    await assert.rejects(
        () => abortEngine.render({
            requestId: 'abort-1',
            items: [{ html: '<div>tall</div>', width: 100 }],
            background: [0, 0, 0],
            scale: 1,
            pad: 0,
            sliceLimit: 80,
        }),
        (err) => err?.name === 'AbortError',
    );
    assert.equal(shotCount, 1);
    engine.dispose();
    abortEngine.dispose();
});

test('collectCapturePayload 静态提取：剥离脚本/隐藏子树/拾取框、快照 canvas、过滤开关与修复裂图', () => {
    const dom = new JSDOM(`<!DOCTYPE html>
    <html data-vcp-theme="dark">
    <head>
        <link rel="stylesheet" href="style.css">
        <style id="vcpAppearanceLayoutVariables">:root{--x:1;}</style>
    </head>
    <body class="chat-body">
        <div class="chat-messages-container">
            <div id="chatMessages" class="chat-messages message-image-picking">
                <div class="message-item assistant" data-message-id="1" data-message-image-picked="">
                    <span class="message-image-pick-box">✓</span>
                    <div class="vcp-tool-use-bubble">tool</div>
                    <div class="vcp-thought-chain-bubble">thought</div>
                    <div class="hidden-node" style="display:none"><span>secret hidden</span></div>
                    <canvas id="anim" width="40" height="20"></canvas>
                    <img id="good" src="assets/ok.png" loading="lazy">
                    <img id="bad" src="assets/missing.png">
                    <script>alert(1)</script>
                    <svg viewBox="0 0 10 10"><script>alert(2)</script><rect width="10" height="10"/></svg>
                    <iframe src="x.html"></iframe>
                    <div class="message-timestamp" onclick="evil()">12:00</div>
                </div>
            </div>
        </div>
    </body></html>`, { url: 'file:///app/main.html', pretendToBeVisual: true });

    const { window } = dom;
    const { document } = window;
    const item = document.querySelector('.message-item');
    item.getBoundingClientRect = () => ({ width: 700, height: 120 });
    const canvas = document.getElementById('anim');
    canvas.toDataURL = () => 'data:image/png;base64,AAA=';
    canvas.getBoundingClientRect = () => ({ width: 40, height: 20 });

    const goodImg = document.getElementById('good');
    Object.defineProperty(goodImg, 'complete', { value: true });
    Object.defineProperty(goodImg, 'naturalWidth', { value: 100 });
    const badImg = document.getElementById('bad');
    Object.defineProperty(badImg, 'complete', { value: true });
    Object.defineProperty(badImg, 'naturalWidth', { value: 0 });

    const prevWindow = globalThis.window;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    globalThis.window = window;
    globalThis.getComputedStyle = window.getComputedStyle;
    try {
        const payload = collectCapturePayload(
            [item],
            { width: 640, tools: false, thoughts: false, timestamps: false, pad: 16, scale: 1.5 },
            { background: { r: 10, g: 11, b: 12 }, gap: 8 },
        );
        assert.equal(payload.baseHref, 'file:///app/main.html');
        assert.equal(payload.headNodes.length, 2);
        assert.equal(payload.headNodes[0].href, 'file:///app/style.css');
        assert.equal(payload.ancestors.length, 2);
        assert.deepEqual(payload.ancestors[1].attrs.find(([k]) => k === 'class'), ['class', 'chat-messages']);
        const html = payload.items[0].html;
        assert.doesNotMatch(html, /message-image-pick-box/);
        assert.doesNotMatch(html, /vcp-tool-use-bubble/);
        assert.doesNotMatch(html, /vcp-thought-chain-bubble/);
        assert.doesNotMatch(html, /message-timestamp/);
        assert.doesNotMatch(html, /secret hidden/);
        assert.doesNotMatch(html, /<script/);
        assert.doesNotMatch(html, /<iframe/);
        assert.match(html, /data:image\/png;base64,AAA=/);
        assert.match(html, /file:\/\/\/app\/assets\/ok\.png/);
        assert.match(html, /data:image\/gif;base64,R0lGOD/);
    } finally {
        globalThis.window = prevWindow;
        globalThis.getComputedStyle = prevGetComputedStyle;
        window.close();
    }
});

test('captureEngine 单消息单切片走直出 PNG 快路径，免重复解码拼接', async () => {
    const validPngHeader = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
        Buffer.from('IHDR'),
        Buffer.from([0x00, 0x00, 0x01, 0x90, 0x00, 0x00, 0x00, 0xc8, 0x08, 0x06, 0x00, 0x00, 0x00]),
    ]);
    let decodeCalls = 0;
    const fake = createFakeElectron({ rects: [{ x: 16, y: 16, width: 200, height: 100 }] });
    fake.nativeImage.createFromBuffer = () => {
        decodeCalls += 1;
        throw new Error('fast path should not decode PNG');
    };
    const origCreate = fake.FakeBrowserWindow;
    class DirectPngWindow extends origCreate {
        constructor(opts) {
            super(opts);
            const origSend = this.webContents.debugger.sendCommand.bind(this.webContents.debugger);
            this.webContents.debugger.sendCommand = async (method, params) => {
                if (method === 'Page.captureScreenshot') {
                    this.commands.push({ method, params });
                    return { data: validPngHeader.toString('base64') };
                }
                return origSend(method, params);
            };
        }
    }
    const engine = createCaptureEngine({
        BrowserWindow: DirectPngWindow,
        nativeImage: fake.nativeImage,
        hostFilePath: '/tmp/captureHost.html',
        idleMs: 200,
    });
    const out = await engine.render({
        requestId: 'fast-1',
        items: [{ html: '<div>fast</div>', width: 200 }],
        background: [20, 17, 14],
        scale: 1.5,
        pad: 16,
        gap: 8,
    });
    assert.equal(decodeCalls, 0);
    assert.deepEqual(out, validPngHeader);
    const shotCmd = fake.windows[0].commands.find((c) => c.method === 'Page.captureScreenshot');
    assert.deepEqual(shotCmd.params.clip, { x: 0, y: 0, width: 232, height: 132, scale: 1 });

    // 窄宽度排版（如 500px < 768px）必须沿用主窗口视口宽度，防止误触 @media (max-width: 768px) 窄屏样式。
    await engine.render({
        requestId: 'narrow-1',
        viewportWidth: 1440,
        items: [{ html: '<div>narrow</div>', width: 500 }],
        background: [20, 17, 14],
        scale: 1,
        pad: 16,
        gap: 8,
    });
    const metricsCmd = fake.windows[0].commands.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').at(-1);
    assert.equal(metricsCmd.params.width, 1440);
    engine.dispose();
});

test('renderer 延后 hold 到生成阶段、对已回收消息保守放开开关、并在 AbortSignal 时通知主进程中止', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="chatMessages">
            <div class="message-item assistant" data-message-id="m1" data-vcp-dom-evicted="true" style="width:700px"></div>
        </div>
    </body></html>`, { url: 'file:///app/main.html', pretendToBeVisual: true });
    const { window } = dom;
    const { document } = window;
    const item = document.querySelector('.message-item');
    item.getBoundingClientRect = () => ({ width: 700, height: 200 });

    const prevGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = window;
    globalThis.document = document;
    globalThis.getComputedStyle = window.getComputedStyle;
    window.HTMLCanvasElement.prototype.getContext = () => ({
        fillStyle: '',
        fillRect() {},
        getImageData: () => ({ data: [20, 17, 14, 255] }),
    });

    const events = [];
    const abortedIds = [];
    let resolveRender;
    try {
        const mod = await import(`../modules/messageImage/renderer/index.js?t=${Date.now()}`);
        mod.install({
            chatAPI: {
                messageImageRender: (payload) => {
                    events.push(`render:${payload.requestId}`);
                    return new Promise((r) => { resolveRender = r; });
                },
                messageImageAbort: (id) => {
                    abortedIds.push(id);
                    return Promise.resolve(true);
                },
                messageImageOutput: async () => ({ ok: true }),
            },
            messageRenderer: {
                holdMessagesForCapture: async (items) => {
                    events.push('hold');
                    items.forEach((n) => { delete n.dataset.vcpDomEvicted; });
                    return () => { events.push('release'); };
                },
            },
        });

        assert.deepEqual(mod._test.contentKinds([item]), { tools: true, thoughts: true, timestamps: true, floorNumbers: true });

        // Live (non-evicted) contentKinds checks for floorNumbers visibility
        const liveFloor = window.document.createElement('div');
        liveFloor.className = 'message-item assistant';
        liveFloor.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block"><div class="sender-name" data-vcp-message-floor="90">Nova</div></div><div class="md-content">hi</div></div>';
        const hiddenMeta = window.document.createElement('div');
        hiddenMeta.className = 'message-item user user-bubble-meta-hidden';
        hiddenMeta.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block" style="display:none"><div class="sender-name" data-vcp-message-floor="92">Spike</div></div><div class="md-content">hidden</div></div>';
        const islandOnly = window.document.createElement('div');
        islandOnly.className = 'message-item system';
        islandOnly.innerHTML = '<div class="md-content"><div class="sender-name" data-vcp-message-floor="888">Fake</div>sys</div>';
        window.document.getElementById('chatMessages')?.append(liveFloor, hiddenMeta, islandOnly);
        try {
            assert.equal(mod._test.contentKinds([liveFloor]).floorNumbers, true);
            assert.equal(mod._test.contentKinds([hiddenMeta]).floorNumbers, false);
            assert.equal(mod._test.contentKinds([islandOnly]).floorNumbers, false);

            // createSnapshot cache key must distinguish floorNumbers: false/undefined vs true
            const snapshot = mod._test.createSnapshot([liveFloor]);
            const snapUndef = await snapshot({ tools: true, thoughts: true, timestamps: true });
            const snapFalse = await snapshot({ tools: true, thoughts: true, timestamps: true, floorNumbers: false });
            const snapTrue = await snapshot({ tools: true, thoughts: true, timestamps: true, floorNumbers: true });
            assert.equal(snapFalse, snapUndef);
            assert.notEqual(snapTrue, snapFalse);
            const snapFalseDoc = new JSDOM(`<body>${snapFalse.items[0].html}</body>`).window.document;
            const snapTrueDoc = new JSDOM(`<body>${snapTrue.items[0].html}</body>`).window.document;
            assert.equal(snapFalseDoc.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.hasAttribute('data-vcp-message-floor'), false);
            assert.equal(snapTrueDoc.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.getAttribute('data-vcp-message-floor'), '90');
        } finally {
            liveFloor.remove();
            hiddenMeta.remove();
            islandOnly.remove();
        }

        const ac = new AbortController();
        const promise = mod._test.renderPreview([item], { width: 700, tools: true, thoughts: true, timestamps: true, pad: 16, scale: 1 }, { signal: ac.signal });
        for (let i = 0; i < 20 && !events.some((e) => e.startsWith('render:')); i += 1) {
            await pause(10);
        }
        assert.deepEqual(events.slice(0, 2), ['hold', 'release']);
        ac.abort();
        await assert.rejects(() => promise, (err) => err?.name === 'AbortError');
        assert.equal(abortedIds.length, 1);
        assert.match(abortedIds[0], /^msgimg-/);
        resolveRender?.(new Uint8Array());

        // 若在 holdMessagesForCapture 尚未 resolve 时就触发 abort，随后 resolve 时也必须自动释放 hold，不泄漏持锁计数。
        let pendingRelease = null;
        let leakedReleased = false;
        mod.install({
            chatAPI: {
                messageImageRender: async () => new Uint8Array(),
                messageImageAbort: async () => true,
                messageImageOutput: async () => ({ ok: true }),
            },
            messageRenderer: {
                holdMessagesForCapture: () => new Promise((r) => { pendingRelease = r; }),
            },
        });
        const ac2 = new AbortController();
        const holdPromise = mod._test.holdItems([item], ac2.signal);
        ac2.abort();
        await assert.rejects(() => holdPromise, (err) => err?.name === 'AbortError');
        pendingRelease(() => { leakedReleased = true; });
        await pause(10);
        assert.equal(leakedReleased, true);
    } finally {
        globalThis.window = prevGlobals.window;
        globalThis.document = prevGlobals.document;
        globalThis.getComputedStyle = prevGlobals.getComputedStyle;
        window.close();
    }
});

test('captureEngine 在 loadFile 失败后销毁坏窗口并允许下次重试恢复', async () => {
    const fake = createFakeElectron({ rects: [{ x: 0, y: 0, width: 100, height: 40 }] });
    let attempts = 0;
    class FlakyWindow extends fake.FakeBrowserWindow {
        async loadFile(filePath) {
            attempts += 1;
            if (attempts === 1) throw new Error('disk hiccup');
            return super.loadFile(filePath);
        }
    }
    const engine = createCaptureEngine({
        BrowserWindow: FlakyWindow,
        nativeImage: fake.nativeImage,
        hostFilePath: '/tmp/captureHost.html',
        idleMs: 200,
    });
    const payload = {
        requestId: 'recover-1',
        items: [{ html: '<div>ok</div>', width: 100 }],
        background: [10, 20, 30],
        scale: 1,
        pad: 0,
    };
    await assert.rejects(() => engine.render(payload), /disk hiccup/);
    assert.equal(engine._debug.hasWindow(), false);
    const out = await engine.render({ ...payload, requestId: 'recover-2' });
    assert.ok(out.length > 0);
    assert.equal(fake.windows.length, 2);
    engine.dispose();
});

for (const mode of ['abort', 'timeout']) {
    test(`captureEngine retires a stalled Chromium generation on ${mode}`, { timeout: 2000 }, async () => {
        let markStarted;
        const started = new Promise((resolve) => { markStarted = resolve; });
        const fake = createFakeElectron({
            onScreenshot: (_params, win) => {
                if (win !== fake.windows[0]) return;
                markStarted();
                return new Promise(() => {});
            },
        });
        const engine = createCaptureEngine({ BrowserWindow: fake.FakeBrowserWindow, nativeImage: fake.nativeImage, jobMs: 100 });
        const payload = { items: [{ html: '<div>test</div>', width: 100 }] };
        try {
            const first = assert.rejects(engine.render({ ...payload, requestId: 'stalled' }),
                mode === 'abort' ? { name: 'AbortError' } : /超时/);
            await started;
            const ignored = assert.rejects(engine.render({ ...payload, requestId: 'queued-cancel' }), { name: 'AbortError' });
            const second = engine.render({ ...payload, requestId: 'next' });
            assert.equal(engine.abort('queued-cancel'), true);
            assert.equal(fake.windows[0].destroyed, false);
            if (mode === 'abort') assert.equal(engine.abort('stalled'), true);
            await Promise.all([first, ignored]);
            assert.ok((await second).length);
            assert.deepEqual(fake.events, ['create', 'destroy', 'create']);
            assert.equal(engine.abort('stalled'), false);
        } finally {
            engine.dispose();
        }
    });
}

test('分页目录使用时间戳，重名才递增编号，文件仍为独占写入', async (t) => {
    const root = process.cwd();
    const url = pathToFileURL(path.join(root, 'main.html')).href;
    const senderFrame = { url };
    const sender = { mainFrame: senderFrame, isDestroyed: () => false, getType: () => 'window', getURL: () => url };
    const handlers = {};
    const electron = {
        app: { once() {}, removeListener() {}, getPath: () => root },
        ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, removeHandler() {} },
        BrowserWindow: { fromWebContents() {} },
        dialog: { showOpenDialog: async () => ({ filePaths: [root] }) },
        session: { fromPartition: () => ({
            webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {} },
            setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
        }) },
    };
    const id = require.resolve('electron');
    const feature = require.resolve('../modules/messageImage');
    const previous = [require.cache[id], require.cache[feature]];
    require.cache[id] = { exports: electron, loaded: true };
    delete require.cache[feature];
    t.after(() => [id, feature].forEach((key, i) => {
        if (previous[i]) require.cache[key] = previous[i];
        else delete require.cache[key];
    }));
    const handle = require(feature).register({ projectRoot: root });
    t.after(() => handle.dispose());
    const dirs = [];
    const files = [];
    t.mock.method(fs.promises, 'mkdtemp', async (prefix) => prefix + 'a8Kp2Z');
    t.mock.method(fs.promises, 'mkdir', async (dir) => {
        dirs.push(dir);
        if (dirs.length === 1) throw Object.assign(new Error('重名'), { code: 'EEXIST' });
    });
    t.mock.method(fs.promises, 'writeFile', async (file, _, options) => files.push([file, options.flag]));
    const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001000000000000000000', 'hex');
    const saved = await handlers['message-image:output']({ senderFrame, sender }, 'pages', [png, png]);
    assert.equal(saved.ok, true, saved.error);
    assert.match(path.basename(saved.filePath), /^对话 \d{8}-\d{6} \(2\)$/);
    assert.equal(saved.filePath, dirs[0] + ' (2)');
    assert.deepEqual(files, ['001.png', '002.png'].map((name) => [path.join(saved.filePath, name), 'wx']));
});

test('createCaptureSession 放行跨代 agentId 头像、群头像、集中头像、立绘缓存与用户头像，拦截 AppData 非受管资源', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msgimg-session-'));
    try {
        const projectRoot = path.join(tmp, 'project');
        const appDataRoot = path.join(projectRoot, 'AppData');
        const hostFilePath = path.join(projectRoot, 'modules', 'messageImage', 'captureHost.html');
        const gen1Agent = path.join(appDataRoot, 'Agents', '_Agent_1771589477517_1771589477517', 'avatar.png');
        const gen2Agent = path.join(appDataRoot, 'Agents', '____1792051189604', 'avatar.jpg');
        const gen3Agent = path.join(appDataRoot, 'Agents', '_Agent_Cod_1796000000000', 'avatar.webp');
        const groupAvatar = path.join(appDataRoot, 'AgentGroups', '________1773831250136', 'avatar.png');
        const centerAvatar = path.join(appDataRoot, 'avatarimage', '助手.png');
        const portraitCache = path.join(appDataRoot, 'PortraitCache', 'p1.webp');
        const attachmentImg = path.join(appDataRoot, 'UserData', 'attachments', 'a.png');
        const userAvatar = path.join(appDataRoot, 'UserData', 'user_avatar.png');
        const legacyUserAvatar = path.join(appDataRoot, 'user_avatar.png');
        const assetImg = path.join(projectRoot, 'assets', 'default_user_avatar.png');
        const blockedAppDataImg = path.join(appDataRoot, 'outside.png');
        const blockedUserDataTopicImg = path.join(appDataRoot, 'UserData', '_Agent_1771589477517_1771589477517', 'topics', 'leak.png');
        const blockedAgentConfig = path.join(appDataRoot, 'Agents', '_Agent_1771589477517_1771589477517', 'config.json');

        for (const f of [
            hostFilePath, gen1Agent, gen2Agent, gen3Agent, groupAvatar, centerAvatar,
            portraitCache, attachmentImg, userAvatar, legacyUserAvatar, assetImg,
            blockedAppDataImg, blockedUserDataTopicImg, blockedAgentConfig,
        ]) {
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.writeFileSync(f, 'x');
        }

        let beforeRequestHandler = null;
        const fakeSession = {
            fromPartition() {
                return {
                    webRequest: {
                        onBeforeRequest(fn) { beforeRequestHandler = fn; },
                        onBeforeSendHeaders() {},
                    },
                    setPermissionRequestHandler() {},
                    setPermissionCheckHandler() {},
                };
            },
        };

        createCaptureSession({ session: fakeSession, projectRoot, appDataRoot, hostFilePath });
        const check = (filePath, query = '', resourceType = 'image', method = 'GET') => {
            let decision = null;
            beforeRequestHandler(
                { method, resourceType, url: `${pathToFileURL(filePath).href}${query}` },
                (res) => { decision = !res.cancel; },
            );
            return decision;
        };

        assert.equal(check(hostFilePath, '', 'mainFrame'), true);
        assert.equal(check(gen1Agent, '?v=1771589477'), true);
        assert.equal(check(gen2Agent, '?v=1792051189'), true);
        assert.equal(check(gen3Agent, '?t=1796000000'), true);
        assert.equal(check(groupAvatar), true);
        assert.equal(check(centerAvatar), true);
        assert.equal(check(portraitCache), true);
        assert.equal(check(attachmentImg), true);
        assert.equal(check(userAvatar, '?t=1796000001'), true);
        assert.equal(check(legacyUserAvatar), true);
        assert.equal(check(assetImg), true);

        assert.equal(check(blockedAppDataImg), false);
        assert.equal(check(blockedUserDataTopicImg), false);
        assert.equal(check(blockedAgentConfig), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('严格动画岛可选，深层段落或图标不会让外层布局容器误判为两张卡片', (t) => {
    const { window } = new JSDOM(`<div data-vcp-animation-island="a"><article>A</article><article>B</article></div>
        <div id="vcp-root"><div><span><img></span></div><div><section><p>B</p></section></div></div>`);
    t.after(() => window.close());
    const cards = exportCards([window.document.body]);
    assert.deepEqual(cards.map(({ node }) => node.localName), ['article', 'article', 'div']);
    assert.equal(cards.at(-1).node.id, 'vcp-root');
});

test('exportCards 列出回复里 HTML 内容的纵向卡片；取下的卡片与适应内容标记写入负载', () => {
    const dom = new JSDOM(`<!DOCTYPE html><body><div id="chatMessages">
        <div class="message-item assistant" data-message-id="1" style="padding:0">
            <div class="details-and-bubble-wrapper"><div class="md-content">
                <p>正文</p>
                <div id="vcp-root"><style>.card{border:1px solid}</style>
                    <div class="card"><div class="t" style="font-weight:700">今日天气</div>多云</div>
                    <div class="card"><h3>未来三天</h3>小雨</div>
                </div>
                <pre><code><div id="vcp-root"><div class="card">代码里的示例</div></div></code></pre>
            </div></div>
        </div>
        <div class="message-item user" data-message-id="2" style="padding:0"><div id="vcp-root"><p>单块内容</p></div></div>
    </div></body>`, { url: 'file:///app/main.html', pretendToBeVisual: true });
    const { window } = dom;
    const items = [...window.document.querySelectorAll('.message-item')];
    for (const item of items) item.getBoundingClientRect = () => ({ width: 700, height: 120 });
    const prevWindow = globalThis.window;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    globalThis.window = window;
    globalThis.getComputedStyle = window.getComputedStyle;
    try {
        const cards = exportCards(items);
        assert.deepEqual(cards.map((card) => card.label), ['消息 1 · 1. 今日天气', '消息 1 · 2. 未来三天', '消息 2 · 3. 单块内容']);
        const settings = { tools: true, thoughts: true, pad: 0, scale: 1, fit: true, width: null, omittedCards: [0, 2] };
        const payload = collectCapturePayload(items, settings, { background: { r: 0, g: 0, b: 0 } });
        // 快照保留全部卡片并标上序号，取下哪几张由排版时决定
        assert.match(payload.items[0].html, /data-message-image-cards=""/);
        assert.match(payload.items[0].html, /data-message-image-card="0"[^>]*>\s*<div class="t"/);
        assert.match(payload.items[0].html, /data-message-image-card="1"/);
        assert.match(payload.items[1].html, /id="vcp-root" data-message-image-card="2"/);
        assert.deepEqual(payload.layout, { fontSize: 0, stretch: false, omitted: [0, 2], transparent: false });
        assert.equal(payload.items[0].fit, true);
        assert.equal(collectCapturePayload([items[1]], settings).items[0].fit, true);
        assert.equal(payload.items[1].fit, true);
        assert.equal(payload.page, undefined);
        const paged = collectCapturePayload(items.slice(0, 1), { ...settings, fit: undefined, width: 360, page: { width: 1080, height: 1920 } },
            { background: { r: 0, g: 0, b: 0 } });
        assert.deepEqual(paged.page, { width: 1080, height: 1920 });
        assert.equal(paged.items[0].width, 360);
        assert.equal(paged.layout.stretch, true);
    } finally {
        globalThis.window = prevWindow;
        globalThis.getComputedStyle = prevGetComputedStyle;
        window.close();
    }
});

test('collectCapturePayload 在关闭工具调用时清理空壳角色分界线与 tool-process 外壳，但保留真实正文与非空分界', () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="chatMessages">
            <div class="message-item assistant" id="m-legacy">
                <div class="md-content">
                    <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                    <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">res1</div>
                    <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                    <br>
                    <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                    <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">res2</div>
                    <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                    <br>
                    <p class="answer">最终回答</p>
                </div>
            </div>
            <div class="message-item assistant" id="m-mixed">
                <div class="md-content">
                    <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                    <p class="keep-me">分界内正文</p>
                    <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">res</div>
                    <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                    <div class="vcp-role-divider role-assistant type-start"><span class="divider-text">Assistant 分界之始</span></div>
                    <div class="vcp-role-divider role-assistant type-end"><span class="divider-text">Assistant 分界之末</span></div>
                </div>
            </div>
            <div class="message-item assistant" id="m-process-collapsed">
                <div class="md-content">
                    <section class="vcp-tool-process" data-variant="turn">
                        <button type="button" class="vcp-tool-process-toggle" data-vcp-block-type="tool-process">已处理 · 2 次工具调用</button>
                        <div class="vcp-tool-process-body" style="display:none">
                            <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">req</div>
                        </div>
                        <button type="button" class="vcp-tool-process-artifact" data-vcp-block-type="tool-process">图片 / 媒体结果 · 查看</button>
                    </section>
                    <section class="vcp-tool-process" data-vcp-block-type="tool-process">
                        <button type="button" class="vcp-tool-process-toggle">工具过程 · 1 请求</button>
                        <div class="vcp-tool-process-body"><div class="vcp-tool-use-bubble">req2</div></div>
                    </section>
                    <p class="final">折叠后顶格正文</p>
                </div>
            </div>
            <div class="message-item assistant" id="m-process-expanded">
                <div class="md-content">
                    <section class="vcp-tool-process" data-variant="turn">
                        <button type="button" class="vcp-tool-process-toggle" data-vcp-block-type="tool-process">已处理 · 2 次工具调用</button>
                        <div class="vcp-tool-process-body">
                            <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">req1</div>
                            <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                            <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">res1</div>
                            <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                            <p class="mid-prose">中间说明正文</p>
                            <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">req2</div>
                        </div>
                    </section>
                    <p class="final">展开后最终回答</p>
                </div>
            </div>
            <div class="message-item assistant" id="m-nested-trailing">
                <div class="md-content">
                    <p class="lead">前段正文</p>
                    <div class="vcp-role-divider role-assistant type-start"><span class="divider-text">Assistant 分界之始</span></div>
                    <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                    <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">nested</div>
                    <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                    <div class="vcp-role-divider role-assistant type-end"><span class="divider-text">Assistant 分界之末</span></div>
                    <br>
                </div>
            </div>
            <div class="message-item assistant" id="m-between-prose">
                <div class="md-content">
                    <p class="p1">上段</p>
                    <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">req</div>
                    <br>
                    <p class="p2">下段</p>
                </div>
            </div>
            <div class="message-item assistant" id="m-unwrapped-batch-data">
                <div class="md-content">
                    <div class="vcp-role-divider role-user type-start"><span class="divider-text">User 分界之始</span></div>
                    <pre data-vcp-tool-data="true" data-vcp-block-type="tool-batch-data">【工具返回批次开始】</pre>
                    <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary" data-vcp-tool-data="true">摘要</div>
                    <pre data-vcp-tool-data="true" data-vcp-block-type="tool-batch-data">【工具返回批次结束】</pre>
                    <div class="vcp-role-divider role-user type-end"><span class="divider-text">User 分界之末</span></div>
                    <p class="after-batch">批次后正文</p>
                </div>
            </div>
            <div class="message-item assistant" id="m-trailing-multi-tools">
                <div class="md-content">
                    <p class="only-prose">唯一正文</p>
                    <br>
                    <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">t1</div>
                    <br>
                    <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">t2</div>
                    <br>
                </div>
            </div>
        </div>
    </body></html>`, { url: 'file:///app/index.html' });

    const prevGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        getComputedStyle: globalThis.getComputedStyle,
    };
    const { window } = dom;
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.getComputedStyle = window.getComputedStyle.bind(window);
    try {
        const parse = (html) => new JSDOM(html).window.document;
        const baseOpts = { width: 640, thoughts: true, timestamps: true, pad: 12, scale: 1 };

        // 1. legacy 模式连续多组 User 分界包裹工具结果 -> 全清且去掉开头孤立 <br>
        const legacyOff = collectCapturePayload([window.document.getElementById('m-legacy')], { ...baseOpts, tools: false });
        const legacyDoc = parse(legacyOff.items[0].html);
        assert.equal(legacyDoc.querySelectorAll('.vcp-role-divider').length, 0);
        assert.equal(legacyDoc.querySelectorAll('.vcp-tool-result-bubble').length, 0);
        assert.equal(legacyDoc.querySelectorAll('.md-content br').length, 0);
        assert.equal(legacyDoc.querySelector('.answer')?.textContent, '最终回答');

        // tools: true 时必须原样保留
        const legacyOn = collectCapturePayload([window.document.getElementById('m-legacy')], { ...baseOpts, tools: true });
        const legacyOnDoc = parse(legacyOn.items[0].html);
        assert.equal(legacyOnDoc.querySelectorAll('.vcp-role-divider').length, 4);
        assert.equal(legacyOnDoc.querySelectorAll('.vcp-tool-result-bubble').length, 2);

        // 2. 分界内夹杂真实正文，以及本身不含工具的空分界 -> 分界线都必须保留
        const mixedOff = collectCapturePayload([window.document.getElementById('m-mixed')], { ...baseOpts, tools: false });
        const mixedDoc = parse(mixedOff.items[0].html);
        assert.equal(mixedDoc.querySelectorAll('.vcp-tool-result-bubble').length, 0);
        assert.equal(mixedDoc.querySelectorAll('.vcp-role-divider').length, 4);
        assert.equal(mixedDoc.querySelector('.keep-me')?.textContent, '分界内正文');

        // 3. process 折叠态与 grouped 纯工具组 -> 整块外壳连同空 <section> 一并清除
        const collapsedOff = collectCapturePayload([window.document.getElementById('m-process-collapsed')], { ...baseOpts, tools: false });
        const collapsedDoc = parse(collapsedOff.items[0].html);
        assert.equal(collapsedDoc.querySelectorAll('.vcp-tool-process').length, 0);
        assert.equal(collapsedDoc.querySelectorAll('[data-vcp-block-type="tool-process"]').length, 0);
        assert.equal(collapsedDoc.querySelector('.final')?.textContent, '折叠后顶格正文');

        // 4. process 展开态含中间正文 -> 删按钮、工具与空壳分界，完整保留中间正文
        const expandedOff = collectCapturePayload([window.document.getElementById('m-process-expanded')], { ...baseOpts, tools: false });
        const expandedDoc = parse(expandedOff.items[0].html);
        assert.equal(expandedDoc.querySelectorAll('[data-vcp-block-type="tool-process"]').length, 0);
        assert.equal(expandedDoc.querySelectorAll('.vcp-tool-use-bubble, .vcp-tool-result-bubble, .vcp-role-divider').length, 0);
        assert.equal(expandedDoc.querySelector('.mid-prose')?.textContent, '中间说明正文');
        assert.equal(expandedDoc.querySelector('.final')?.textContent, '展开后最终回答');

        // 4b. floorNumbers 默认关（undefined/false 均剥离），显式 true 保留（含 user 与嵌套 HTML 岛假 .sender-name）
        const floorItem = window.document.createElement('div');
        floorItem.className = 'message-item assistant';
        floorItem.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block"><div class="sender-name" data-vcp-message-floor="90">Nova</div></div><div class="md-content"><div class="sender-name" id="island-fake" data-vcp-message-floor="999">Fake</div>hi</div></div>';
        const userFloorItem = window.document.createElement('div');
        userFloorItem.className = 'message-item user';
        userFloorItem.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block"><div class="sender-name" data-vcp-message-floor="91">Spike</div></div><div class="md-content">yo</div></div>';
        window.document.getElementById('chatMessages')?.append(floorItem, userFloorItem);
        try {
            const floorUndefined = parse(collectCapturePayload([floorItem], baseOpts).items[0].html);
            const floorFalse = parse(collectCapturePayload([floorItem], { ...baseOpts, floorNumbers: false }).items[0].html);
            const floorTrue = parse(collectCapturePayload([floorItem], { ...baseOpts, floorNumbers: true }).items[0].html);
            const userFloorFalse = parse(collectCapturePayload([userFloorItem], { ...baseOpts, floorNumbers: false }).items[0].html);
            const userFloorTrue = parse(collectCapturePayload([userFloorItem], { ...baseOpts, floorNumbers: true }).items[0].html);
            assert.equal(floorUndefined.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.hasAttribute('data-vcp-message-floor'), false);
            assert.equal(floorFalse.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.hasAttribute('data-vcp-message-floor'), false);
            assert.equal(floorTrue.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.getAttribute('data-vcp-message-floor'), '90');
            assert.equal(userFloorFalse.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.hasAttribute('data-vcp-message-floor'), false);
            assert.equal(userFloorTrue.querySelector('.message-item > .details-and-bubble-wrapper > .name-time-block > .sender-name')?.getAttribute('data-vcp-message-floor'), '91');
        } finally {
            floorItem.remove();
            userFloorItem.remove();
        }

        // 5. 嵌套分界包裹工具结果 + 末尾孤立 <br> -> 一并清除，保留前段正文
        const nestedOff = collectCapturePayload([window.document.getElementById('m-nested-trailing')], { ...baseOpts, tools: false });
        const nestedDoc = parse(nestedOff.items[0].html);
        assert.equal(nestedDoc.querySelectorAll('.vcp-role-divider, .vcp-tool-result-bubble').length, 0);
        assert.equal(nestedDoc.querySelectorAll('.md-content br').length, 0);
        assert.equal(nestedDoc.querySelector('.lead')?.textContent, '前段正文');

        // 6. 上下两段正文之间被工具隔开的单个 <br> -> 保留分隔，避免两段文字粘连
        const betweenOff = collectCapturePayload([window.document.getElementById('m-between-prose')], { ...baseOpts, tools: false });
        const betweenDoc = parse(betweenOff.items[0].html);
        assert.equal(betweenDoc.querySelectorAll('.vcp-tool-use-bubble').length, 0);
        assert.equal(betweenDoc.querySelectorAll('.md-content br').length, 1);
        assert.equal(betweenDoc.querySelector('.p1')?.textContent, '上段');
        assert.equal(betweenDoc.querySelector('.p2')?.textContent, '下段');

        // 7. tool-batch 拆壳后的 data-vcp-tool-data 残余 <pre> -> 一并清除，不阻塞外层分界线清理
        const batchOff = collectCapturePayload([window.document.getElementById('m-unwrapped-batch-data')], { ...baseOpts, tools: false });
        const batchDoc = parse(batchOff.items[0].html);
        assert.equal(batchDoc.querySelectorAll('[data-vcp-tool-data], .vcp-tool-call-summary-bubble, .vcp-role-divider').length, 0);
        assert.equal(batchDoc.querySelector('.after-batch')?.textContent, '批次后正文');

        // 8. 末尾多组工具与前后多个 <br> -> 末尾空隙对称清干净
        const trailOff = collectCapturePayload([window.document.getElementById('m-trailing-multi-tools')], { ...baseOpts, tools: false });
        const trailDoc = parse(trailOff.items[0].html);
        assert.equal(trailDoc.querySelectorAll('.vcp-tool-use-bubble').length, 0);
        assert.equal(trailDoc.querySelectorAll('.md-content br').length, 0);
        assert.equal(trailDoc.querySelector('.only-prose')?.textContent, '唯一正文');
    } finally {
        globalThis.window = prevGlobals.window;
        globalThis.document = prevGlobals.document;
        globalThis.getComputedStyle = prevGlobals.getComputedStyle;
        window.close();
    }
});
