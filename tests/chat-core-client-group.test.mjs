import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCoreClient, toScope, toTopic } from '../modules/renderer/chatCoreClient.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };
const scope = { itemType: 'group', itemId: 'g1', topicId: 't1' };
const topic = { ownerType: 'group', ownerId: 'g1', topicId: 't1' };
const members = {
    a1: { name: '甲', avatarUrl: 'file:///a1.png', avatarColor: 'rgb(1,2,3)' },
    a2: { name: '乙', avatarUrl: null, avatarColor: null },
};

/** 假的聊天核心视图：帧由测试推送；窗口一侧的渲染、历史与排队都只记账。 */
async function harness(t, { describe } = {}) {
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    let send;
    let request;
    globalThis.fetch = async (_url, options) => {
        request = JSON.parse(options.body);
        return {
            ok: true, status: 200,
            body: new ReadableStream({
                start(controller) {
                    send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                    options.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
                },
            }),
        };
    };
    const log = [];
    const record = (name, ...args) => { log.push([name, ...args]); };
    const client = createChatCoreClient({
        api: {
            chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 't' }),
            chatCoreCommand: async (name, body) => { record('command', name, body); return { success: true }; },
        },
        getScope: () => scope,
        describe: describe || ((target, speaker) => { record('describe', target, speaker); return Promise.resolve(members[speaker] || null); }),
        stream: {
            async startStreamingMessage(item) { record('start', item); },
            appendStreamChunk: (id, chunk, ctx) => record('append', id, chunk, ctx),
            discardStreamingMessage: id => record('discard', id),
            async projectStreamTerminal(id, reason, ctx, payload) { record('terminal', id, reason, ctx, payload); },
        },
        history: {
            sync: async target => record('sync', target),
            confirm: () => false,
            shows: () => false,
            drop: (target, ids) => { record('drop', target, ids); return true; },
            reconcile() {}, remove: id => record('remove', id), settled: id => record('settled', id),
        },
        queue: { set: (target, entries) => record('queue', target, entries) },
        returned: { restore: (items, target) => record('restore', items, target), flush() {} },
        onActivity: event => record('activity', event),
        onChange: () => record('change'),
        onRound: (target, round) => record('round', target, round),
        reportError: (...args) => record('error', ...args),
    });
    t.after(() => { client.dispose(); globalThis.fetch = original; });
    client.watch();
    for (let i = 0; i < 500 && !send; i++) await tick();
    send({ reset: true });
    await settle();
    log.length = 0; // 首帧总要读一次历史
    const of = name => log.filter(entry => entry[0] === name).map(entry => entry.slice(1));
    return { client, send, log, of, request: () => request };
}

test('话题与窗口范围互换：群话题不再被当成单聊', () => {
    assert.deepEqual(toTopic(scope), topic);
    assert.deepEqual(toScope(topic), scope);
    assert.deepEqual(toTopic({ itemId: 'a', topicId: 't' }), { ownerType: 'agent', ownerId: 'a', topicId: 't' });
});

test('群话题照常订阅；成员的回复按发言者起气泡，上下文与旧群聊流一致', async t => {
    const h = await harness(t);
    assert.deepEqual(h.request().topics, [topic]);
    h.send({ turns: [{ id: 'reply_1', topic, speaker: 'a1', phase: 'waiting' }] });
    await settle();
    const context = {
        groupId: 'g1', topicId: 't1', agentId: 'a1', agentName: '甲',
        avatarUrl: 'file:///a1.png', avatarColor: 'rgb(1,2,3)', isGroupMessage: true,
    };
    const [started] = h.of('start')[0];
    assert.deepEqual(started.context, context);
    assert.equal(started.name, '甲');
    assert.equal(started.agentId, 'a1');
    assert.equal(started.groupId, 'g1');
    assert.equal(started.isGroupMessage, true);
    assert.equal(started.avatarUrl, 'file:///a1.png');
    assert.deepEqual(h.of('describe'), [[scope, 'a1']]);

    h.send({ turns: [{ id: 'reply_1', append: [{ part: 0, text: '你好' }], phase: 'streaming' }] });
    await settle();
    assert.deepEqual(h.of('append'), [['reply_1', '你好', context]]);

    const saved = { id: 'reply_1', role: 'assistant', name: '甲', agentId: 'a1', content: '你好', finishReason: 'completed', isGroupMessage: true, groupId: 'g1', topicId: 't1' };
    h.send({ changes: [{ topic, upsert: saved, after: null }], turns: [{ id: 'reply_1', phase: 'completed' }] });
    await settle();
    const [id, reason, ctx, payload] = h.of('terminal')[0];
    assert.deepEqual([id, reason, ctx], ['reply_1', 'completed', context]);
    assert.deepEqual(payload.terminalMessage, saved);
    assert.deepEqual(h.of('settled'), [['reply_1']]);
    assert.equal(h.of('sync').length, 0, '回复的终稿不触发重读历史');
    assert.equal(h.of('error').length, 0);
});

