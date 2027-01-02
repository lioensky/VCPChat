import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCoreClient } from '../modules/renderer/chatCoreClient.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 500; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };

const scopeA = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
const scopeB = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-b' };
const topicA = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-a' };
const topicB = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-b' };
const context = { agentId: 'agent-a', topicId: 'topic-a' };
const reply = (extra = {}) => ({ id: 'reply-1', topic: topicA, phase: 'streaming', ...extra });
const message = { id: 'reply-1', role: 'assistant', content: '全文', finishReason: 'completed', assistantSegments: [{ content: '全文' }] };

/** 假的视图服务：每次订阅一条连接，帧由测试推送。 */
function fakeServer(t) {
    const connections = [];
    const failures = [];
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const connection = { url, options, request: JSON.parse(options.body), aborted: false };
        connections.push(connection);
        if (failures.length) {
            const failure = failures.shift();
            if (failure instanceof Error) throw failure;
            return { ok: false, status: failure };
        }
        const body = new ReadableStream({
            start(controller) {
                connection.raw = text => controller.enqueue(encoder.encode(text));
                connection.bytes = bytes => controller.enqueue(bytes);
                connection.send = frame => connection.raw(`data: ${JSON.stringify(frame)}\n\n`);
                connection.close = () => controller.close();
                options.signal.addEventListener('abort', () => {
                    connection.aborted = true;
                    controller.error(new DOMException('aborted', 'AbortError'));
                });
            },
        });
        return { ok: true, status: 200, body };
    };
    t.after(() => { globalThis.fetch = original; });
    return { connections, failures };
}

function harness(t, { scope = scopeA, gates = {}, confirm = () => false, commandResult = { success: true }, flush = () => {}, catchUp = false } = {}) {
    const server = fakeServer(t);
    const log = [];
    const errors = [];
    const state = { scope };
    const record = (name, ...args) => { log.push([name, ...args]); };
    const client = createChatCoreClient({
        api: {
            chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 'view-token' }),
            chatCoreCommand: async (name, body) => {
                record('command', name, body);
                return commandResult;
            },
        },
        getScope: () => state.scope,
        describe: () => ({ name: '助手甲' }),
        stream: {
            async startStreamingMessage(item) { record('start', item); await gates.start; },
            appendStreamChunk: (id, chunk, ctx, operation) => record('append', id, chunk, ctx, operation),
            discardStreamingMessage: id => record('discard', id),
            async projectStreamTerminal(id, reason, ctx, payload) { record('terminal', id, reason, ctx, payload); },
            ...(catchUp ? { catchUpStreamFrame: id => record('catchUp', id) } : {}),
        },
        history: {
            async sync(target) { record('sync', target); await gates.sync; },
            confirm: (target, item) => { record('confirm', target, item); return confirm(item); },
            reconcile: entries => record('reconcile', entries),
            remove: id => record('remove', id),
        },
        queue: { set: (target, entries) => record('queue', target, entries) },
        returned: { restore: (items, target) => record('restore', items, target), flush: () => { record('flush'); return flush(); } },
        onActivity: event => record('activity', event),
        onChange: () => record('change'),
        reportError: (...args) => errors.push(args),
    });
    t.after(() => client.dispose());
    const names = () => log.map(entry => entry[0]).filter(name => name !== 'change');
    const of = name => log.filter(entry => entry[0] === name).map(entry => entry.slice(1));
    const open = async () => {
        client.watch();
        await until(() => server.connections.at(-1)?.send, '订阅建立');
        return server.connections.at(-1);
    };
    return { client, server, log, errors, state, names, of, open };
}

test('订阅当前话题：带只读令牌和帧间隔；群话题同样订阅，其他类型订阅空列表', async t => {
    const h = harness(t);
    const connection = await h.open();
    assert.equal(connection.options.method, 'POST');
    assert.equal(connection.options.headers.Authorization, 'Bearer view-token');
    assert.deepEqual(connection.request, { topics: [topicA], intervalMs: 16 });
    h.client.watch();
    await settle();
    assert.equal(h.server.connections.length, 1, '话题没变不重新订阅');
    h.state.scope = { itemType: 'group', itemId: 'g', topicId: 't' };
    h.client.watch();
    await until(() => h.server.connections.length === 2);
    assert.deepEqual(h.server.connections[1].request.topics, [{ ownerType: 'group', ownerId: 'g', topicId: 't' }]);
    h.state.scope = { itemType: 'note', itemId: 'n', topicId: 't' };
    h.client.watch();
    await until(() => h.server.connections.length === 3);
    assert.deepEqual(h.server.connections[2].request.topics, []);
});

