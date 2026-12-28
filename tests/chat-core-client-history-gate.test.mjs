// 选中话题的那一刻就订阅聊天核心视图；历史首批上屏之前到的回复帧要等着，
// 之后接在历史后面：不重复、不错位，也不必等更早的历史全部渲染完。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCoreClient } from '../modules/renderer/chatCoreClient.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };
const topicOf = scope => ({ ownerType: 'agent', ownerId: scope.itemId, topicId: scope.topicId });
const scopeA = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
const scopeB = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-b' };

/**
 * 一个假窗口：画面是一列气泡标识。历史分批渲染（先清屏，最新一批先出，更早的插到顶部），
 * 每一步都要测试自己放行，用来摆出“回复帧在历史渲染途中到达”的各个时刻。
 */
async function harness(t) {
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    const connections = [];
    globalThis.fetch = async (_url, options) => {
        const connection = { topics: JSON.parse(options.body).topics, send: null };
        connections.push(connection);
        return {
            ok: true, status: 200,
            body: new ReadableStream({
                start(controller) {
                    connection.send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                    options.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
                },
            }),
        };
    };

    let scope = null;
    let screen = [];
    const text = new Map();
    const errors = [];
    let gate = { promise: Promise.resolve(), open() {} };
    const hold = () => {
        gate.open();
        let open;
        const promise = new Promise(resolve => { open = resolve; });
        gate = { promise, open };
    };
    const client = createChatCoreClient({
        api: { chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 't' }), chatCoreCommand: async () => ({ success: true }) },
        getScope: () => scope,
        describe: () => ({}),
        stream: {
            async startStreamingMessage(message) {
                // 与真实渲染器一样：画面上已有这一条就沿用，没有就接在最后。
                if (!screen.includes(message.id)) screen.push(message.id);
                text.set(message.id, '');
            },
            appendStreamChunk(id, chunk) { if (typeof chunk === 'string') text.set(id, text.get(id) + chunk); },
            discardStreamingMessage(id) { text.delete(id); },
            async projectStreamTerminal() {},
        },
        history: {
            sync: async () => {}, confirm: () => false, shows: () => false,
            reconcile() {}, remove() {},
            ready: () => gate.promise,
        },
        queue: { set() {} },
        returned: { restore() {}, flush() {} },
        reportError: (...args) => errors.push(args),
    });
    t.after(() => { client.dispose(); globalThis.fetch = original; });

    /** 选中话题：与 chatManager 相同的次序——先记下选择、挡住回复帧、通知订阅方，随后才清屏读历史。 */
    const select = next => {
        scope = next;
        hold();
        client.watch();
        const history = Array.from({ length: 300 }, (_, index) => `m${index + 1}`);
        return {
            clear() { screen = []; },
            firstBatch() { screen = history.slice(-5); gate.open(); },
            olderBatch(count) {
                const shown = screen.filter(id => history.includes(id)).length;
                screen = [...history.slice(Math.max(0, 300 - shown - count), 300 - shown), ...screen];
            },
            history,
        };
    };
    const connection = async index => {
        for (let i = 0; i < 500 && !connections[index]?.send; i++) await tick();
        return connections[index];
    };
    return { select, connection, screen: () => screen, text, errors };
}

test('历史还在渲染时到的回复帧：首批上屏后接在最后，不等更早的历史', async t => {
    const h = await harness(t);
    const load = h.select(scopeA);
    const view = await h.connection(0);
    assert.deepEqual(view.topics, [topicOf(scopeA)], '选中时就订阅这个话题');

    // 订阅的第一帧带着进行中回复的全部内容，此时窗口还没清屏。
    view.send({ reset: true, turns: [{ id: 'r1', topic: topicOf(scopeA), phase: 'streaming', append: [{ text: '已经写了' }] }] });
    await settle();
    assert.deepEqual(h.screen(), [], '历史上屏之前不起气泡');

    load.clear();
    await settle();
    assert.deepEqual(h.screen(), []);

    load.firstBatch();
    await settle();
    assert.deepEqual(h.screen(), ['m296', 'm297', 'm298', 'm299', 'm300', 'r1'], '最新一批之后就是进行中的回复');
    assert.equal(h.text.get('r1'), '已经写了');

    // 更早的历史继续往顶部插，回复照常往下写。
    load.olderBatch(10);
    view.send({ turns: [{ id: 'r1', phase: 'streaming', append: [{ text: '，接着写' }] }] });
    await settle();
    while (h.screen().length < 301) load.olderBatch(10);
    assert.deepEqual(h.screen(), [...load.history, 'r1'], '全部渲染完：顺序不变，回复只有一条');
    assert.equal(h.text.get('r1'), '已经写了，接着写');
    assert.deepEqual(h.errors, []);
});

