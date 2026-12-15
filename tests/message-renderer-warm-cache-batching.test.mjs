import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const markedLib = require('marked');

function createRef(initialValue) {
    let value = initialValue;
    return {
        get: () => value,
        set: nextValue => { value = nextValue; },
    };
}

function createVisibilityStub() {
    return {
        initializeVisibilityOptimizer() {},
        observeMessage() {},
        unobserveMessage() {},
        destroyVisibilityOptimizer() {},
        isMessageInHotZone: () => true,
        recheckVisibility() {},
        registerAnimeInstance() {},
        registerThreeContext() {},
        registerCanvasAnimation() {},
        isMessagePaused: () => false,
        createPausableRAF: () => callback => setTimeout(() => callback(Date.now()), 0),
        createPausableTimerAPI: () => ({ setTimeout, clearTimeout, setInterval, clearInterval }),
    };
}

function setupRenderer({ trackIdle = false } = {}) {
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-messages-container"><div id="chat"></div></div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true },
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
    };

    let idleCalls = 0;
    let rafCalls = 0;
    const longDelays = [];
    const origSetTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (fn, delay, ...rest) => {
        if (Number(delay) >= 500) longDelays.push(Number(delay));
        return origSetTimeout(fn, delay, ...rest);
    };
    if (trackIdle) {
        dom.window.requestIdleCallback = (cb) => {
            idleCalls += 1;
            return origSetTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0);
        };
        dom.window.cancelIdleCallback = (id) => dom.window.clearTimeout(id);
        dom.window.requestAnimationFrame = (cb) => {
            rafCalls += 1;
            return origSetTimeout(() => cb(Date.now()), 0);
        };
        dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id);
    }

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;

    return {
        dom,
        getCounts: () => ({ idleCalls, rafCalls, longDelays: [...longDelays] }),
        resetCounts: () => { idleCalls = 0; rafCalls = 0; longDelays.length = 0; },
        restore: async (renderer) => {
            await renderer?.dispose?.();
            globalThis.window = savedGlobals.window;
            globalThis.document = savedGlobals.document;
            globalThis.Node = savedGlobals.Node;
            globalThis.NodeFilter = savedGlobals.NodeFilter;
            globalThis.HTMLElement = savedGlobals.HTMLElement;
            globalThis.MutationObserver = savedGlobals.MutationObserver;
            dom.window.close();
        },
    };
}

async function initRenderer(dom, rendererOptions = {}) {
    const [{ createStreamProjection }, { createStreamTransientHistory }, { createMessageRenderer }] = await Promise.all([
        import('../modules/renderer/streamManager.js'),
        import('../modules/chat/streamTransientHistory.js'),
        import('../modules/messageRenderer.js'),
    ]);
    const historyRef = createRef([]);
    const selectedRef = createRef({ id: 'agent-1', type: 'agent', name: 'Nova', avatarUrl: '', config: {} });
    const topicRef = createRef('topic-1');
    const settingsRef = createRef({ enableSmoothStreaming: false, enableAiMessageButtons: true, userAvatarUrl: '' });
    const repository = { async getHistory() { return historyRef.get(); }, async saveHistory() { return { success: true }; } };
    const transientStreamHistory = createStreamTransientHistory({
        repository,
        currentHistory: { get: historyRef.get, replace: historyRef.set },
    });
    const streamProjection = createStreamProjection();
    const renderer = createMessageRenderer({
        streamManager: streamProjection,
        visibilityOptimizer: createVisibilityStub(),
        enableContextMenu: false,
        enableMiddleClick: false,
        exposeGlobalCommands: false,
        enableRenderWorker: false,
        ...rendererOptions,
    });
    const root = dom.window.document.getElementById('chat');
    const markedInstance = new markedLib.Marked({ gfm: true, tables: true, breaks: true, pedantic: false });
    renderer.initializeMessageRenderer({
        chatMessagesDiv: root,
        electronAPI: {
            async getEmoticonLibrary() { return []; },
            onDesktopStatus() { return () => {}; },
            openImageViewer() {},
            showImageContextMenu() {},
            sovitsStop() {},
            async saveAvatarColor() { return { success: true }; },
        },
        chatRepository: repository,
        historyMutationAuthority: {
            async mutate(_c, m) { return m([...historyRef.get()]); },
            async replace(_c, h) { return h; },
        },
        transientStreamHistory,
        markedInstance,
        morphdom: require('morphdom'),
        uiHelper: { scrollToBottom() {}, showToastNotification() {} },
        currentChatHistoryRef: historyRef,
        currentSelectedItemRef: selectedRef,
        currentTopicIdRef: topicRef,
        globalSettingsRef: settingsRef,
        summarizeTopicFromMessages: async () => null,
        handleCreateBranch: async () => null,
        messageCommands: {
            updateSendButtonState() {},
            syncNextUiEmptyStateWithMessages() {},
            handleSendMessage: async () => {},
        },
    });
    return { renderer, root, historyRef };
}

