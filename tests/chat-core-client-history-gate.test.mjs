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
            reconcile() {}, remove() {}, settled() {},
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
