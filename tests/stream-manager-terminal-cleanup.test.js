'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const originalWindow = global.window;
const bootstrapDom = new JSDOM('<!doctype html>');
global.window = bootstrapDom.window;
test.after(() => {
    global.window = originalWindow;
    bootstrapDom.window.close();
});

const loadFactory = async () => {
    const module = await import('../modules/renderer/streamManager.js');
    const historyModule = await import('../modules/chat/streamTransientHistory.js');
    createDependencies.historyFactory = historyModule.createStreamTransientHistory;
    return module.createStreamProjection;
};

function createDependencies(dom, overrides = {}) {
    const root = dom.window.document.getElementById('chat');
    const dependencies = {
        chatRepository: {
            getHistory: async () => [],
            saveHistory: async () => ({ success: true }),
            ...overrides.chatRepository,
        },
        currentSelectedItemRef: { get: () => ({ id: 'visible-agent', type: 'agent' }) },
        currentTopicIdRef: { get: () => 'visible-topic' },
        currentChatHistoryRef: { get: () => [], set() {} },
        viewAuthority: { isCurrent: context => context?.agentId === 'visible-agent' && context?.topicId === 'visible-topic' },
        globalSettingsRef: { get: () => ({ enableSmoothStreaming: false }) },
        chatMessagesDiv: root,
        renderMessage: () => null,
        uiHelper: { scrollToBottom() {} },
        electronAPI: { onDesktopStatus: () => () => {} },
        ...overrides,
    };
    dependencies.transientStreamHistory ||= createDependencies.historyFactory({
        repository: dependencies.chatRepository,
        currentHistory: {
            get: () => dependencies.currentChatHistoryRef.get(),
            replace: history => dependencies.currentChatHistoryRef.set(history),
        },
    });
    return dependencies;
}

function normalizeDiagnostics(projection) {
    const diagnostics = { ...projection.getDiagnostics() };
    diagnostics.activeMessageIds = Array.from(diagnostics.activeMessageIds);
    return diagnostics;
}

const emptyDiagnostics = {
    activeMessageId: null,
    activeMessageIds: [],
    initialization: 0,
    activeInitializations: 0,
    contexts: 0,
    pendingHistory: 0,
    prebuffered: 0,
    pendingFinalizations: 0,
    chunkQueues: 0,
    renderTimers: 0,
    delayedCleanupTimers: 0,
    desktopPushStates: 0,
};

test('two StreamProjection owners isolate identical message identities and teardown listeners', async () => {
    const createStreamProjection = await loadFactory();
    const domA = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://a.vcpchat.local/' });
    const domB = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://b.vcpchat.local/' });
    const listenerCounts = new Map([[domA.window, { add: 0, remove: 0 }], [domB.window, { add: 0, remove: 0 }]]);
    for (const target of [domA.window, domB.window]) {
        const originalAdd = target.addEventListener.bind(target);
        const originalRemove = target.removeEventListener.bind(target);
        target.addEventListener = (type, listener, options) => {
            if (type === 'beforeunload') listenerCounts.get(target).add += 1;
            return originalAdd(type, listener, options);
        };
        target.removeEventListener = (type, listener, options) => {
            if (type === 'beforeunload') listenerCounts.get(target).remove += 1;
            return originalRemove(type, listener, options);
        };
    }

    const projectionA = createStreamProjection();
    const projectionB = createStreamProjection();
    projectionA.attachStreamProjection(createDependencies(domA));
    projectionB.attachStreamProjection(createDependencies(domB));
    projectionA.appendStreamChunk('same-message', { content: 'A' }, { agentId: 'a', topicId: 'topic-a' });
    projectionB.appendStreamChunk('same-message', { content: 'B' }, { agentId: 'b', topicId: 'topic-b' });

    assert.equal(projectionA.getDiagnostics().prebuffered, 1);
    assert.equal(projectionB.getDiagnostics().prebuffered, 1);
    await projectionA.dispose();
    assert.deepEqual(normalizeDiagnostics(projectionA), emptyDiagnostics);
    assert.equal(projectionB.getDiagnostics().prebuffered, 1, 'disposing A must not clear B runtime');
    await projectionB.dispose();
    assert.deepEqual(listenerCounts.get(domA.window), { add: 1, remove: 1 });
    assert.deepEqual(listenerCounts.get(domB.window), { add: 1, remove: 1 });
    domA.window.close();
    domB.window.close();
});

test('disposed StreamProjection rejects initialization and ignores every late stream event', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    const projection = createStreamProjection();
    const dependencies = createDependencies(dom);
    projection.attachStreamProjection(dependencies);
    await projection.dispose();

    assert.equal(projection.appendStreamChunk('late', { content: 'late' }, { agentId: 'a', topicId: 't' }), false);
    assert.equal(await projection.startStreamingMessage({ id: 'late', agentId: 'a', topicId: 't' }), null);
    assert.equal(await projection.projectStreamTerminal('late', 'stop', { agentId: 'a', topicId: 't' }), null);
    assert.equal(projection.discardStreamingMessage('late'), false);
    assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    assert.throws(() => projection.attachStreamProjection(dependencies), /disposed/);
    await projection.dispose();
    dom.window.close();
});