test('warm renderHtmlCache skips requestIdleCallback starvation and cold batchDelay, while holding >500 entries across 10 topics when configured', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env.dom, {
            renderHtmlCacheMaxEntries: 2500,
            renderHtmlCacheMaxBytes: 64 * 1024 * 1024,
        }));
        const makeTopic = (prefix, count) => Array.from({ length: count }, (_, idx) => ({
            id: `${prefix}_msg_${idx}`,
            role: idx % 2 === 0 ? 'user' : 'assistant',
            content: `Topic **${prefix}** message #${idx} with ` + '`code`' + ' and details.',
            timestamp: 1700000000000 + idx,
        }));

        // Render 10 topics of 65 messages each = 650 entries (> old 500-entry limit)
        const targetHistory = makeTopic('t0', 65);
        await renderer.renderHistory(targetHistory, { initialBatch: 5, batchSize: 10, batchDelay: 1 });
        for (let t = 1; t <= 9; t++) {
            renderer.clearChat();
            await renderer.renderHistory(makeTopic(`t${t}`, 65), { initialBatch: 65, batchSize: 65, batchDelay: 0 });
        }
        const multiTopicStats = renderer.getRenderHtmlCacheStats();
        assert.ok(multiTopicStats.entries >= 600, `expected >=600 cached templates across 10 topics, got ${multiTopicStats.entries}`);
        assert.equal(multiTopicStats.evictions, 0, '10 medium-long topics must not evict each other');

        // Cold render used requestIdleCallback for older batches; warm switch-back to t0 uses animationFrame with 0 misses and skips batchDelay
        renderer.clearChat();
        env.resetCounts();
        const missesBefore = renderer.getRenderHtmlCacheStats().misses;
        await renderer.renderHistory(targetHistory, { initialBatch: 5, batchSize: 10, batchDelay: 2000 });
        const counts = env.getCounts();
        const afterStats = renderer.getRenderHtmlCacheStats();

        assert.equal(afterStats.misses, missesBefore, 'returning to t0 after 9 other topics must hit cache with 0 misses');
        assert.equal(counts.idleCalls, 0, 'warm cached batches must use animationFrame rather than idle-starvable requestIdleCallback');
        assert.ok(counts.rafCalls > 0, 'warm batches still yield cleanly across animation frames');
        assert.deepEqual(counts.longDelays, [], 'warm batches must skip artificial batchDelay sleep');

        // Switching to a brand-new cold topic still uses cold idle throttling
        renderer.clearChat();
        env.resetCounts();
        await renderer.renderHistory(makeTopic('cold_new', 25), { initialBatch: 5, batchSize: 10, batchDelay: 1 });
        assert.ok(env.getCounts().idleCalls >= 2, 'cold uncached topic must keep conservative requestIdleCallback throttling');
    } finally {
        await env.restore(renderer);
    }
});

