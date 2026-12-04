import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function setupScrollTestEnv({ viewportHeight = 800, heightById = new Map(), defaultHeight = 200 } = {}) {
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
        ResizeObserver: globalThis.ResizeObserver,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };

    const origSetTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.requestIdleCallback = (cb) => origSetTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0);
    dom.window.cancelIdleCallback = (id) => dom.window.clearTimeout(id);
    dom.window.requestAnimationFrame = (cb) => origSetTimeout(() => cb(Date.now()), 0);
    dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id);

    const resizeObservers = [];
    class FakeResizeObserver {
        constructor(cb) {
            this.cb = cb;
            this.disconnected = false;
            resizeObservers.push(this);
        }
        observe() {}
        unobserve() {}
        disconnect() { this.disconnected = true; }
        trigger() { if (!this.disconnected) this.cb([], this); }
    }
    dom.window.ResizeObserver = FakeResizeObserver;

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.ResizeObserver = FakeResizeObserver;
    globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
    globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;

    const scrollContainer = dom.window.document.querySelector('.chat-messages-container');
    const root = dom.window.document.getElementById('chat');

    const getMessageHeight = (el) => {
        const id = el?.dataset?.messageId;
        if (id && heightById.has(id)) return heightById.get(id);
        return defaultHeight;
    };

    const getTotalContentHeight = () => {
        const items = root.querySelectorAll(':scope > .message-item');
        let total = 0;
        for (const item of items) total += getMessageHeight(item);
        return total;
    };

    let internalScrollTop = 0;
    Object.defineProperty(scrollContainer, 'clientHeight', { get: () => viewportHeight, configurable: true });
    Object.defineProperty(scrollContainer, 'clientWidth', { get: () => 900, configurable: true });
    Object.defineProperty(root, 'clientWidth', { get: () => 900, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollHeight', { get: () => getTotalContentHeight(), configurable: true });
    Object.defineProperty(scrollContainer, 'scrollTop', {
        get: () => internalScrollTop,
        set: (next) => {
            const max = Math.max(0, getTotalContentHeight() - viewportHeight);
            internalScrollTop = Math.max(0, Math.min(max, Number(next) || 0));
            scrollContainer.dispatchEvent(new dom.window.Event('scroll'));
        },
        configurable: true,
    });
    scrollContainer.getBoundingClientRect = () => ({
        top: 0,
        bottom: viewportHeight,
        left: 0,
        right: 900,
        width: 900,
        height: viewportHeight,
    });

    // Patch Element.prototype.getBoundingClientRect for .message-item dynamic vertical layout
    const origGetRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
        if (this.classList?.contains('message-item') && this.parentElement === root) {
            const items = root.querySelectorAll(':scope > .message-item');
            let y = 0;
            for (const item of items) {
                const h = getMessageHeight(item);
                if (item === this) {
                    const top = y - internalScrollTop;
                    return { top, bottom: top + h, left: 0, right: 900, width: 900, height: h };
                }
                y += h;
            }
        }
        return origGetRect.call(this);
    };

    // Load real ui-helpers.js inside jsdom
    const uiHelpersSource = fs.readFileSync(
        new URL('../modules/ui-helpers.js', import.meta.url),
        'utf8'
    );
    dom.window.eval(uiHelpersSource);
    const uiHelper = dom.window.uiHelperFunctions;

    return {
        dom,
        scrollContainer,
        root,
        uiHelper,
        resizeObservers,
        getScrollTop: () => internalScrollTop,
        restore: async (renderer) => {
            await renderer?.dispose?.();
            globalThis.window = savedGlobals.window;
            globalThis.document = savedGlobals.document;
            globalThis.Node = savedGlobals.Node;
            globalThis.NodeFilter = savedGlobals.NodeFilter;
            globalThis.HTMLElement = savedGlobals.HTMLElement;
            globalThis.MutationObserver = savedGlobals.MutationObserver;
            globalThis.ResizeObserver = savedGlobals.ResizeObserver;
            globalThis.requestAnimationFrame = savedGlobals.requestAnimationFrame;
            globalThis.cancelAnimationFrame = savedGlobals.cancelAnimationFrame;
            dom.window.close();
        },
    };
}