test('StreamProjection fails fast when transient history or view authority is missing', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>');
    const dependencies = createDependencies(dom);
    delete dependencies.transientStreamHistory;
    assert.throws(() => createStreamProjection().attachStreamProjection(dependencies), /explicit transient history capability/);

    const withHistory = createDependencies(dom);
    delete withHistory.viewAuthority;
    assert.throws(() => createStreamProjection().attachStreamProjection(withHistory), /explicit view authority/);
    dom.window.close();
});

test('owned StreamProjection completes terminal DOM projection without a cross-root side channel', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"><article class="message-item" data-message-id="owned"><div class="md-content"></div></article></div>', { url: 'https://vcpchat.local/' });
    const history = [];
    let scrollCount = 0;
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        currentChatHistoryRef: { get: () => history, set: value => { history.splice(0, history.length, ...value); } },
        uiHelper: { scrollToBottom() { scrollCount += 1; } },
        prepareFinalTextForRender: (_messageId, text, role) => ({ text, role, depth: 0 }),
        renderPostProcessedHtml: async (content, html) => { content.textContent = html; },
    }));

    const messageItem = dom.window.document.querySelector('.message-item');
    await projection.startStreamingMessage({ id: 'owned', agentId: 'visible-agent', topicId: 'visible-topic', content: '' }, messageItem);
    const projected = await projection.projectStreamTerminal(
        'owned',
        'completed',
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        { fullResponse: 'fixture terminal' },
    );

    assert.equal(projected?.content, 'fixture terminal');
    assert.equal(messageItem.classList.contains('streaming'), false);
    assert.match(messageItem.querySelector('.md-content').textContent, /fixture terminal/);
    assert.ok(scrollCount >= 2, 'start and terminal projection should scroll only their owned root capability');
    assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    await projection.dispose();
    dom.window.close();
});

test('background initialization failure releases every runtime owner', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    const previousWindow = global.window;
    global.window = dom.window;
    dom.window.updateSendButtonState = () => {};
    try {
        const projection = createStreamProjection();
        projection.attachStreamProjection(createDependencies(dom, {
            chatRepository: { getHistory: async () => { throw new Error('controlled history failure'); } },
        }));
        projection.appendStreamChunk('background-message', { content: 'buffered-before-init' }, {
            agentId: 'background-agent',
            topicId: 'background-topic',
        });
        await projection.startStreamingMessage({
            id: 'background-message',
            agentId: 'background-agent',
            topicId: 'background-topic',
            content: '',
        });

        assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
        await projection.dispose();
    } finally {
        global.window = previousWindow;
        dom.window.close();
    }
});

test('StreamProjection honors an owned view authority and history capability after navigation', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    let currentView = 'visible-topic';
    let history = [];
    let writes = 0;
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        currentChatHistoryRef: { get: () => history, set: value => { writes += 1; history = [...value]; } },
        viewAuthority: { isCurrent: context => context?.topicId === currentView },
        renderMessage: async message => {
            const node = dom.window.document.createElement('article');
            node.className = 'message-item';
            node.dataset.messageId = message.id;
            node.innerHTML = '<div class="md-content"></div>';
            dom.window.document.getElementById('chat').appendChild(node);
            return node;
        },
    }));

    const item = { id: 'background', agentId: 'visible-agent', topicId: 'visible-topic', content: '' };
    await projection.startStreamingMessage(item);
    currentView = 'other-topic';
    await projection.projectStreamTerminal('background', 'completed', { agentId: 'visible-agent', topicId: 'visible-topic' }, { fullResponse: 'late terminal' });

    assert.equal(writes, 1, 'history authority should receive the initialization snapshot once');
    assert.deepEqual(history.find(message => message.id === 'background')?.content, '');
    await projection.dispose();
    dom.window.close();
});

test('active stream waiting for tool result can reconcile after switching away and back', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    let currentTopic = 'topic-a';
    let history = [];
    const projection = createStreamProjection();
    const dependencies = createDependencies(dom, {
        currentChatHistoryRef: { get: () => history, set: value => { history = [...value]; } },
        currentTopicIdRef: { get: () => currentTopic },
        viewAuthority: { isCurrent: context => context?.topicId === currentTopic },
        renderMessage: async message => {
            const node = dom.window.document.createElement('article');
            node.className = 'message-item';
            node.dataset.messageId = message.id;
            node.innerHTML = '<div class="md-content"></div>';
            dom.window.document.getElementById('chat').append(node);
            return node;
        },
        renderPostProcessedHtml: async (content, html) => { content.innerHTML = html; },
    });
    projection.attachStreamProjection(dependencies);
    await projection.startStreamingMessage({ id: 'tool-wait', agentId: 'visible-agent', topicId: 'topic-a', content: '' });
    projection.appendStreamChunk('tool-wait', { content: 'before tool ' }, { agentId: 'visible-agent', topicId: 'topic-a' });
    currentTopic = 'topic-b';
    dom.window.document.getElementById('chat').replaceChildren();
    history = [];
    currentTopic = 'topic-a';

    const snapshot = projection.snapshotConversation({ itemType: 'agent', itemId: 'visible-agent', topicId: 'topic-a' });
    assert.equal(snapshot.length, 1);
    await projection.reconcileConversation({ itemType: 'agent', itemId: 'visible-agent', topicId: 'topic-a' });
    projection.appendStreamChunk('tool-wait', { content: 'after tool' }, { agentId: 'visible-agent', topicId: 'topic-a' });
    await new Promise(resolve => setTimeout(resolve, 80));

    assert.ok(history.some(message => message.id === 'tool-wait'), 'pending assistant must be restored to current history');
    assert.match(dom.window.document.querySelector('[data-message-id="tool-wait"] .md-content')?.textContent || '', /before tool/);
    assert.match(dom.window.document.querySelector('[data-message-id="tool-wait"] .md-content')?.textContent || '', /after tool/);
    await projection.dispose();
    dom.window.close();
});