test('imageHandler caches natural dimensions and messageRenderer restores known shell containIntrinsicSize across topic switches', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        const { createImageHandler } = await import('../modules/renderer/imageHandler.js');
        const imgHandler = createImageHandler();
        const root = env.dom.window.document.getElementById('chat');
        imgHandler.initialize({
            electronAPI: { openImageViewer() {}, showImageContextMenu() {} },
            chatMessagesDiv: root,
        });

        const body1 = env.dom.window.document.createElement('div');
        imgHandler.setContentAndProcessImages(body1, '<img src="http://127.0.0.1/emoticon.png" width="85">', 'm1');
        const img1 = body1.querySelector('img');
        Object.defineProperty(img1, 'naturalWidth', { value: 200 });
        Object.defineProperty(img1, 'naturalHeight', { value: 100 });
        img1.dispatchEvent(new env.dom.window.Event('load'));

        const body2 = env.dom.window.document.createElement('div');
        imgHandler.setContentAndProcessImages(body2, '<img src="http://127.0.0.1/emoticon.png" width="85">', 'm2');
        const img2 = body2.querySelector('img');
        assert.equal(img2.getAttribute('height'), '43');
        assert.equal(img2.style.aspectRatio, '200 / 100');
        assert.equal(img2.loading, 'lazy');
        imgHandler.dispose();

        // Now verify knownMessageHeights persists across clearChat() -> revisit at matching width
        ({ renderer } = await initRenderer(env.dom, {
            renderHtmlCacheMaxEntries: 2500,
            renderHtmlCacheMaxBytes: 64 * 1024 * 1024,
        }));
        Object.defineProperty(root, 'clientWidth', { value: 800, configurable: true });
        const history = [{ id: 'msg_tall', role: 'assistant', content: 'Hello **world**', timestamp: 1700000000001 }];
        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 10, batchDelay: 0 });
        const mounted = root.querySelector('.message-item[data-message-id="msg_tall"]');
        mounted.dataset.vcpMeasuredHeight = '1842.5';
        renderer.clearChat();

        let settledEvents = 0;
        root.addEventListener('vcp:history-render-settled', () => { settledEvents++; });
        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 10, batchDelay: 0 });
        const revisited = root.querySelector('.message-item[data-message-id="msg_tall"]');
        assert.equal(revisited.style.containIntrinsicSize, 'auto 1842.5px');
        assert.equal(revisited.dataset.vcpMeasuredHeight, '1842.5');
        assert.equal(settledEvents, 1);
    } finally {
        await env.restore(renderer);
    }
});