test('首帧带着进行中的回复：先读历史，再起气泡并补上全部内容', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({
        reset: true,
        turns: [reply({
            append: [{ part: 0, text: '已经' }, { part: 1, calls: [{ name: '工具' }] }, { part: 2, reasoning: '想' }, { part: 3, text: '写了' }],
            draft: [{ text: '草稿' }],
        })],
    });
    await until(() => h.of('append').length === 4);
    assert.deepEqual(h.names(), ['sync', 'start', 'append', 'append', 'append', 'append']);
    const [started] = h.of('start')[0];
    assert.equal(started.id, 'reply-1');
    assert.equal(started.name, '助手甲');
    assert.equal(started.isThinking, true);
    assert.equal(started.streamOperationId, 'reply-1');
    assert.deepEqual(started.context, context);
    assert.deepEqual(h.of('append').map(args => args[1]), [
        '已经', { vcpHostedToolCalls: [{ name: '工具' }] }, '写了', { vcpFcPreview: { replace: true, parts: [{ text: '草稿' }] } },
    ]);
    assert.equal(h.of('append')[0][3], 'reply-1');
});

test('刚接上的进行中回复：已生成的正文追加完后立即画出，之后的帧照常追加', async t => {
    const h = harness(t, { catchUp: true });
    const connection = await h.open();
    connection.send({ reset: true, turns: [reply({ append: [{ part: 0, text: '已经写了' }] })] });
    await until(() => h.of('catchUp').length === 1, '首帧补画');
    assert.deepEqual(h.names(), ['sync', 'start', 'append', 'catchUp']);
    connection.send({ turns: [reply({ append: [{ part: 0, text: '一些' }] })] });
    await until(() => h.of('append').length === 2, '后续追加');
    await settle();
    assert.deepEqual(h.names(), ['sync', 'start', 'append', 'catchUp', 'append']);
});

test('后续帧按序追加文字、工具调用和草稿；草稿清除只在给出 null 时发生', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({ turns: [reply({ phase: 'waiting' })] });
    connection.send({ turns: [{ id: 'reply-1', append: [{ part: 0, text: '甲' }], phase: 'streaming' }] });
    connection.send({ turns: [{ id: 'reply-1', append: [{ part: 1, calls: [1] }, { preview: { parts: [2] } }] }] });
    connection.send({ turns: [{ id: 'reply-1', append: [{ preview: null }] }] });
    await until(() => h.of('append').length === 4);
    await settle();
    assert.equal(h.of('start').length, 1);
    assert.deepEqual(h.of('append').map(args => args[1]), [
        '甲', { vcpHostedToolCalls: [1] }, { vcpFcPreview: { parts: [2] } }, { vcpFcPreview: null },
    ]);
    assert.equal(h.of('sync').length, 0);
});

test('数据分块被任意切开也能拼回整帧，注释行忽略', async t => {
    const h = harness(t);
    const connection = await h.open();
    const bytes = new TextEncoder().encode(`: keep-alive\n\ndata: ${JSON.stringify({ turns: [reply({ append: [{ part: 0, text: '中文内容' }] })] })}\n\n`);
    for (let i = 0; i < bytes.length; i += 3) connection.bytes(bytes.slice(i, i + 3));
    await until(() => h.of('append').length === 1);
    assert.equal(h.of('append')[0][1], '中文内容');
});