test('StreamProjection rejects chunks and terminals from a different producer operation', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"><article class="message-item" data-message-id="operation"><div class="md-content"></div></article></div>', { url: 'https://vcpchat.local/' });
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        renderPostProcessedHtml: async (content, html) => { content.textContent = html; },
    }));
    const item = dom.window.document.querySelector('.message-item');
    await projection.startStreamingMessage({ id: 'operation', agentId: 'visible-agent', topicId: 'visible-topic', content: '', streamOperationId: 'op-a' }, item);
    assert.equal(projection.appendStreamChunk('operation', { content: 'late' }, { agentId: 'visible-agent', topicId: 'visible-topic' }, 'op-b'), false);
    assert.equal(await projection.projectStreamTerminal('operation', 'completed', { agentId: 'visible-agent', topicId: 'visible-topic' }, { fullResponse: 'late', streamOperationId: 'op-b' }), null);
    await projection.dispose();
    dom.window.close();
});

test('StreamProjection retires prior runtime state before same-message retry', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        renderMessage: async message => {
            const node = dom.window.document.createElement('article');
            node.className = 'message-item';
            node.dataset.messageId = message.id;
            node.innerHTML = '<div class="md-content"></div>';
            dom.window.document.getElementById('chat').append(node);
            return node;
        },
    }));
    const first = { id: 'retry-message', agentId: 'visible-agent', topicId: 'visible-topic', content: '', streamOperationId: 'op-a' };
    const second = { ...first, streamOperationId: 'op-b' };
    await projection.startStreamingMessage(first);
    projection.appendStreamChunk(first.id, { content: 'old' }, first, 'op-a');
    await projection.startStreamingMessage(second);
    assert.equal(projection.getDiagnostics().activeMessageIds.length, 1);
    assert.equal(projection.getDiagnostics().prebuffered, 0);
    await projection.dispose();
    dom.window.close();
});


test('stale async initialization cannot revive state after same-message operation replacement', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { url: 'https://vcpchat.local/' });
    let releaseFirstPrepare;
    let prepareCallCount = 0;
    const transientStreamHistory = {
        async prepare() {
            prepareCallCount += 1;
            if (prepareCallCount === 1) {
                await new Promise(resolve => { releaseFirstPrepare = resolve; });
            }
            return [];
        },
        async finalize() { return null; },
        discard() {},
        dispose() {},
        get pendingCount() { return 0; },
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        transientStreamHistory,
        viewAuthority: { isCurrent: () => false },
    }));

    const base = {
        id: 'async-retry',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
    };
    const firstStart = projection.startStreamingMessage({ ...base, streamOperationId: 'op-a' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await projection.startStreamingMessage({ ...base, streamOperationId: 'op-b' });
    releaseFirstPrepare();
    await firstStart;

    assert.equal(
        projection.appendStreamChunk(base.id, { content: 'old' }, base, 'op-a'),
        false,
        'replaced producer must not append after its delayed initialization resumes'
    );
    projection.appendStreamChunk(base.id, { content: 'new' }, base, 'op-b');
    const snapshots = projection.snapshotConversation({
        itemType: 'agent',
        itemId: 'visible-agent',
        topicId: 'visible-topic',
    });
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].streamOperationId, 'op-b');
    assert.equal(snapshots[0].accumulatedText, 'new');

    await projection.dispose();
    dom.window.close();
});

test('smooth stream terminal stops queued rendering and releases every runtime owner', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM(
        '<!doctype html><div id="chat"><article class="message-item" data-message-id="smooth-terminal"><div class="md-content"></div></article></div>',
        { url: 'https://vcpchat.local/' }
    );
    const history = [];
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        globalSettingsRef: { get: () => ({ enableSmoothStreaming: true, minChunkBufferSize: 1 }) },
        currentChatHistoryRef: {
            get: () => history,
            set: value => { history.splice(0, history.length, ...value); },
        },
        prepareFinalTextForRender: (_messageId, text, role) => ({ text, role, depth: 0 }),
        renderPostProcessedHtml: async (content, html) => { content.textContent = html; },
    }));

    const item = dom.window.document.querySelector('.message-item');
    await projection.startStreamingMessage({
        id: 'smooth-terminal',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
        streamOperationId: 'smooth-op',
    }, item);
    projection.appendStreamChunk(
        'smooth-terminal',
        { content: 'a long queued response that should still be pending visually' },
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        'smooth-op'
    );

    const projected = await projection.projectStreamTerminal(
        'smooth-terminal',
        'completed',
        { agentId: 'visible-agent', topicId: 'visible-topic', streamOperationId: 'smooth-op' },
        { fullResponse: 'canonical terminal response', streamOperationId: 'smooth-op' }
    );

    assert.equal(projected?.content, 'canonical terminal response');
    assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    assert.match(item.querySelector('.md-content').textContent, /canonical terminal response/);

    await projection.dispose();
    dom.window.close();
});