test('等历史的时候换了话题：旧话题的帧作废，不在新话题里起气泡', async t => {
    const h = await harness(t);
    h.select(scopeA);
    const first = await h.connection(0);
    first.send({ reset: true, turns: [{ id: 'r-a', topic: topicOf(scopeA), phase: 'streaming', append: [{ text: '甲' }] }] });
    await settle();

    const load = h.select(scopeB); // 放行旧话题等着的帧，同时换了订阅
    const second = await h.connection(1);
    assert.deepEqual(second.topics, [topicOf(scopeB)]);
    load.clear();
    load.firstBatch();
    second.send({ reset: true, turns: [{ id: 'r-b', topic: topicOf(scopeB), phase: 'streaming', append: [{ text: '乙' }] }] });
    await settle();
    assert.deepEqual(h.screen(), ['m296', 'm297', 'm298', 'm299', 'm300', 'r-b']);
    assert.equal(h.text.has('r-a'), false);
    assert.deepEqual(h.errors, []);
});

// 订阅在恢复上次话题之前就开始，但 window.chatCoreClient 要等启动走完才公开：
// 它被当作“窗口可以操作了”的标志，过早公开时侧栏页签还没接上点击，点话题页签无效、话题列表一直是空的。
test('window.chatCoreClient 在侧栏接好、上次话题恢复之后才公开', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../renderer.js', import.meta.url), 'utf8');
    const published = [...source.matchAll(/window\.chatCoreClient\s*=/g)].map(match => match.index);
    assert.equal(published.length, 1);
    const started = source.indexOf('startChatCore();');
    const restored = source.indexOf('await chatManager.restoreLastOpenState(');
    const sidebarReady = source.indexOf('await window.uiManager.init(');
    assert.ok(started > 0 && started < restored, '订阅仍在恢复上次话题之前开始');
    assert.ok(restored < sidebarReady && sidebarReady < published[0], '公开在侧栏页签接好之后');
});