test('warm far-offscreen messages mount directly as pre-measured cold shells with preserved preview text', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let historyRef;
        ({ renderer, historyRef } = await initRenderer(env.dom, {
            renderHtmlCacheMaxEntries: 2500,
            renderHtmlCacheMaxBytes: 64 * 1024 * 1024,
        }));
        const root = env.dom.window.document.getElementById('chat');
        const container = env.dom.window.document.querySelector('.chat-messages-container');
        Object.defineProperty(root, 'clientWidth', { value: 900, configurable: true });
        Object.defineProperty(container, 'clientWidth', { value: 900, configurable: true });
        container.getBoundingClientRect = () => ({ top: 0, bottom: 700, height: 700 });

        const history = Array.from({ length: 16 }, (_, idx) => ({
            id: `pre_cold_${idx}`,
            role: idx % 2 === 0 ? 'user' : 'assistant',
            content: `Pre-cold **message** #${idx}`,
            timestamp: 1700000000000 + idx,
        }));
        historyRef.set(history);

        // Mock bounding boxes so offscreenDomWindow treats messages 0..9 as far (>3000px above viewport)
        const origCreateEl = env.dom.window.Document.prototype.createElement;
        env.dom.window.Document.prototype.createElement = function(tag, opts) {
            const el = origCreateEl.call(this, tag, opts);
            if (String(tag).toLowerCase() === 'div') {
                el.getBoundingClientRect = () => {
                    const msg = el.closest?.('.message-item');
                    const id = el.dataset?.messageId || msg?.dataset?.messageId || '';
                    const m = /^pre_cold_(\d+)$/.exec(id);
                    if (!m) return { top: 0, bottom: 100, height: 100 };
                    const idx = Number(m[1]);
                    if (el.classList?.contains('md-content')) return { top: -8000, bottom: -7000, height: 900 };
                    if (idx < 10) return { top: -15000 + idx * 1000, bottom: -14000 + idx * 1000, height: 960 };
                    return { top: 100 + (idx - 10) * 100, bottom: 200 + (idx - 10) * 100, height: 960 };
                };
            }
            return el;
        };

        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 16, batchDelay: 0 });
        // Trigger offscreen eviction on cold pass so knownMessageHeights records evictable=true & previewText
        for (const item of root.querySelectorAll('.message-item')) {
            const c = item.querySelector('.md-content');
            if (c) c.dataset.vcpOffscreenReady = 'true';
        }
        await new Promise(r => setTimeout(r, 50));
        // Force an offscreen check by dispatching scroll on container
        container.dispatchEvent(new env.dom.window.Event('scroll'));
        await new Promise(r => setTimeout(r, 50));

        const statsBeforeRevisit = renderer.getOffscreenStats();
        assert.ok(statsBeforeRevisit.cold >= 5, `expected cold evictions on pass 1, got ${statsBeforeRevisit.cold}`);

        renderer.clearChat();
        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 16, batchDelay: 10 });
        const statsAfterRevisit = renderer.getOffscreenStats();
        assert.ok(statsAfterRevisit.cold >= 5, `expected pre-evicted cold shells on revisit, got ${statsAfterRevisit.cold}`);
        const firstCold = root.querySelector('.message-item[data-message-id="pre_cold_0"]');
        assert.equal(firstCold.dataset.vcpDomEvicted, 'true');
        assert.equal(firstCold.style.height, '960px');

        const { readMessagePreviewText } = await import('../modules/renderer/messagePreviewText.js');
        assert.match(readMessagePreviewText(firstCold), /Pre-cold message #0/);

        renderer.clearChat();
        const edited = history.map((msg, i) => i ? msg : { ...msg, content: 'short' });
        historyRef.set(edited);
        await renderer.renderHistory(edited, { initialBatch: 5, batchSize: 16, batchDelay: 0 });
        const changed = root.querySelector('[data-message-id="pre_cold_0"]');
        assert.equal(changed.dataset.vcpKnownShellHeight, undefined);
        changed.getBoundingClientRect = () => ({ top: -9000, bottom: -8920, height: 80 });
        const body = changed.querySelector('.md-content');
        body.getBoundingClientRect = () => ({ height: 60 });
        body.dataset.vcpOffscreenReady = 'true';
        container.dispatchEvent(new env.dom.window.Event('scroll'));
        // Unknown-height shells are measured only after scrolling has been idle for about 100ms.
        await new Promise(r => setTimeout(r, 150));
        assert.equal(changed.style.height, '80px');
    } finally {
        await env.restore(renderer);
    }
});