test('tool-request-first stream falls back to direct DOM projection when morphdom rejects a frame', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM(
        '<!doctype html><div id="chat"><article class="message-item" data-message-id="tool-first"><div class="md-content"><span class="thinking-indicator">思考中</span></div></article></div>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true }
    );
    const projection = createStreamProjection();
    let morphAttempts = 0;
    projection.attachStreamProjection(createDependencies(dom, {
        morphdom() {
            morphAttempts += 1;
            throw new Error('controlled first-frame morph failure');
        },
        parseTail(text) {
            const escaped = String(text)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
            return `<pre class="vcp-stream-tool-request-sealed"><code>${escaped}</code></pre>`;
        },
    }));

    const item = dom.window.document.querySelector('.message-item');
    await projection.startStreamingMessage({
        id: 'tool-first',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
    }, item);

    projection.appendStreamChunk(
        'tool-first',
        { content: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」' },
        { agentId: 'visible-agent', topicId: 'visible-topic' }
    );
    await new Promise(resolve => setTimeout(resolve, 100));

    const content = item.querySelector('.md-content');
    assert.ok(morphAttempts >= 1, 'the regression must exercise the morphdom failure path');
    assert.match(
        content.textContent,
        /TOOL_REQUEST[\s\S]*Demo/,
        'a failed incremental diff must immediately fall back instead of staying blank until navigation or terminal'
    );
    assert.ok(
        content.querySelector('.vcp-stream-tool-request-sealed'),
        'the sealed tool-request preview must remain visible after fallback'
    );

    await projection.dispose();
    dom.window.close();
});

test('active stream recreates a missing message DOM on the next render frame', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', {
        url: 'https://vcpchat.local/',
        pretendToBeVisual: true,
    });
    const root = dom.window.document.getElementById('chat');
    let renderCount = 0;
    const renderMessage = async message => {
        renderCount += 1;
        const node = dom.window.document.createElement('article');
        node.className = `message-item${message.isThinking ? ' thinking' : ''}`;
        node.dataset.messageId = message.id;
        node.innerHTML = '<div class="md-content"></div>';
        root.appendChild(node);
        return node;
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        renderMessage,
        parseTail: text => `<p>${text}</p>`,
    }));

    const initialItem = await renderMessage({
        id: 'recover-active',
        isThinking: true,
    });
    await projection.startStreamingMessage({
        id: 'recover-active',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
        streamOperationId: 'recover-op',
    }, initialItem);

    initialItem.remove();
    projection.appendStreamChunk(
        'recover-active',
        { content: 'recovered live text' },
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        'recover-op'
    );
    await new Promise(resolve => setTimeout(resolve, 140));

    const recoveredItems = root.querySelectorAll('[data-message-id="recover-active"]');
    assert.equal(recoveredItems.length, 1, 'recovery must create exactly one message projection');
    assert.equal(renderCount, 2, 'concurrent frames must share one recovery operation');
    assert.ok(recoveredItems[0].classList.contains('streaming'));
    assert.match(recoveredItems[0].querySelector('.md-content')?.textContent || '', /recovered live text/);

    await projection.dispose();
    dom.window.close();
});

test('terminal projection recreates a missing message DOM from canonical final content', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', {
        url: 'https://vcpchat.local/',
        pretendToBeVisual: true,
    });
    const root = dom.window.document.getElementById('chat');
    const history = [];
    const renderMessage = async message => {
        const node = dom.window.document.createElement('article');
        node.className = `message-item${message.isThinking ? ' thinking' : ''}`;
        node.dataset.messageId = message.id;
        node.innerHTML = '<div class="md-content"></div>';
        root.appendChild(node);
        return node;
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        currentChatHistoryRef: {
            get: () => history,
            set: value => { history.splice(0, history.length, ...value); },
        },
        renderMessage,
        prepareFinalTextForRender: (_messageId, text, role) => ({ text, role, depth: 0 }),
        parseFull: text => `<p>${text}</p>`,
        renderPostProcessedHtml: async (content, html) => { content.innerHTML = html; },
    }));

    const initialItem = await renderMessage({
        id: 'recover-terminal',
        isThinking: true,
    });
    await projection.startStreamingMessage({
        id: 'recover-terminal',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
        streamOperationId: 'terminal-recover-op',
    }, initialItem);
    initialItem.remove();

    const projected = await projection.projectStreamTerminal(
        'recover-terminal',
        'completed',
        {
            agentId: 'visible-agent',
            topicId: 'visible-topic',
            streamOperationId: 'terminal-recover-op',
        },
        {
            fullResponse: 'canonical recovered terminal',
            streamOperationId: 'terminal-recover-op',
        }
    );

    const recoveredItems = root.querySelectorAll('[data-message-id="recover-terminal"]');
    assert.equal(projected?.content, 'canonical recovered terminal');
    assert.equal(recoveredItems.length, 1);
    assert.equal(recoveredItems[0].classList.contains('streaming'), false);
    assert.equal(recoveredItems[0].classList.contains('thinking'), false);
    assert.match(recoveredItems[0].querySelector('.md-content')?.textContent || '', /canonical recovered terminal/);

    await projection.dispose();
    dom.window.close();
});