test('一轮里先后两位成员：各自的气泡各自的发言者；成员配置读不到时用标识', async t => {
    const h = await harness(t);
    h.send({ turns: [{ id: 'r1', topic, speaker: 'a2', phase: 'streaming', append: [{ part: 0, text: '乙说' }] }] });
    await settle();
    h.send({ turns: [{ id: 'r1', phase: 'failed', error: '上游报错' }, { id: 'r2', topic, speaker: 'ghost', phase: 'waiting' }] });
    await settle();
    const started = h.of('start').map(([item]) => [item.id, item.name, item.context.agentId]);
    // r1 失败且终稿未随帧给出：气泡撤掉；r2 照常起
    assert.deepEqual(started, [['r1', '乙', 'a2'], ['r2', 'ghost', 'ghost']]);
    assert.equal(h.of('error').length, 0);
});

test('侧栏的说话标记：群话题按群记，带发言者', async t => {
    const h = await harness(t);
    h.send({ activity: [{ id: 'r1', topic, speaker: 'a1', phase: 'streaming' }] });
    await settle();
    assert.deepEqual(h.of('activity'), [[{
        type: 'start', messageId: 'r1', streamOperationId: 'r1',
        context: { groupId: 'g1', topicId: 't1', agentId: 'a1', isGroupMessage: true },
    }]]);
    assert.equal(h.client.isReplying(scope), true);
    assert.equal(h.client.isReplying({ itemType: 'agent', itemId: 'g1', topicId: 't1' }), false);
    h.send({ activity: [] });
    await settle();
    assert.equal(h.of('activity')[1][0].type, 'end');
});

test('重做换下的那一条：按标识就地拿掉，不重读历史', async t => {
    const h = await harness(t);
    h.send({ changes: [{ topic, remove: ['msg_9'] }] });
    await settle();
    assert.deepEqual(h.of('drop'), [[scope, ['msg_9']]]);
    assert.equal(h.of('sync').length, 0);
});

test('queues.round：交给界面，变了才通知；排队行带着群话题，撤回与继续发给群话题', async t => {
    const h = await harness(t);
    const round = { id: 'round_x', mode: 'sequential', speaking: 'a1', plan: ['a2'], deciding: false, closing: false };
    const queued = { topic, queue: [{ id: 'e1', messageId: 'm1', preview: '稍等' }], returned: [], paused: null, round };
    h.send({ queues: [queued] });
    await settle();
    assert.deepEqual(h.client.roundOf(scope), round);
    assert.deepEqual(h.of('round'), [[scope, round]]);
    assert.ok(h.of('change').length >= 1, '发送按钮随 round 更新');
    const [target, entries] = h.of('queue')[0];
    assert.deepEqual(target, scope);
    assert.deepEqual(entries.map(entry => [entry.entryId, entry.topic, entry.state, entry.message.content]), [['e1', topic, 'queued', '稍等']]);

    h.send({ queues: [queued] });
    await settle();
    assert.equal(h.of('round').length, 1, '没变不重复通知');

    h.send({ queues: [{ topic, queue: [], returned: [], paused: null, round: null }] });
    await settle();
    assert.equal(h.client.roundOf(scope), null);
    assert.deepEqual(h.of('round')[1], [scope, null]);
    assert.equal(h.client.roundOf(null), null);
});

test('一轮群聊停着而没有排队：给出一行说明原因，可继续；单聊不加这一行', async t => {
    const h = await harness(t);
    const round = { id: 'round_p', mode: 'sequential', speaking: null, plan: ['a2'], deciding: false, closing: false };
    h.send({ queues: [{ topic, queue: [], returned: [], paused: '成员的请求没有组装成', round }] });
    await settle();
    const [, entries] = h.of('queue')[0];
    assert.deepEqual(entries.map(entry => [entry.entryId, entry.round, entry.state, entry.error, entry.topic]),
        [['paused:round_p', true, 'failed', '成员的请求没有组装成', topic]]);
    h.send({ queues: [{ topic: { ownerType: 'agent', ownerId: 'a1', topicId: 't9' }, queue: [], returned: [], paused: '失败', round: null }] });
    await settle();
    assert.deepEqual(h.of('queue')[1][1], []);
});

test('停止退回的群聊消息：放回输入框并向群话题签收', async t => {
    const h = await harness(t);
    const message = { id: 'm1', role: 'user', content: '没来得及说的' };
    h.send({ queues: [{ topic, queue: [], returned: [{ id: 'e1', message }], paused: null, round: null }] });
    await settle();
    assert.deepEqual(h.of('restore'), [[[message], scope]]);
    assert.deepEqual(h.of('command'), [['confirm-returned', { topic, ids: ['e1'] }]]);
});