async function initRenderer(env) {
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
    });
    const markedInstance = new markedLib.Marked({ gfm: true, tables: true, breaks: true, pedantic: false });
    renderer.initializeMessageRenderer({
        chatMessagesDiv: env.root,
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
        uiHelper: env.uiHelper,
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
    return { renderer, historyRef };
}

function makeMessages(count, prefix = 'm') {
    return Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}_${idx}`,
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `Message #${idx}`,
        timestamp: 1700000000000 + idx,
    }));
}

test('bottom mode preserves existing bottom-follow path and scrolls to end', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 200 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(25);
        let settledCount = 0;
        env.root.addEventListener('vcp:history-render-settled', () => { settledCount += 1; });

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: null,
        });

        assert.equal(settledCount, 1);
        assert.equal(env.root.querySelectorAll(':scope > .message-item').length, 25);
        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, true);
        assert.equal(env.getScrollTop(), 25 * 200 - 800);
    } finally {
        await env.restore(renderer);
    }
});

test('focus mode renders middle window, disables followBottom, preserves exact offset across newerBelow append & olderAbove prepend', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 200 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(40);
        let revealSettledCalled = 0;
        let presentationAtRevealCallback = null;
        let settledEventCount = 0;
        env.root.addEventListener('vcp:history-render-settled', () => { settledEventCount += 1; });

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 6,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'm_15',
                messageIndex: 15,
                offset: -45,
                distanceFromBottom: 4000,
            },
            onFirstRevealSettled: () => {
                revealSettledCalled += 1;
                presentationAtRevealCallback = env.root.dataset.vcpHistoryPresentation;
            },
        });

        assert.equal(revealSettledCalled, 1);
        assert.equal(presentationAtRevealCallback, 'ready');
        assert.equal(settledEventCount, 1);
        assert.equal(env.root.querySelector('.vcp-subpixel-spacer'), null, 'focus mode must not mount bottom subpixel spacer');
        assert.equal(env.root.querySelectorAll(':scope > .message-item').length, 40);
        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, false);

        const targetEl = env.root.querySelector('.message-item[data-message-id="m_15"]');
        assert.ok(targetEl);
        const actualOffset = targetEl.getBoundingClientRect().top;
        assert.ok(Math.abs(actualOffset - (-45)) <= 1, `expected anchor offset -45, got ${actualOffset}`);
        assert.equal(env.getScrollTop(), 15 * 200 + 45);
    } finally {
        await env.restore(renderer);
    }
});

test('short topic (<= initialBatch) restores anchor via renderHistoryLegacy without snapping to bottom', async () => {
    const heightById = new Map([
        ['short_0', 1200],
        ['short_1', 1200],
        ['short_2', 1200],
        ['short_3', 1200],
    ]);
    const env = setupScrollTestEnv({ viewportHeight: 800, heightById });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(4, 'short');

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'short_1',
                messageIndex: 1,
                offset: -120,
                distanceFromBottom: 2680,
            },
        });

        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, false);
        const targetEl = env.root.querySelector('.message-item[data-message-id="short_1"]');
        assert.ok(Math.abs(targetEl.getBoundingClientRect().top - (-120)) <= 1);
    } finally {
        await env.restore(renderer);
    }
});

test('tiny messages on cold start top-up synchronously before reveal so viewport height supports exact alignment', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 45 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(35, 'tiny');

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'tiny_8',
                messageIndex: 8,
                offset: -15,
                distanceFromBottom: 1000,
            },
        });

        const targetEl = env.root.querySelector('.message-item[data-message-id="tiny_8"]');
        assert.ok(Math.abs(targetEl.getBoundingClientRect().top - (-15)) <= 1);
        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, false);
    } finally {
        await env.restore(renderer);
    }
});