for (const [label, frames] of [
    ['终稿早于结束状态一帧到达', [
        { changes: [{ topic: topicA, upsert: message }] },
        { turns: [{ id: 'reply-1', phase: 'completed' }] },
    ]],
    ['终稿与结束状态同帧到达', [
        { changes: [{ topic: topicA, upsert: message }], turns: [{ id: 'reply-1', phase: 'completed' }] },
    ]],
]) {
    test(`${label}：用终稿收尾，不重读历史`, async t => {
        const h = harness(t);
        const connection = await h.open();
        connection.send({ turns: [reply({ append: [{ part: 0, text: '全' }] })] });
        for (const frame of frames) connection.send(frame);
        await until(() => h.of('terminal').length === 1);
        await settle();
        const [id, reason, ctx, payload] = h.of('terminal')[0];
        assert.deepEqual([id, reason, ctx], ['reply-1', 'completed', context]);
        assert.equal(payload.fullResponse, '全文');
        assert.deepEqual(payload.assistantSegments, message.assistantSegments);
        assert.equal(payload.terminalMessage.id, 'reply-1');
        assert.equal(payload.streamOperationId, 'reply-1');
        assert.equal(h.of('confirm').length + h.of('sync').length + h.of('discard').length, 0);
        // 回复已结束：切换话题不再丢弃它
        h.state.scope = scopeB;
        h.client.watch();
        await settle();
        assert.equal(h.of('discard').length, 0);
    });
}

test('结束时带错误的回复：错误交给终稿收尾', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({ turns: [reply({ append: [{ part: 0, text: '半' }] })] });
    connection.send({ changes: [{ topic: topicA, upsert: message }], turns: [{ id: 'reply-1', phase: 'failed', error: '上游断开' }] });
    await until(() => h.of('terminal').length === 1);
    assert.equal(h.of('terminal')[0][3].error, '上游断开');
});

test('没有任何内容就失败：撤掉气泡', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({ turns: [reply({ phase: 'waiting' })] });
    connection.send({ turns: [{ id: 'reply-1', phase: 'failed', error: '请求未发出' }] });
    await until(() => h.of('remove').length === 1);
    assert.deepEqual(h.names(), ['start', 'discard', 'remove']);
});

test('第一次看到就已结束且没有内容：不起气泡；有终稿时重读历史', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({ turns: [reply({ phase: 'failed' })] });
    connection.send({ changes: [{ topic: topicA, upsert: { ...message, id: 'reply-2' } }], turns: [reply({ id: 'reply-2', phase: 'completed' })] });
    await until(() => h.of('sync').length === 1);
    await settle();
    assert.equal(h.of('start').length, 0);
    assert.deepEqual(h.of('sync')[0], [scopeA]);
});

test('回复标记为已清除：丢掉气泡并重读历史', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({ turns: [reply({ append: [{ part: 0, text: '甲' }] })] });
    connection.send({ turns: [{ id: 'reply-1', gone: true }] });
    await until(() => h.of('sync').length === 1);
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    connection.send({ turns: [{ id: 'unknown', gone: true }] });
    await until(() => h.of('sync').length === 2);
    assert.equal(h.of('discard').length, 1, '没起过气泡的不丢弃');
});

test('reread、移除改动和认不出的消息都重读历史；认得的乐观消息不读', async t => {
    const h = harness(t, { confirm: item => item.id === 'mine' });
    const connection = await h.open();
    connection.send({ changes: [{ topic: topicA, upsert: { id: 'mine' } }] });
    await until(() => h.of('confirm').length === 1);
    await settle();
    assert.equal(h.of('sync').length, 0);
    assert.deepEqual(h.of('confirm')[0][0], scopeA);
    connection.send({ reread: [topicA] });
    connection.send({ changes: [{ topic: topicA, removeFrom: 'x' }] });
    connection.send({ changes: [{ topic: topicA, upsert: { id: 'other' } }] });
    await until(() => h.of('sync').length === 3);
});