test('reconcile preserves the thinking placeholder until the first visible token arrives', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM(
        '<!doctype html><div id="chat"><article class="message-item thinking" data-message-id="waiting-switch"><div class="md-content"><span class="thinking-indicator">思考中<span class="thinking-indicator-dots">...</span></span></div></article></div>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true }
    );
    const root = dom.window.document.getElementById('chat');
    let currentTopic = 'topic-a';
    let history = [];
    const renderMessage = async message => {
        const existing = root.querySelector(`[data-message-id="${message.id}"]`);
        if (existing) return existing;
        const node = dom.window.document.createElement('article');
        node.className = `message-item${message.isThinking ? ' thinking' : ''}`;
        node.dataset.messageId = message.id;
        node.innerHTML = message.isThinking
            ? '<div class="md-content"><span class="thinking-indicator">思考中<span class="thinking-indicator-dots">...</span></span></div>'
            : '<div class="md-content"></div>';
        root.appendChild(node);
        return node;
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        currentChatHistoryRef: {
            get: () => history,
            set: value => { history = [...value]; },
        },
        currentTopicIdRef: { get: () => currentTopic },
        viewAuthority: { isCurrent: context => context?.topicId === currentTopic },
        renderMessage,
        parseTail: text => `<p>${text}</p>`,
    }));

    const initialItem = root.querySelector('[data-message-id="waiting-switch"]');
    await projection.startStreamingMessage({
        id: 'waiting-switch',
        role: 'assistant',
        agentId: 'visible-agent',
        topicId: 'topic-a',
        content: '',
        isThinking: true,
        streamOperationId: 'waiting-operation',
    }, initialItem);

    currentTopic = 'topic-b';
    root.replaceChildren();
    currentTopic = 'topic-a';
    const rebuilt = await renderMessage({
        id: 'waiting-switch',
        isThinking: true,
    });
    await projection.reconcileConversation({
        itemType: 'agent',
        itemId: 'visible-agent',
        topicId: 'topic-a',
    });

    assert.equal(root.querySelectorAll('[data-message-id="waiting-switch"]').length, 1);
    assert.ok(rebuilt.classList.contains('streaming'));
    assert.ok(rebuilt.classList.contains('thinking'));
    assert.equal(rebuilt.querySelectorAll('.thinking-indicator').length, 1);
    assert.match(rebuilt.querySelector('.md-content')?.textContent || '', /思考中/);
    assert.equal(rebuilt.querySelector('.vcp-stream-tail-root'), null);

    projection.appendStreamChunk(
        'waiting-switch',
        { content: 'first visible token' },
        { agentId: 'visible-agent', topicId: 'topic-a' },
        'waiting-operation'
    );
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.equal(rebuilt.classList.contains('thinking'), false);
    assert.equal(rebuilt.querySelector('.thinking-indicator'), null);
    assert.match(rebuilt.querySelector('.md-content')?.textContent || '', /first visible token/);

    await projection.dispose();
    dom.window.close();
});

test('stream DOM recovery atomically removes a concurrent history duplicate', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', {
        url: 'https://vcpchat.local/',
        pretendToBeVisual: true,
    });
    const root = dom.window.document.getElementById('chat');
    let releaseRecovery;
    let renderCount = 0;
    const renderMessage = async message => {
        renderCount += 1;
        if (renderCount > 1) {
            await new Promise(resolve => { releaseRecovery = resolve; });
        }
        const node = dom.window.document.createElement('article');
        node.className = `message-item${message.isThinking ? ' thinking' : ''}`;
        node.dataset.messageId = message.id;
        node.dataset.projectionOwner = 'stream-recovery';
        node.innerHTML = '<div class="md-content"></div>';
        root.appendChild(node);
        return node;
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        renderMessage,
        parseTail: text => `<p>${text}</p>`,
    }));

    const initialItem = await renderMessage({
        id: 'recovery-race',
        isThinking: true,
    });
    await projection.startStreamingMessage({
        id: 'recovery-race',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
        isThinking: true,
        streamOperationId: 'recovery-race-operation',
    }, initialItem);

    initialItem.remove();
    projection.appendStreamChunk(
        'recovery-race',
        { content: 'single live bubble' },
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        'recovery-race-operation'
    );

    while (!releaseRecovery) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    const historyDuplicate = dom.window.document.createElement('article');
    historyDuplicate.className = 'message-item';
    historyDuplicate.dataset.messageId = 'recovery-race';
    historyDuplicate.dataset.projectionOwner = 'history-batch';
    historyDuplicate.innerHTML = '<div class="md-content">stale history copy</div>';
    root.prepend(historyDuplicate);
    releaseRecovery();
    await new Promise(resolve => setTimeout(resolve, 120));

    const projectedItems = root.querySelectorAll('[data-message-id="recovery-race"]');
    assert.equal(projectedItems.length, 1, 'one message id must own exactly one outer bubble');
    assert.equal(projectedItems[0].dataset.projectionOwner, 'stream-recovery');
    assert.ok(projectedItems[0].classList.contains('streaming'));
    assert.match(projectedItems[0].querySelector('.md-content')?.textContent || '', /single live bubble/);
    assert.doesNotMatch(root.textContent, /stale history copy/);

    await projection.dispose();
    dom.window.close();
});

test('thinking and streaming messages opt out of content-visibility clipping', () => {
    const chatCss = fs.readFileSync('styles/chat.css', 'utf8');
    assert.match(
        chatCss,
        /\.message-item\.streaming,\s*\.message-item\.thinking\s*\{[\s\S]*?content-visibility:\s*visible;[\s\S]*?contain-intrinsic-size:\s*auto;[\s\S]*?\}/
    );
});