test('重新回复后快速切走再切回：真实 messageRenderer 分批挂载期间撞上 Waiting 与 arrived 删除绝不留下孤儿残影', async t => {
    const [{ JSDOM }, { Marked }, { createMainChatPreview }] = await Promise.all([
        import('jsdom'),
        import('marked'),
        import('../modules/renderer/mainChatPreview.js'),
    ]);
    const dom = new JSDOM('<!doctype html><div class="chat-messages-container"><div id="chat"></div></div><textarea id="input"></textarea>', {
        url: 'https://vcpchat.local/',
    });
    const prevGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        HTMLElement: globalThis.HTMLElement,
        Node: globalThis.Node,
        MutationObserver: globalThis.MutationObserver,
        IntersectionObserver: globalThis.IntersectionObserver,
        ResizeObserver: globalThis.ResizeObserver,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };
    class NoopObserver { observe() {} unobserve() {} disconnect() {} }
    dom.window.IntersectionObserver ||= NoopObserver;
    dom.window.ResizeObserver ||= NoopObserver;
    dom.window.HTMLElement.prototype.getAnimations ||= () => [];
    const renderErrors = [];
    const originalConsoleError = console.error;
    console.error = (...args) => {
        if (String(args[0] || '').includes('Failed to render message')) renderErrors.push(args);
        originalConsoleError(...args);
    };
    const rafTimers = new Set();
    dom.window.requestAnimationFrame = cb => {
        const id = setTimeout(() => { rafTimers.delete(id); cb(performance.now()); }, 0);
        rafTimers.add(id);
        return id;
    };
    dom.window.cancelAnimationFrame = id => { rafTimers.delete(id); clearTimeout(id); };
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Node: dom.window.Node,
        MutationObserver: dom.window.MutationObserver,
        IntersectionObserver: dom.window.IntersectionObserver,
        ResizeObserver: dom.window.ResizeObserver,
        requestAnimationFrame: dom.window.requestAnimationFrame,
        cancelAnimationFrame: dom.window.cancelAnimationFrame,
    });
    const { createMessageRenderer } = await import('../modules/messageRenderer.js');

    const encoder = new TextEncoder();
    const originalFetch = globalThis.fetch;
    const connections = [];
    globalThis.fetch = async (_url, options) => {
        const conn = { topics: JSON.parse(options.body).topics, send: null };
        connections.push(conn);
        return {
            ok: true, status: 200,
            body: new ReadableStream({
                start(controller) {
                    conn.send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                    options.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
                },
            }),
        };
    };

    const root = dom.window.document.getElementById('chat');
    const input = dom.window.document.getElementById('input');
    const ref = initial => { let v = initial; return { get: () => v, set: next => { v = next; } }; };
    const specialId = 'm4_"quote"\\slash_\u200B_zw';
    const fullHistory = [
        { id: 'm1', role: 'user', content: '第一问', timestamp: 1 },
        { id: 'm2', role: 'assistant', content: '第一答', timestamp: 2 },
        { id: 'm3', role: 'user', content: '第二问', timestamp: 3 },
        { id: specialId, role: 'assistant', content: '将被重做的特殊ID回复', timestamp: 4 },
        { id: 'm5', role: 'user', content: '后续追问1', timestamp: 5 },
        { id: 'm6', role: 'assistant', content: '后续回答1', timestamp: 6 },
        { id: 'm7', role: 'user', content: '后续追问2', timestamp: 7 },
        { id: 'm8', role: 'assistant', content: '后续回答2', timestamp: 8 },
    ];
    const replacedIds = [specialId, 'm5', 'm6', 'm7', 'm8'];
    const historyRef = ref([]);
    const selectedRef = ref({ id: 'agent-a', type: 'agent', name: 'Nova', config: {} });
    const topicRef = ref('topic-a');

    const renderer = createMessageRenderer({
        streamManager: { isMessageActive: () => false },
        initializeStreamProjection: false,
        enableContextMenu: false,
        enableMiddleClick: false,
        enableRenderWorker: false,
    });
    renderer.initializeMessageRenderer({
        window: dom.window,
        document: dom.window.document,
        chatMessagesDiv: root,
        electronAPI: { getEmoticonLibrary: async () => [], saveAvatarColor: async () => ({ success: true }) },
        chatRepository: { saveHistory: async () => ({ success: true }) },
        historyMutationAuthority: { replace: async () => ({}) },
        transientStreamHistory: { prepare() {}, finalize() {} },
        markedInstance: new Marked({ gfm: true, breaks: true }),
        currentChatHistoryRef: historyRef,
        currentSelectedItemRef: selectedRef,
        currentTopicIdRef: topicRef,
        globalSettingsRef: ref({ enableAiMessageButtons: false }),
        uiHelper: { scrollToBottom() {}, resetChatScrollFollow() {} },
        summarizeTopicFromMessages() {},
        handleCreateBranch() {},
        messageCommands: {},
    });

    const preview = createMainChatPreview({
        root, input,
        manager: { getSentDraft: () => null, restoreSentDrafts() {} },
        render: m => renderer.renderMessage(m, false),
        selected: selectedRef.get,
        history: historyRef.get,
        showRows() {},
        update() {},
        command: async () => ({ success: true }),
    });

    let gate = { promise: Promise.resolve(), open() {} };
    const holdGate = () => {
        gate.open();
        let open;
        const promise = new Promise(resolve => { open = resolve; });
        gate = { promise, open };
    };
    const syncCalls = [];
    const dropResults = [];
    const currentScope = () => ({ itemType: selectedRef.get().type, itemId: selectedRef.get().id, topicId: topicRef.get() });

    const client = createChatCoreClient({
        preview,
        api: { chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 't' }), chatCoreCommand: async () => ({ success: true }) },
        getScope: currentScope,
        describe: () => ({ name: 'Nova' }),
        stream: {
            async startStreamingMessage(msg) { await renderer.renderMessage({ ...msg, content: '思考中' }, false); },
            appendStreamChunk(id, chunk) {
                if (typeof chunk === 'string') {
                    const el = root.querySelector(`.message-item[data-message-id="${id}"] .md-content`);
                    if (el) el.textContent = chunk;
                }
            },
            discardStreamingMessage(id) { renderer.removeMessageById(id, false); },
            async projectStreamTerminal() {},
        },
        history: {
            sync: async target => { syncCalls.push(target); },
            confirm: () => false,
            shows: () => false,
            reconcile() {},
            ready: () => gate.promise,
            remove: id => renderer.removeMessageById(id, false),
            drop(target, ids) {
                const now = currentScope();
                if (now.itemId === target.itemId && now.itemType === target.itemType && now.topicId === target.topicId) {
                    for (const id of ids) renderer.removeMessageById(id, false);
                }
                dropResults.push(true);
                return true;
            },
        },
        queue: { set() {} },
        returned: { restore() {}, flush() {} },
    });

    t.after(() => {
        console.error = originalConsoleError;
        client.dispose();
        renderer.disposeRendererResources?.();
        for (const id of rafTimers) clearTimeout(id);
        globalThis.fetch = originalFetch;
        for (const [k, v] of Object.entries(prevGlobals)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
        dom.window.close();
    });

    // 模拟在 Waiting 期切回 Agent A：历史文件里仍含将被替换的 replacedIds
    holdGate();
    client.watch();
    for (let i = 0; i < 500 && !connections[0]?.send; i++) await tick();
    const view = connections[0];

    // 首帧在历史渲染途中到达（Waiting + replaces）
    view.send({
        reset: true,
        turns: [{ id: 'r_new', topic: topicOf(scopeA), phase: 'waiting', replaces: replacedIds }],
    });

    historyRef.set([...fullHistory]);
    let arrivedSent = false;
    const rendering = renderer.renderHistory([...fullHistory], {
        initialBatch: 3, // 首批仅挂载 m6, m7, m8；specialId 与 m5 仍在 olderMessages 异步队列中！
        batchSize: 2,
        batchDelay: 25,
        onFirstBatchMounted: () => {
            gate.open();
            // 门闩放行后立即模拟上游响应头在 olderMessages 尚未挂载完前到达（arrived 广播 remove）
            setTimeout(() => {
                arrivedSent = true;
                view.send({
                    changes: [{ topic: topicOf(scopeA), remove: replacedIds }],
                    turns: [{ id: 'r_new', phase: 'streaming', append: [{ text: '全新回复' }] }],
                });
            }, 5);
        },
    });

    // 等门闩刚开、Waiting 首帧处理完（此时 m6,m7,m8 已上屏但应被隐藏）
    for (let i = 0; i < 80 && !root.querySelector('[data-message-id="r_new"]'); i++) {
        await new Promise(resolve => setTimeout(resolve, 1));
    }
    if (!arrivedSent) {
        for (const id of ['m6', 'm7', 'm8']) {
            const node = root.querySelector(`.message-item[data-message-id="${id}"]`);
            assert.equal(node?.classList.contains('regenerate-hidden'), true, `首批已挂载的旧消息 ${id} 在 Waiting 期必须隐藏`);
        }
    }

    await rendering;
    view.send({
        changes: [{ topic: topicOf(scopeA), upsert: { id: 'r_new', role: 'assistant', content: '全新回复', finishReason: 'stop' }, after: 'm3' }],
        turns: [{ id: 'r_new', phase: 'completed' }],
    });
    for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 2));

    // 终态断言：olderMessages 批次中的 specialId 与 m5 绝不能死灰复燃残留在 DOM 中！
    const finalDomIds = [...root.querySelectorAll('.message-item[data-message-id]')].map(n => n.dataset.messageId);
    assert.deepEqual(renderErrors, [], '特殊字符 ID 消息必须真正完成渲染构建而非因选择器异常被吞掉');
    assert.deepEqual(finalDomIds, ['m1', 'm2', 'm3', 'r_new'], '所有被重新回复替换的消息（含未挂载批次与特殊字符 ID）在 DOM 中零残影');
    assert.deepEqual(dropResults, [true], '会话墓碑已保证未挂载批次幂等剔除，drop 无需触发额外跨进程读盘');
    assert.equal(syncCalls.length, 1, '仅首帧 reset 同步一次，arrived 删除不再触发冗余重读');
});