test('排队项映射：暂停时首行标记失败，续写项有说明文字', async t => {
    const h = harness(t);
    const connection = await h.open();
    connection.send({
        queues: [{
            topic: topicA, paused: '上游错误', returned: [],
            queue: [{ id: 'e1', messageId: 'm1', preview: '第一条' }, { id: 'e2', messageId: 'm2', continuation: true }],
        }],
    });
    await until(() => h.of('queue').length === 1);
    const [scope, entries] = h.of('queue')[0];
    assert.deepEqual(scope, scopeA);
    assert.deepEqual(entries.map(e => [e.entryId, e.state, e.error, e.continuation, e.message.id, e.message.name, e.message.content]), [
        ['e1', 'failed', '上游错误', false, 'm1', undefined, '第一条'],
        ['e2', 'queued', '上游错误', true, 'm2', '系统接续', '继续未完成的任务'],
    ]);
    assert.ok(entries.every(e => e.core && e.deferred && !e.committed && e.scope === scope));
    assert.equal(h.of('reconcile')[0][0], entries);
    connection.send({ queues: [{ topic: topicA, paused: null, returned: [], queue: [{ id: 'e1', messageId: 'm1', preview: '第一条' }] }] });
    await until(() => h.of('queue').length === 2);
    assert.equal(h.of('queue')[1][1][0].state, 'queued');
    assert.equal(h.of('restore').length, 0);
    assert.equal(h.of('command').length, 0);
});

test('退回的消息只放回一次，草稿落盘后再签收，重连后不重复', async t => {
    const h = harness(t);
    const connection = await h.open();
    const queues = [{ topic: topicA, queue: [], returned: [{ id: 'r1', message: { id: 'm1' } }, { id: 'r2' }] }];
    connection.send({ queues });
    connection.send({ queues });
    await until(() => h.of('queue').length === 2);
    await settle();
    assert.deepEqual(h.of('restore'), [[[{ id: 'm1' }], scopeA]]);
    assert.deepEqual(h.names().filter(name => ['restore', 'flush', 'command'].includes(name)), ['restore', 'flush', 'command']);
    assert.deepEqual(h.of('command'), [['confirm-returned', { topic: topicA, ids: ['r1', 'r2'] }]]);
    assert.equal(h.errors.length, 0);
});

test('草稿还没写到磁盘就不签收：此时程序被强行结束，核心仍留着这条，下次启动再退回', async t => {
    let saved;
    const saving = new Promise(resolve => { saved = resolve; });
    const h = harness(t, { flush: () => saving });
    const connection = await h.open();
    connection.send({ queues: [{ topic: topicA, queue: [], returned: [{ id: 'r1', message: { id: 'm1' } }] }] });
    await until(() => h.of('flush').length === 1);
    await settle();
    assert.deepEqual(h.of('command'), [], '草稿还在写，不能签收');
    saved();
    await until(() => h.of('command').length === 1);
    assert.deepEqual(h.of('command'), [['confirm-returned', { topic: topicA, ids: ['r1'] }]]);
});

test('草稿没存成：不签收并报错；核心再给出时不重复放回，只重新存、重新签收', async t => {
    const results = [() => Promise.reject(new Error('磁盘已满')), () => Promise.resolve()];
    const h = harness(t, { flush: () => results.shift()() });
    const connection = await h.open();
    const queues = [{ topic: topicA, queue: [], returned: [{ id: 'r1', message: { id: 'm1' } }] }];
    connection.send({ queues });
    await until(() => h.errors.length === 1);
    assert.equal(h.errors[0][1].message, '磁盘已满');
    assert.deepEqual(h.of('command'), []);
    connection.send({ queues });
    await until(() => h.of('command').length === 1);
    assert.equal(h.of('restore').length, 1, '输入框里已经有了，不放第二遍');
    assert.equal(h.of('flush').length, 2);
    assert.deepEqual(h.of('command'), [['confirm-returned', { topic: topicA, ids: ['r1'] }]]);
});

test('签收失败要报错', async t => {
    const h = harness(t, { commandResult: { success: false, error: '磁盘满' } });
    const connection = await h.open();
    connection.send({ queues: [{ topic: topicA, queue: [], returned: [{ id: 'r1', message: { id: 'm1' } }] }] });
    await until(() => h.errors.length === 1);
    assert.equal(h.errors[0][1].message, '磁盘满');
});

test('活动状态只在开始和结束时通知', async t => {
    const h = harness(t);
    const connection = await h.open();
    const item = { id: 'reply-9', topic: topicB, phase: 'waiting' };
    connection.send({ activity: [item] });
    connection.send({ activity: [{ ...item, phase: 'streaming' }] });
    await until(() => h.of('activity').length === 1);
    await settle();
    assert.equal(h.client.isReplying(scopeB), true);
    assert.equal(h.client.isReplying(scopeA), false);
    connection.send({ activity: [] });
    await until(() => h.of('activity').length === 2);
    const event = type => ({ type, messageId: 'reply-9', streamOperationId: 'reply-9', context: { agentId: 'agent-a', topicId: 'topic-b' } });
    assert.deepEqual(h.of('activity').map(args => args[0]), [event('start'), event('end')]);
    assert.equal(h.client.isReplying(scopeB), false);
});