test('chat presentation surfaces retain frosted backdrops without nested card captures', () => {
    const chatCss = fs.readFileSync('styles/chat.css', 'utf8');
    const messageRendererCss = fs.readFileSync('styles/messageRenderer.css', 'utf8');

    assert.match(
        chatCss,
        /\.message-item \.md-content\s*\{[^}]*backdrop-filter:\s*blur\(12px\);[^}]*-webkit-backdrop-filter:\s*blur\(12px\);[^}]*\}/,
        'ordinary bubbles must retain their frosted backdrop'
    );
    assert.match(
        chatCss,
        /body\.chat-presentation-panel \.chat-messages-container,\s*body\.chat-presentation-immersive \.chat-messages-container\s*\{[^}]*background:\s*var\(--chat-presentation-surface\);[^}]*backdrop-filter:\s*var\(--chat-presentation-surface-filter\);[^}]*-webkit-backdrop-filter:\s*var\(--chat-presentation-surface-filter\);[^}]*\}/,
        'panel and immersive modes must retain a shared frosted message surface'
    );

    for (const mode of ['panel', 'immersive']) {
        assert.match(
            chatCss,
            new RegExp(`body\\.chat-presentation-${mode} \\.message-item \\.md-content,[^{}]*\\{[^}]*background:\\s*transparent !important;[^}]*backdrop-filter:\\s*none;[^}]*-webkit-backdrop-filter:\\s*none;[^}]*\\}`),
            `${mode} message bodies must not stack blur over the shared surface`
        );
    }

    for (const selector of [
        '\\.vcp-tool-call-summary-bubble',
        '\\.vcp-desktop-push-placeholder',
        '\\.vcp-flowlock-bubble',
    ]) {
        assert.match(
            messageRendererCss,
            new RegExp(`${selector}\\s*\\{[\\s\\S]*?backdrop-filter:\\s*none;[\\s\\S]*?-webkit-backdrop-filter:\\s*none;[\\s\\S]*?\\}`),
            `${selector} must remain a paint-only translucent card`
        );
    }
});


test('a live stream frame reclaims the final message floor after a late history batch mounts', async () => {
    const createStreamProjection = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', {
        url: 'https://vcpchat.local/',
        pretendToBeVisual: true,
    });
    const root = dom.window.document.getElementById('chat');
    const renderMessage = async message => {
        const node = dom.window.document.createElement('article');
        node.className = `message-item${message.isThinking ? ' thinking' : ''}`;
        node.dataset.messageId = message.id;
        node.innerHTML = message.isThinking
            ? '<div class="md-content"><span class="thinking-indicator">思考中</span></div>'
            : '<div class="md-content"></div>';
        root.appendChild(node);
        return node;
    };
    const projection = createStreamProjection();
    projection.attachStreamProjection(createDependencies(dom, {
        renderMessage,
        parseTail: text => `<p>${text}</p>`,
    }));

    const liveItem = await renderMessage({
        id: 'final-floor-stream',
        isThinking: true,
    });
    await projection.startStreamingMessage({
        id: 'final-floor-stream',
        agentId: 'visible-agent',
        topicId: 'visible-topic',
        content: '',
        isThinking: true,
        streamOperationId: 'final-floor-operation',
    }, liveItem);

    projection.appendStreamChunk(
        'final-floor-stream',
        { content: 'first' },
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        'final-floor-operation'
    );
    await new Promise(resolve => setTimeout(resolve, 80));

    for (const id of ['late-history-1', 'late-history-2']) {
        const historyItem = dom.window.document.createElement('article');
        historyItem.className = 'message-item';
        historyItem.dataset.messageId = id;
        historyItem.innerHTML = `<div class="md-content">${id}</div>`;
        root.appendChild(historyItem);
    }
    assert.equal(root.lastElementChild?.dataset.messageId, 'late-history-2');

    projection.appendStreamChunk(
        'final-floor-stream',
        { content: ' second' },
        { agentId: 'visible-agent', topicId: 'visible-topic' },
        'final-floor-operation'
    );
    await new Promise(resolve => setTimeout(resolve, 100));

    const messageOrder = Array.from(root.querySelectorAll('.message-item'))
        .map(element => element.dataset.messageId);
    assert.equal(messageOrder.at(-1), 'final-floor-stream');
    assert.equal(
        messageOrder.filter(messageId => messageId === 'final-floor-stream').length,
        1,
        'floor correction must move the live node instead of cloning it'
    );
    assert.match(liveItem.querySelector('.md-content')?.textContent || '', /first second/);

    await projection.dispose();
    dom.window.close();
});


function terminalGate() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

test('concurrent terminal callers share initialization replay and the same final result', async () => {
    const factory = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>');
    const prepared = terminalGate();
    let finalizations = 0;
    const projection = factory();
    projection.attachStreamProjection(createDependencies(dom, {
        viewAuthority: { isCurrent: () => false },
        transientStreamHistory: {
            prepare: () => prepared.promise,
            async finalize({ messageId, content }) {
                finalizations++;
                assert.equal(content, 'buffered');
                return { message: { id: messageId }, history: [] };
            },
            discard() {}, dispose() {},
        },
    }));
    try {
        const message = { id: 'pending-terminal', agentId: 'a', topicId: 't', streamOperationId: 'op', content: '' };
        const starting = projection.startStreamingMessage(message);
        projection.appendStreamChunk(message.id, { content: 'buffered' }, message, 'op');
        const first = projection.projectStreamTerminal(message.id, 'completed', message);
        const second = projection.projectStreamTerminal(message.id, 'completed', message);
        await Promise.resolve();
        prepared.resolve();
        await starting;
        const results = await Promise.all([first, second]);
        assert.equal(results[0], results[1]);
        assert.equal(finalizations, 1);
        assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    } finally {
        await projection.dispose();
        dom.window.close();
    }
});