test('searchFocus centers target message and missing messageId falls back safely to index', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 200 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(30, 'sf');

        // 1. Search focus centering
        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: { mode: 'searchFocus', messageId: 'sf_12' },
        });
        const sfEl = env.root.querySelector('.message-item[data-message-id="sf_12"]');
        assert.ok(Math.abs(sfEl.getBoundingClientRect().top - 300) <= 1, '200px tall message centered in 800px viewport should be at top=300');

        // 2. Deleted messageId falls back to messageIndex
        renderer.clearChat();
        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'deleted_id_999',
                messageIndex: 10,
                offset: -25,
                distanceFromBottom: 3000,
            },
        });
        const fallbackEl = env.root.querySelector('.message-item[data-message-id="sf_10"]');
        assert.ok(Math.abs(fallbackEl.getBoundingClientRect().top - (-25)) <= 1);
    } finally {
        await env.restore(renderer);
    }
});

test('focus mode triggers bidirectional preEvictMap cold shells beyond 2000px while keeping focus zone hot and aligned', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 250 });
    Object.defineProperty(env.scrollContainer, 'offsetWidth', { get: () => 900, configurable: true });
    Object.defineProperty(env.scrollContainer, 'clientWidth', { get: () => 900, configurable: true });
    const origGetRect = env.dom.window.HTMLElement.prototype.getBoundingClientRect;
    env.dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
        if (this.classList?.contains('md-content')) {
            return { top: 0, bottom: 200, left: 0, right: 880, width: 880, height: 200 };
        }
        return origGetRect.call(this);
    };

    let renderer;
    try {
        let historyRef;
        ({ renderer, historyRef } = await initRenderer(env));
        const history = makeMessages(50, 'cold').map((m, idx) => ({
            ...m,
            content: `Cold shell candidate #${idx} with **markdown** content.`,
        }));
        historyRef.set(history);

        // Pass 1: warm up knownMessageHeights & offscreen eviction for both ends
        await renderer.renderHistory(history, { initialBatch: 50, batchSize: 50, batchDelay: 0 });
        for (const item of env.root.querySelectorAll('.message-item')) {
            const c = item.querySelector('.md-content');
            if (c) c.dataset.vcpOffscreenReady = 'true';
        }
        for (let tick = 0; tick < 4; tick += 1) {
            await new Promise(r => setTimeout(r, 35));
            env.scrollContainer.dispatchEvent(new env.dom.window.Event('scroll'));
        }

        // Scroll to top so the bottom tail also gets evicted and cached as evictable=true
        env.uiHelper.setChatScrollTop(0, { container: env.scrollContainer });
        for (let tick = 0; tick < 4; tick += 1) {
            await new Promise(r => setTimeout(r, 35));
            env.scrollContainer.dispatchEvent(new env.dom.window.Event('scroll'));
        }
        await new Promise(r => setTimeout(r, 35));

        renderer.clearChat();

        // Pass 2: restore to middle (index 25, offset -20)
        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 1,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'cold_25',
                messageIndex: 25,
                offset: -20,
                distanceFromBottom: 5500,
            },
        });

        const mountedItems = env.root.querySelectorAll(':scope > .message-item');
        assert.equal(mountedItems.length, 50);

        const targetEl = env.root.querySelector('.message-item[data-message-id="cold_25"]');
        assert.ok(targetEl);
        assert.ok(Math.abs(targetEl.getBoundingClientRect().top - (-20)) <= 1);
        assert.equal(targetEl.dataset.vcpDomEvicted, undefined, 'focus anchor must stay hot (not evicted)');

        const farAboveEl = env.root.querySelector('.message-item[data-message-id="cold_0"]');
        const farBelowEl = env.root.querySelector('.message-item[data-message-id="cold_49"]');
        assert.ok(farAboveEl, 'far-above cold_0 must be mounted');
        assert.ok(farBelowEl, 'far-below cold_49 must be mounted');
        assert.equal(farAboveEl.dataset.vcpDomEvicted, 'true', 'far-above >2000px must mount as cold shell');
        assert.equal(farBelowEl.dataset.vcpDomEvicted, 'true', 'far-below >2000px must mount as cold shell');
    } finally {
        await env.restore(renderer);
    }
});

