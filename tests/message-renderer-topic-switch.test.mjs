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
    const { uiHelper: _uiHelper, ...factoryOptions } = rendererOptions;
    const renderer = createMessageRenderer({
        streamManager: streamProjection,
        visibilityOptimizer: createVisibilityStub(),
        enableContextMenu: false,
        enableMiddleClick: false,
        exposeGlobalCommands: false,
        enableRenderWorker: false,
        ...factoryOptions,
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
        uiHelper: rendererOptions.uiHelper || { scrollToBottom() {}, showToastNotification() {} },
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

const makeTopic = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    role: i % 2 ? 'assistant' : 'user',
    content: `${prefix} message ${i}`,
    timestamp: 1700000000000 + i,
}));
const mountedIds = root => [...root.querySelectorAll(':scope > .message-item')].map(el => el.dataset.messageId);

test('replaceExisting keeps the previous topic on screen until the first batch of the next one mounts', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let root;
        ({ renderer, root } = await initRenderer(env.dom));
        await renderer.renderHistory(makeTopic('a', 3), { initialBatch: 5, batchSize: 10, batchDelay: 0 });
        assert.deepEqual(mountedIds(root), ['a0', 'a1', 'a2']);

        assert.equal(renderer.markHistoryStale(), true);
        assert.equal(renderer.isHistoryStale(), true);
        assert.deepEqual(mountedIds(root), ['a0', 'a1', 'a2']);

        let atFirstMount = null;
        await renderer.renderHistory(makeTopic('b', 12), {
            initialBatch: 5, batchSize: 10, batchDelay: 0, replaceExisting: true,
            onFirstMount: () => { atFirstMount = mountedIds(root); },
        });
        assert.deepEqual(atFirstMount, ['b7', 'b8', 'b9', 'b10', 'b11']);
        assert.deepEqual(mountedIds(root), makeTopic('b', 12).map(m => m.id));
        assert.equal(renderer.isHistoryStale(), false);
    } finally {
        await env.restore(renderer);
    }
});

test('clearChat drops the stale marker so an empty topic is not dimmed', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let root;
        ({ renderer, root } = await initRenderer(env.dom));
        await renderer.renderHistory(makeTopic('a', 2), { initialBatch: 5, batchSize: 10, batchDelay: 0 });
        assert.equal(renderer.markHistoryStale(), true);
        renderer.clearChat();
        assert.equal(renderer.isHistoryStale(), false);
        assert.equal(root.querySelectorAll('.message-item').length, 0);
        assert.equal(renderer.markHistoryStale(), false, 'nothing to keep on an empty view');
    } finally {
        await env.restore(renderer);
    }
});

test('anchorRange mounts only the remembered screen first, then newer and older messages in order', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let root;
        const scrolls = [];
        const uiHelper = { scrollToBottom: options => { scrolls.push(options); }, showToastNotification() {} };
        ({ renderer, root } = await initRenderer(env.dom, { uiHelper }));
        const history = makeTopic('m', 40);
        let atResume = null;
        await renderer.renderHistory(history, {
            initialBatch: 5, batchSize: 10, batchDelay: 0,
            anchorRange: ['m20', 'm24'],
            resumeReading: () => { atResume = mountedIds(root); return true; },
        });
        assert.deepEqual(atResume, ['m19', 'm20', 'm21', 'm22', 'm23', 'm24']);
        assert.deepEqual(mountedIds(root), history.map(m => m.id));
        assert.equal(scrolls.some(options => options?.immediate === true), false, 'resumed load never jumps to the bottom');
    } finally {
        await env.restore(renderer);
    }
});

test('without the new options the first batch still scrolls to the bottom', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        let root;
        const scrolls = [];
        const uiHelper = { scrollToBottom: options => { scrolls.push(options); }, showToastNotification() {} };
        ({ renderer, root } = await initRenderer(env.dom, { uiHelper }));
        await renderer.renderHistory(makeTopic('m', 20), { initialBatch: 5, batchSize: 10, batchDelay: 0 });
        assert.equal(mountedIds(root).length, 20);
        assert.equal(scrolls.some(options => options?.immediate === true), true);
    } finally {
        await env.restore(renderer);
    }
});


test('replaceExisting replaces shared branch IDs without borrowing stale DOM or styles', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        const fixture = await initRenderer(env.dom);
        renderer = fixture.renderer;
        const { root, historyRef } = fixture;
        const first = makeTopic('shared', 2);
        first[1].content = '<style>.old-branch { color: red; }</style>\n\nold branch';
        historyRef.set(first);
        await renderer.renderHistory(first);
        const old = root.querySelector('[data-message-id="shared1"]');
        const oldScope = old.id;
        assert.ok(root.ownerDocument.querySelector(`style[data-vcp-scope-id="${oldScope}"]`));
        assert.equal(renderer.markHistoryStale(), true);

        const next = first.map(message => ({ ...message, content: `new branch ${message.id}` }));
        historyRef.set(next);
        await renderer.renderHistory(next, { replaceExisting: true });
        const current = root.querySelector('[data-message-id="shared1"]');
        assert.notEqual(current, old);
        assert.equal(old.isConnected, false);
        assert.match(current.querySelector('.md-content').textContent, /new branch shared1/);
        assert.equal(root.ownerDocument.querySelector(`style[data-vcp-scope-id="${oldScope}"]`), null);
        assert.deepEqual(mountedIds(root), ['shared0', 'shared1']);
    } finally {
        await env.restore(renderer);
    }
});

test('replaceExisting settles an empty history without keeping stale messages', async () => {
    const env = setupRenderer({ trackIdle: true });
    let renderer;
    try {
        const fixture = await initRenderer(env.dom);
        renderer = fixture.renderer;
        const { root, historyRef } = fixture;
        await renderer.renderHistory(makeTopic('old', 2));
        assert.equal(renderer.markHistoryStale(), true);
        historyRef.set([]);
        await renderer.renderHistory([], { replaceExisting: true });
        assert.deepEqual(mountedIds(root), []);
        assert.equal(renderer.isHistoryStale(), false);
        assert.notEqual(root.dataset.vcpHistoryPresentation, 'preparing');
    } finally {
        await env.restore(renderer);
    }
});