test('a rejected old terminal cannot discard the retry operation', async () => {
    const factory = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>');
    const gate = terminalGate();
    const entered = terminalGate();
    const projection = factory();
    projection.attachStreamProjection(createDependencies(dom, {
        viewAuthority: { isCurrent: () => false },
        transientStreamHistory: {
            async prepare() {},
            finalize() { entered.resolve(); return gate.promise; },
            discard() {}, dispose() {},
        },
    }));
    try {
        const message = { id: 'terminal-retry', agentId: 'a', topicId: 't', content: '' };
        await projection.startStreamingMessage({ ...message, streamOperationId: 'old' });
        const terminal = projection.projectStreamTerminal(message.id, 'completed', { ...message, streamOperationId: 'old' });
        await entered.promise;
        await projection.startStreamingMessage({ ...message, streamOperationId: 'new' });
        gate.reject(new Error('controlled old finalize rejection'));
        await terminal;
        projection.appendStreamChunk(message.id, { content: 'new text' }, message, 'new');
        const snapshots = projection.snapshotConversation({ itemType: 'agent', itemId: 'a', topicId: 't' });
        assert.equal(snapshots.length, 1);
        assert.equal(snapshots[0].streamOperationId, 'new');
        assert.equal(snapshots[0].accumulatedText, 'new text');
    } finally {
        await projection.dispose();
        dom.window.close();
    }
});

test('navigation during terminal history await releases runtime without writing the new view', async () => {
    const factory = await loadFactory();
    const dom = new JSDOM('<!doctype html><div id="chat"></div>');
    const gate = terminalGate();
    const entered = terminalGate();
    let visible = true;
    let renders = 0;
    const projection = factory();
    projection.attachStreamProjection(createDependencies(dom, {
        viewAuthority: { isCurrent: () => visible },
        renderMessage: () => { renders++; return null; },
        transientStreamHistory: {
            async prepare() {},
            async finalize() {
                entered.resolve();
                await gate.promise;
                return { message: { id: 'navigate-terminal' }, history: [] };
            },
            discard() {}, dispose() {},
        },
    }));
    try {
        // Start offscreen to avoid requiring an initial DOM projection.
        visible = false;
        const message = { id: 'navigate-terminal', agentId: 'a', topicId: 't', content: '', streamOperationId: 'op' };
        await projection.startStreamingMessage(message);
        visible = true;
        const terminal = projection.projectStreamTerminal(message.id, 'completed', message, { fullResponse: 'done' });
        await entered.promise;
        visible = false;
        gate.resolve();
        const model = await terminal;
        assert.equal(model?.content, 'done', 'navigation must not veto the history commit');
        assert.equal(renders, 0);
        assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    } finally {
        await projection.dispose();
        dom.window.close();
    }
});

for (const smooth of [true, false]) {
    test(`frame parking stays immediate while the split light ignores short gaps (smooth=${smooth})`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const factory = await loadFactory();
        const { createMainChatSendOwner } = await import('../modules/renderer/mainChatSendOwner.js');
        const dom = new JSDOM('<div id="chat"><article class="message-item" data-message-id="wait"><div class="md-content"></div></article></div><div class="chat-input-card"><button></button></div>', { pretendToBeVisual: true });
        const frames = new Map();
        let sequence = 0;
        dom.window.requestAnimationFrame = fn => { frames.set(++sequence, fn); return sequence; };
        dom.window.cancelAnimationFrame = id => frames.delete(id);
        const drain = () => {
            for (let i = 1; i <= 20 && frames.size; i++) {
                const [[id, fn]] = frames;
                frames.delete(id);
                fn(i * 40);
            }
            assert.equal(frames.size, 0, 'no idle animation frame is retained');
        };
        const projection = factory({ onFrameActivityChanged: () => owner.updateFrameActivity() });
        const dependencies = createDependencies(dom, {
            globalSettingsRef: { get: () => ({ enableSmoothStreaming: smooth }) },
            parseTail: text => text,
        });
        projection.attachStreamProjection(dependencies);
        const button = dom.window.document.querySelector('.chat-input-card > button');
        const owner = createMainChatSendOwner({
            button, streamProjection: projection,
            historyRef: dependencies.currentChatHistoryRef,
            selectedItemRef: dependencies.currentSelectedItemRef,
            topicIdRef: dependencies.currentTopicIdRef,
            getChatManager: () => null,
        });
        const isSplit = () => button.parentElement.classList.contains('has-parked-stream');
        try {
            const msg = { id: 'wait', agentId: 'visible-agent', topicId: 'visible-topic' };
            await projection.startStreamingMessage(msg);
            owner.update();
            assert.equal(isSplit(), false);
            projection.appendStreamChunk(msg.id, 'waiting', msg);
            assert.equal(isSplit(), false);
            drain();
            assert.equal(projection.getDiagnostics().renderTimers, 0);
            assert.equal(projection.isMessageActive(msg.id), true);
            assert.equal(projection.isStreamFrameParked(msg.id), true);
            for (const word of [' for', ' the', ' receipt']) {
                t.mock.timers.tick(1000);
                assert.equal(isSplit(), false);
                projection.appendStreamChunk(msg.id, word, msg);
                assert.equal(frames.size, 1);
                assert.equal(projection.isStreamFrameParked(msg.id), false);
                drain();
            }
            assert.equal(dom.window.document.querySelector('.md-content').textContent, 'waiting for the receipt');
            t.mock.timers.tick(1499);
            owner.update(); // Other UI updates must not renew the same animation deadline.
            assert.equal(isSplit(), false);
            t.mock.timers.tick(1);
            assert.equal(isSplit(), true);
            projection.appendStreamChunk(msg.id, '!', msg);
            assert.equal(isSplit(), false);
            drain();
            projection.discardStreamingMessage(msg.id);
            t.mock.timers.tick(1500);
            assert.equal(isSplit(), false);
        } finally {
            owner.dispose();
            await projection.dispose();
            dom.window.close();
        }
    });
}