test('knownMessageHeights and preEvictMap survive 15px scrollbar disappearance after clearChat()', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let historyRef;
        ({ renderer, historyRef } = await initRenderer(env.dom, {
            renderHtmlCacheMaxEntries: 2500,
            renderHtmlCacheMaxBytes: 64 * 1024 * 1024,
        }));
        const root = env.dom.window.document.getElementById('chat');
        const container = env.dom.window.document.querySelector('.chat-messages-container');
        let overflowed = true;
        Object.defineProperty(container, 'offsetWidth', { get: () => 545, configurable: true });
        Object.defineProperty(container, 'clientWidth', { get: () => (overflowed ? 530 : 545), configurable: true });
        Object.defineProperty(container, 'clientHeight', { get: () => 500, configurable: true });
        Object.defineProperty(container, 'scrollHeight', { get: () => (overflowed ? 12000 : 0), configurable: true });
        Object.defineProperty(root, 'clientWidth', { get: () => (overflowed ? 530 : 545), configurable: true });
        container.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 });

        const history = Array.from({ length: 12 }, (_, idx) => ({
            id: `sb_cold_${idx}`,
            role: idx % 2 === 0 ? 'user' : 'assistant',
            content: `Scrollbar test prefix 1234567890 **msg** 12345678901234567890 suffix #${idx}`,
            timestamp: 1700000000000 + idx,
        }));
        historyRef.set(history);

        const origCreateEl = env.dom.window.Document.prototype.createElement;
        env.dom.window.Document.prototype.createElement = function(tag, opts) {
            const el = origCreateEl.call(this, tag, opts);
            if (String(tag).toLowerCase() === 'div') {
                el.getBoundingClientRect = () => {
                    const msg = el.closest?.('.message-item');
                    const id = el.dataset?.messageId || msg?.dataset?.messageId || '';
                    const m = /^sb_cold_(\d+)$/.exec(id);
                    if (!m) return { top: 0, bottom: 100, height: 100 };
                    const idx = Number(m[1]);
                    if (el.classList?.contains('md-content')) return { top: -8000, bottom: -7000, height: 1100 };
                    if (idx < 8) return { top: -15000 + idx * 1200, bottom: -13800 + idx * 1200, height: 1200 };
                    return { top: 100 + (idx - 8) * 100, bottom: 200 + (idx - 8) * 100, height: 1200 };
                };
            }
            return el;
        };

        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 12, batchDelay: 0 });
        for (const item of root.querySelectorAll('.message-item')) {
            const c = item.querySelector('.md-content');
            if (c) c.dataset.vcpOffscreenReady = 'true';
        }
        await new Promise(r => setTimeout(r, 40));
        container.dispatchEvent(new env.dom.window.Event('scroll'));
        await new Promise(r => setTimeout(r, 40));
        assert.ok(renderer.getOffscreenStats().cold >= 6);

        // Emulate empty container after clearChat: scrollbar disappears (530 -> 545)
        renderer.clearChat();
        overflowed = false;
        await renderer.renderHistory(history, { initialBatch: 5, batchSize: 12, batchDelay: 10 });
        const firstCold = root.querySelector('.message-item[data-message-id="sb_cold_0"]');
        assert.equal(firstCold.dataset.vcpDomEvicted, 'true', 'scrollbar disappearance must not invalidate preEvictMap');
        assert.equal(firstCold.style.height, '1200px');

        // Same-length mid-message edit on a cold-evicted item must invalidate preEvictMap and render fresh content
        const edited = history.map((msg, idx) => idx === 0
            ? { ...msg, content: 'Scrollbar test prefix 1234567890 **NEW** 12345678901234567890 suffix #0' } // exact same length and first/last 24 characters
            : msg);
        assert.equal(edited[0].content.length, history[0].content.length);
        assert.equal(edited[0].content.slice(0, 24), history[0].content.slice(0, 24));
        assert.equal(edited[0].content.slice(-24), history[0].content.slice(-24));
        historyRef.set(edited);
        renderer.clearChat();
        await renderer.renderHistory(edited, { initialBatch: 5, batchSize: 12, batchDelay: 10 });
        const rerenderedFirst = root.querySelector('.message-item[data-message-id="sb_cold_0"]');
        assert.notEqual(rerenderedFirst.dataset.vcpDomEvicted, 'true', 'same-length mid edit must invalidate cold pre-eviction');
        assert.match(rerenderedFirst.textContent, /NEW/);
    } finally {
        await env.restore(renderer);
    }
});