test('切换话题：中止旧订阅并丢掉本地气泡，订阅新话题', async t => {
    const h = harness(t);
    const first = await h.open();
    first.send({ turns: [reply({ append: [{ part: 0, text: '甲' }] })] });
    await until(() => h.of('append').length === 1);
    h.state.scope = scopeB;
    h.client.watch();
    assert.equal(first.aborted, true);
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    await until(() => h.server.connections.length === 2);
    assert.deepEqual(h.server.connections[1].request.topics, [topicB]);
    await settle();
    assert.equal(h.errors.length, 0, '主动中止不算连接丢失');
    assert.equal(h.server.connections.length, 2, '旧订阅不再重连');
});

test('起气泡期间切换了话题：旧帧不再生效，已起的气泡丢掉', async t => {
    let release;
    const h = harness(t, { gates: { start: new Promise(resolve => { release = resolve; }) } });
    const first = await h.open();
    first.send({
        turns: [reply({ append: [{ part: 0, text: '甲' }] }), reply({ id: 'reply-2' })],
        activity: [{ id: 'reply-1', topic: topicA }],
    });
    await until(() => h.of('start').length === 1);
    h.state.scope = scopeB;
    h.client.watch();
    release();
    await settle();
    assert.equal(h.of('start').length, 1);
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    assert.equal(h.of('append').length, 0);
    assert.equal(h.of('activity').length, 0);
});

test('读历史期间切换了话题：旧帧里的回复不再起气泡', async t => {
    let release;
    const h = harness(t, { gates: { sync: new Promise(resolve => { release = resolve; }) } });
    const first = await h.open();
    first.send({ reset: true, turns: [reply({ append: [{ part: 0, text: '甲' }] })] });
    await until(() => h.of('sync').length === 1);
    h.state.scope = scopeB;
    h.client.watch();
    release();
    await settle();
    assert.equal(h.of('start').length, 0);
});

test('帧处理慢时不取下一帧', async t => {
    let release;
    const h = harness(t, { gates: { start: new Promise(resolve => { release = resolve; }) } });
    const encoder = new TextEncoder();
    let pulled = 0;
    globalThis.fetch = async () => ({
        ok: true,
        body: new ReadableStream({
            pull(controller) {
                if (pulled >= 50) return;
                const frame = pulled === 0
                    ? { turns: [reply()] }
                    : { turns: [{ id: 'reply-1', append: [{ part: 0, text: String(pulled) }] }] };
                pulled += 1;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
        }, { highWaterMark: 0 }),
    });
    h.client.watch();
    await until(() => h.of('start').length === 1);
    await settle();
    assert.ok(pulled < 5, `积压时不应继续读，已读 ${pulled} 帧`);
    assert.equal(h.of('append').length, 0);
    release();
    await until(() => h.of('append').length === 49);
    assert.deepEqual(h.of('append').map(args => args[1]), Array.from({ length: 49 }, (_, i) => String(i + 1)));
});

test('单帧处理出错只记录，连接继续', async t => {
    const h = harness(t, { confirm: () => { throw new Error('坏了'); } });
    const connection = await h.open();
    connection.send({ changes: [{ topic: topicA, upsert: { id: 'x' } }] });
    connection.send({ activity: [{ id: 'r', topic: topicA }] });
    await until(() => h.of('activity').length === 1);
    assert.equal(h.errors.length, 1);
    assert.equal(h.server.connections.length, 1);
});

test('连接断开后退避重连，连上后退避归零；重连首帧丢掉旧气泡', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const reconnectAfter = async delay => {
        const count = h.server.connections.length;
        await settle();
        t.mock.timers.tick(delay - 1);
        await settle();
        assert.equal(h.server.connections.length, count, `${delay}ms 之前不重连`);
        t.mock.timers.tick(1);
        await until(() => h.server.connections.length === count + 1, `${delay}ms 后重连`);
    };
    h.server.failures.push(new Error('refused'), 503, new Error('refused'), new Error('refused'), new Error('refused'), new Error('refused'));
    h.client.watch();
    await until(() => h.server.connections.length === 1);
    for (const delay of [200, 500, 1000, 2000, 5000, 5000]) await reconnectAfter(delay);
    await until(() => h.server.connections.at(-1).send);
    assert.equal(h.errors.length, 6);
    const live = h.server.connections.at(-1);
    live.send({ turns: [reply({ append: [{ part: 0, text: '甲' }] })] });
    await until(() => h.of('append').length === 1);
    live.close();
    await reconnectAfter(200);
    await until(() => h.server.connections.at(-1).send);
    h.server.connections.at(-1).send({ reset: true, turns: [reply({ append: [{ part: 0, text: '甲乙' }] })] });
    await until(() => h.of('append').length === 2);
    assert.deepEqual(h.names().slice(-4), ['discard', 'sync', 'start', 'append']);
});