test('placeholder rejection releases a terminal waiting on fallback initialization', async () => {
    const factory = await loadFactory();
    const dom = new JSDOM('<div id="chat"></div>');
    const projection = factory();
    const rendering = terminalGate(), entered = terminalGate();
    projection.attachStreamProjection(createDependencies(dom, {
        renderMessage: () => { entered.resolve(); return rendering.promise; },
    }));
    try {
        const msg = { id: 'bad-placeholder', agentId: 'visible-agent', topicId: 'visible-topic' };
        const start = projection.startStreamingMessage(msg);
        await entered.promise;
        const end = projection.projectStreamTerminal(msg.id, 'completed', msg);
        await Promise.resolve();
        assert.equal(projection.getDiagnostics().pendingFinalizations, 1);
        rendering.reject(new Error('controlled placeholder rejection'));
        assert.deepEqual(await Promise.all([start, end]), [null, null]);
        assert.deepEqual(normalizeDiagnostics(projection), emptyDiagnostics);
    } finally {
        await projection.dispose();
        dom.window.close();
    }
});

test('a delayed reconcile cannot admit a finished stream or displace its retry', async () => {
    const factory = await loadFactory();
    const dom = new JSDOM('<div id="chat"></div>');
    const projection = factory();
    let visible = false;
    const gate = terminalGate(), entered = terminalGate();
    projection.attachStreamProjection(createDependencies(dom, {
        viewAuthority: { isCurrent: () => visible },
        renderMessage: async () => { entered.resolve(); await gate.promise; return null; },
    }));
    try {
        const identity = { itemType: 'agent', itemId: 'visible-agent', topicId: 'visible-topic' };
        const msg = { agentId: identity.itemId, topicId: identity.topicId, streamOperationId: 'first' };
        for (const id of ['slow', 'finished', 'retry']) await projection.startStreamingMessage({ ...msg, id });
        visible = true;
        const reconciling = projection.reconcileConversation(identity);
        await entered.promise;
        visible = false;
        await projection.projectStreamTerminal('finished', 'completed', msg, { fullResponse: 'done' });
        await projection.startStreamingMessage({ ...msg, id: 'retry', streamOperationId: 'second' });
        visible = true;
        gate.resolve();
        await reconciling;
        assert.equal(projection.isMessageActive('finished'), false);
        assert.equal(projection.snapshotConversation(identity).find(m => m.messageId === 'retry').streamOperationId, 'second');
    } finally {
        gate.resolve();
        await projection.dispose();
        dom.window.close();
    }
});

test('ordinary chat commits once while terminal DOM is blocked, even if decoration then fails', async () => {
    const factory = await loadFactory();
    const { createMainChatStreamConsumer } = await import('../modules/renderer/mainChatStreamConsumer.js');
    const dom = new JSDOM('<div id="chat"><article class="message-item" data-message-id="m"><div class="md-content"></div></article></div>');
    const gate = terminalGate();
    const p = factory();
    const history = [];
    let draws = 0;
    const saved = [];
    p.attachStreamProjection(createDependencies(dom, {
        currentChatHistoryRef: { get: () => history, set: h => history.splice(0, history.length, ...h) },
        async renderPostProcessedHtml() { draws++; await gate.promise; throw new Error('controlled decoration failure'); },
    }));
    const event = { type: 'start', messageId: 'm', streamOperationId: 'op', context: { agentId: 'visible-agent', topicId: 'visible-topic' } };
    const consumer = createMainChatStreamConsumer(event, {
        start: m => p.startStreamingMessage(m),
        projectTerminal: (...args) => (p.prepareStreamTerminal || p.projectStreamTerminal)(...args),
        persistTerminal: async model => { saved.push(model); return model; },
    });
    try {
        await consumer.prepare(event);
        const done = consumer.persist({ terminal: { kind: 'completed', usage: { inputTokens: 71 } }, snapshot: { text: 'final' } });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(draws, 1);
        assert.equal(saved.length, 1);
        assert.equal(saved[0].history[0].contextUsage.inputTokens, 71);
        assert.equal((await done).content, 'final');
        gate.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(saved.length, 1);
        assert.deepEqual(normalizeDiagnostics(p), emptyDiagnostics);
    } finally { gate.resolve(); await p.dispose(); dom.window.close(); }
});