test('legacy short-count topic with tall messages (<= initialBatch) mounts exact count without duplicate top-up', async () => {
    const heightById = new Map([
        ['tall_0', 2000],
        ['tall_1', 2000],
        ['tall_2', 2000],
        ['tall_3', 2000],
        ['tall_4', 2000],
    ]);
    const env = setupScrollTestEnv({ viewportHeight: 800, heightById });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(5, 'tall');

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'tall_1',
                messageIndex: 1,
                offset: -300,
                distanceFromBottom: 6900,
            },
        });

        const mounted = env.root.querySelectorAll(':scope > .message-item');
        assert.equal(mounted.length, 5, 'must not top-up or duplicate tail messages in legacy path');
        const targetEl = env.root.querySelector('.message-item[data-message-id="tall_1"]');
        assert.ok(Math.abs(targetEl.getBoundingClientRect().top - (-300)) <= 1);
    } finally {
        await env.restore(renderer);
    }
});

test('back-to-bottom click immediately stops 2000ms anchor hold and sticks to bottom across resize', async () => {
    const heightById = new Map();
    const env = setupScrollTestEnv({ viewportHeight: 800, heightById, defaultHeight: 200 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(20, 'btn');

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 10,
            batchDelay: 0,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'btn_5',
                messageIndex: 5,
                offset: -10,
                distanceFromBottom: 2200,
            },
        });

        // Simulate back-to-bottom button click: force scrollToBottom
        env.uiHelper.scrollToBottom({ force: true, immediate: true });
        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, true);

        // Now an upstream image finishes decoding and grows btn_2; anchor hold must NOT yank viewport back to btn_5
        heightById.set('btn_2', 500);
        for (const obs of env.resizeObservers) {
            obs.trigger();
        }
        await new Promise(r => setTimeout(r, 20));
        assert.equal(env.uiHelper.getChatScrollSnapshotMeta(env.scrollContainer).followBottom, true);
        assert.equal(env.getScrollTop(), 19 * 200 + 500 - 800);
    } finally {
        await env.restore(renderer);
    }
});

test('concurrently appended new message stays at tail after focus-mode newerBelow batches finish', async () => {
    const env = setupScrollTestEnv({ viewportHeight: 800, defaultHeight: 200 });
    let renderer;
    try {
        ({ renderer } = await initRenderer(env));
        const history = makeMessages(30, 'ord');
        let injected = false;

        await renderer.renderHistory(history, {
            initialBatch: 5,
            batchSize: 5,
            batchDelay: 5,
            scrollTarget: {
                mode: 'anchor',
                messageId: 'ord_5',
                messageIndex: 5,
                offset: 0,
                distanceFromBottom: 4000,
            },
            onFirstRevealSettled: () => {
                if (injected) return;
                injected = true;
                // Simulate a user sending a brand-new message right after first reveal while newerBelow is pending
                void renderer.renderMessage({
                    id: 'ord_new_sent',
                    role: 'user',
                    content: 'Brand new outgoing message',
                    timestamp: 1800000000000,
                }, false, true);
            },
        });

        const ids = Array.from(env.root.querySelectorAll(':scope > .message-item')).map(el => el.dataset.messageId);
        assert.equal(ids.length, 31);
        assert.equal(ids[ids.length - 1], 'ord_new_sent');
        assert.equal(ids[ids.length - 2], 'ord_29');
    } finally {
        await env.restore(renderer);
    }
});