test('dispose 之后不再重连，也不再订阅', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const connection = await h.open();
    connection.close();
    await settle();
    h.client.dispose();
    t.mock.timers.tick(10_000);
    h.client.watch();
    await settle();
    assert.equal(h.server.connections.length, 1);
});

test('onTurn 给出当前话题回复的起、正文、收尾；topicOf 覆盖任何话题的进行中回复', async t => {
    const h = harness(t);
    const seen = [];
    h.client.onTurn(() => { throw new Error('订阅方出错'); });
    const off = h.client.onTurn(event => seen.push([event.type, event.messageId, event.chunk ?? null]));
    const connection = await h.open();
    connection.send({
        turns: [reply({ append: [{ part: 0, text: '你' }] })],
        activity: [{ id: 'reply-1', topic: topicA, phase: 'streaming' }, { id: 'other', topic: { ...topicA, topicId: 'else' }, phase: 'waiting' }],
    });
    await until(() => h.of('activity').length === 2);
    assert.equal(h.client.topicOf('other').topicId, 'else');
    assert.equal(h.client.topicOf('nobody'), null);
    connection.send({ turns: [{ id: 'reply-1', phase: 'failed', error: '超时' }], activity: [] });
    await until(() => seen.length === 3);
    assert.deepEqual(seen, [['start', 'reply-1', null], ['data', 'reply-1', '你'], ['error', 'reply-1', null]]);
    assert.equal(h.client.topicOf('other'), null);
    off();
    connection.send({ turns: [{ ...reply({ append: [{ part: 0, text: '再' }] }), id: 'reply-2' }] });
    await until(() => h.of('start').length === 2);
    await settle();
    assert.equal(seen.length, 3);
});


test('回复途中的用量、输入来源明细与存档通知交给订阅者：排在同一帧的正文之后，存档通知在用量之前，不进渲染器', async t => {
    const h = harness(t);
    const events = [];
    h.client.onTurn(event => events.push(event));
    const connection = await h.open();
    const checkpoint = { tokensBefore: 9000, tokensAfter: 3000 };
    const inputAudit = { items: [{ kind: 'system', tokensEstimate: 400 }] };
    connection.send({ turns: [reply({ phase: 'waiting', checkpoint })] });
    connection.send({ turns: [{ id: 'reply-1', append: [{ part: 0, text: '查一下' }], usage: { inputTokens: 3100, outputTokens: 20, at: 3 }, inputAudit, phase: 'streaming' }] });
    connection.send({ turns: [{ id: 'reply-1', usage: { inputTokens: 3400, outputTokens: 8, at: 3 } }] });
    // 中途重新订阅的那种帧：两样一起到。
    connection.send({ turns: [{ id: 'reply-1', usage: { inputTokens: 3600, outputTokens: 1, at: 3 }, checkpoint }] });
    await until(() => events.filter(event => event.type === 'usage').length === 3);
    assert.deepEqual(events.map(event => event.type), ['start', 'checkpoint', 'data', 'usage', 'usage', 'checkpoint', 'usage']);
    assert.deepEqual(events[1], { type: 'checkpoint', messageId: 'reply-1', context, checkpoint });
    assert.deepEqual(events[3], { type: 'usage', messageId: 'reply-1', context, usage: { inputTokens: 3100, outputTokens: 20, at: 3 }, inputAudit });
    assert.equal(events[4].inputAudit, null);
    assert.deepEqual(h.of('append').map(args => args[1]), ['查一下']);
});

test('视图断开（核心退出）：进行中的气泡与“正在回复”立即放掉，不等重连', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const connection = await h.open();
    connection.send({
        reset: true, turns: [reply({ append: [{ part: 0, text: '甲' }] })],
        activity: [{ id: 'reply-1', topic: topicA }],
    });
    await until(() => h.client.isReplying(scopeA), '回复登记');
    // 之后每次订阅都失败：核心一直没起来
    h.server.failures.push(new Error('refused'), new Error('refused'));
    connection.close();
    await until(() => !h.client.isReplying(scopeA), '放掉正在回复');
    assert.equal(h.client.topicOf('reply-1'), null);
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    assert.deepEqual(h.of('activity').map(([event]) => event.type), ['start', 'end']);
    assert.equal(h.log.at(-1)[0], 'change', '发送键要跟着刷新');
});

// 核心进程在回复途中被结束、自行重启：那条回复补存为失败，重连后的第一帧里不再有它。
test('回复正在显示时视图断开，重连后的第一帧里没有它：拿掉留下的气泡并按历史重画，发送键随之复原，不重复', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const first = await h.open();
    first.send({ reset: true, turns: [reply({ append: [{ part: 0, text: '窗口内存里较长的那份' }] })], activity: [reply()] });
    await until(() => h.of('append').length === 1);
    assert.equal(h.client.isReplying(scopeA), true);
    h.log.length = 0;

    first.close();
    await settle();
    t.mock.timers.tick(200);
    await until(() => h.server.connections.length === 2 && h.server.connections[1].send, '重连');
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    assert.deepEqual(h.of('remove'), [], '还不知道它是否接着来，先不动画面');
    assert.equal(h.client.isReplying(scopeA), false);

    h.log.length = 0;
    h.server.connections[1].send({ reset: true, turns: [], activity: [], queues: [{ topic: topicA, queue: [], returned: [], paused: null }] });
    await until(() => h.of('sync').length === 1);
    await settle();
    assert.deepEqual(h.names().filter(name => ['remove', 'sync', 'start'].includes(name)), ['remove', 'sync'], '先拿掉旧气泡，再按历史画');
    assert.deepEqual(h.of('remove'), [['reply-1']]);
    assert.equal(h.log.at(-1)[0], 'change', '最后通知一次，发送键照现状重摆');
    assert.equal(h.errors.length, 0);

    // 之后再来的重置不会再动它
    h.log.length = 0;
    h.server.connections[1].send({ reset: true, turns: [] });
    await until(() => h.of('sync').length === 1);
    assert.deepEqual(h.of('remove'), []);
});

test('重连后的第一帧里回复还在进行：接着画，不拿掉气泡；同一条连接上的重置同样处理', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const first = await h.open();
    first.send({ reset: true, turns: [reply({ append: [{ part: 0, text: '前半' }] })] });
    await until(() => h.of('append').length === 1);
    first.close();
    await settle();
    t.mock.timers.tick(200);
    await until(() => h.server.connections.length === 2 && h.server.connections[1].send, '重连');
    const second = h.server.connections[1];
    second.send({ reset: true, turns: [reply({ append: [{ part: 0, text: '前半后半' }] })] });
    await until(() => h.of('append').length === 2);
    assert.deepEqual(h.of('remove'), []);
    assert.equal(h.of('start').length, 2);

    // 同一条连接上核心说“从头来”，而回复已不在其中
    h.log.length = 0;
    second.send({ reset: true, turns: [{ id: 'reply-1', topic: topicA, phase: 'failed' }] });
    await until(() => h.of('sync').length === 1);
    await settle();
    assert.deepEqual(h.of('discard'), [['reply-1']]);
    assert.deepEqual(h.of('remove'), [['reply-1']]);
    assert.equal(h.of('start').length, 0, '已经结束的不再起气泡');
});
