'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 500; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

/** 假的核心客户端：每次订阅一条可推帧、可出错的流。 */
function fakeClient() {
    const streams = [];
    const commands = [];
    return {
        streams,
        commands,
        reply: async () => ({ ok: true }),
        async chat(name, body) {
            commands.push([name, body]);
            return this.reply(name, body);
        },
        async *chatHostFrames({ signal }) {
            const queue = [];
            let wake = () => {};
            const stream = {
                signal,
                send(frame) { queue.push({ frame }); wake(); },
                end() { queue.push({ end: true }); wake(); },
                fail(error) { queue.push({ error }); wake(); },
            };
            signal.addEventListener('abort', () => stream.fail(new Error('aborted')));
            streams.push(stream);
            for (;;) {
                while (!queue.length) await new Promise(resolve => { wake = resolve; });
                const item = queue.shift();
                if (item.end) return;
                if (item.error) throw item.error;
                yield item.frame;
            }
        },
    };
}

function harness(t, { service, client = fakeClient() } = {}) {
    const handlers = new Map();
    const sent = [];
    const warnings = [];
    const failures = [];
    let destroyed = false;
    const contents = { send: (channel, payload) => sent.push([channel, payload]), isDestroyed: () => destroyed };
    const current = service === undefined
        ? { client, lifecycle: { handshake: { port: 4321, viewToken: 'view-token' }, start: async () => true } }
        : service;
    const host = createChatCoreHost({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getService: () => current,
        getWindow: () => ({ webContents: contents }),
        logger: { warn: (...args) => warnings.push(args), error: (...args) => failures.push(args) },
    });
    t.after(() => host.stop());
    const invoke = async (channel, ...args) => handlers.get(channel)({ sender: contents }, ...args);
    const open = async () => {
        await until(() => client.streams.length, '事件流建立');
        return client.streams.at(-1);
    };
    return { host, client, handlers, sent, warnings, failures, invoke, open, destroy: () => { destroyed = true; } };
}

test('prepare 转给主窗口并记为等待中；窗口可再次取到', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ reset: true, prepare: [{ id: 'r1', topic: { topicId: 't' } }, { id: 'r2' }] });
    await until(() => h.sent.length === 2);
    assert.deepEqual(h.sent.map(([channel, request]) => [channel, request.id]), [['chat-core:prepare', 'r1'], ['chat-core:prepare', 'r2']]);
    assert.equal(h.host.isWaiting('r1'), true);
    assert.deepEqual((await h.invoke('chat-core:waiting')).map(request => request.id), ['r1', 'r2']);
});

test('回复离开 waiting 或事件流重置时清掉等待项', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] });
    await until(() => h.host.isWaiting('r3'));
    stream.send({ turns: [{ id: 'r1', phase: 'streaming' }, { id: 'r2', phase: 'waiting' }, { id: 'r3' }] });
    await until(() => !h.host.isWaiting('r1'));
    assert.equal(h.host.isWaiting('r2'), true);
    assert.equal(h.host.isWaiting('r3'), true, '没有状态变化的帧不清');
    stream.send({ turns: [{ id: 'r2', phase: 'failed' }] });
    await until(() => !h.host.isWaiting('r2'));
    stream.send({ reset: true, prepare: [{ id: 'r4' }] });
    await until(() => h.host.isWaiting('r4'));
    assert.equal(h.host.isWaiting('r3'), false);
});

test('窗口已销毁时仍记录等待项，监听者出错不影响事件流', async t => {
    const h = harness(t);
    const stream = await h.open();
    const seen = [];
    h.host.onFrame(() => { throw new Error('坏监听'); });
    const stop = h.host.onFrame(frame => seen.push(frame));
    h.destroy();
    stream.send({ prepare: [{ id: 'r1' }] });
    await until(() => seen.length === 1);
    assert.equal(h.sent.length, 0);
    assert.equal(h.host.isWaiting('r1'), true);
    assert.equal(h.failures.length, 1);
    stop();
    stream.send({});
    await until(() => h.failures.length === 2);
    assert.equal(seen.length, 1);
});

test('prepared 与组装失败都经核心答复，并结束等待', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [{ id: 'r1' }, { id: 'r2' }] });
    await until(() => h.host.isWaiting('r2'));
    assert.deepEqual(await h.host.prepared({ id: 'r1', request: {} }), { success: true, ok: true });
    await h.invoke('chat-core:prepare-failed', { topicId: 't' }, 'r2', '');
    assert.deepEqual(h.client.commands, [
        ['prepared', { id: 'r1', request: {} }],
        ['prepared', { topic: { topicId: 't' }, id: 'r2', error: '请求组装失败' }],
    ]);
    assert.deepEqual(await h.invoke('chat-core:waiting'), []);
});

test('只放行主窗口', async t => {
    const h = harness(t);
    await h.open();
    const stranger = { sender: {} };
    // 命令与视图另放行语音、划词窗口（见 chat-core-host-aux.test.js），别的窗口一律拒绝。
    for (const channel of ['chat-core:command', 'chat-core:view']) {
        assert.deepEqual(await h.handlers.get(channel)(stranger, 'submit', {}), { success: false, error: '仅聊天窗口可用' }, channel);
    }
    for (const channel of ['chat-core:prepare-failed', 'chat-core:preparing', 'chat-core:waiting']) {
        assert.deepEqual(await h.handlers.get(channel)(stranger, 'submit', {}), { success: false, error: '仅主窗口可用' }, channel);
    }
    assert.equal(h.client.commands.length, 0);
});

test('只接受固定的命令；prepared 不向窗口开放', async t => {
    const h = harness(t);
    for (const name of ['submit', 'stop', 'withdraw', 'resume', 'confirm-returned']) {
        assert.equal((await h.invoke('chat-core:command', name, { name })).success, true, name);
    }
    for (const name of ['prepared', 'host', '../submit', undefined]) {
        assert.deepEqual(await h.invoke('chat-core:command', name, {}), { success: false, error: '未知命令' });
    }
    assert.equal(h.client.commands.length, 5);
});

test('命令失败带回原因和代码', async t => {
    const h = harness(t);
    h.client.reply = async () => { throw Object.assign(new Error('话题正忙'), { code: 'BUSY' }); };
    assert.deepEqual(await h.invoke('chat-core:command', 'submit', {}), { success: false, error: '话题正忙', code: 'BUSY' });
});

test('视图地址只给只读令牌', async t => {
    const h = harness(t);
    assert.deepEqual(await h.invoke('chat-core:view'), { success: true, url: 'http://127.0.0.1:4321/v1/chat/view', token: 'view-token' });
});

test('核心未启动：命令和视图明确失败，事件流静默重试', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let starts = 0;
    const h = harness(t, { service: { client: null, lifecycle: { start: async () => { starts += 1; throw new Error('无二进制'); } } } });
    await settle();
    assert.deepEqual(await h.invoke('chat-core:command', 'stop', {}), { success: false, error: '聊天核心未启动', code: 'CORE_UNAVAILABLE' });
    assert.deepEqual(await h.invoke('chat-core:view'), { success: false, error: '聊天核心未启动' });
    const before = starts;
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(starts, before + 1);
    assert.equal(h.warnings.length, 0);
});

test('事件流出错或结束后隔一秒重连，停止后不再重连', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    (await h.open()).fail(new Error('断了'));
    await settle();
    assert.equal(h.warnings.length, 1);
    t.mock.timers.tick(999);
    await settle();
    assert.equal(h.client.streams.length, 1);
    t.mock.timers.tick(1);
    await until(() => h.client.streams.length === 2);
    h.client.streams[1].end();
    await settle();
    t.mock.timers.tick(1000);
    await until(() => h.client.streams.length === 3);
    h.host.stop();
    assert.equal(h.client.streams[2].signal.aborted, true);
    await settle();
    t.mock.timers.tick(5000);
    await settle();
    assert.equal(h.client.streams.length, 3);
    assert.equal(h.warnings.length, 1);
});

test('核心不再保留的回复（gone）清掉它的等待项', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [{ id: 'r1' }, { id: 'r2' }] });
    await until(() => h.host.isWaiting('r2'));
    stream.send({ turns: [{ id: 'r1', gone: true }] });
    await until(() => !h.host.isWaiting('r1'));
    assert.equal(h.host.isWaiting('r2'), true);
    assert.deepEqual((await h.invoke('chat-core:waiting')).map(request => request.id), ['r2']);
});

test('提交带的 options 原样交给核心，prepare 带回的原样交给主窗口', async t => {
    const h = harness(t);
    const stream = await h.open();
    const options = { model: 'm-2', systemPromptAppend: '口语一点' };
    const body = { topic: { ownerType: 'agent', ownerId: 'a', topicId: 't' }, message: { id: 'u1', role: 'user' }, options };
    assert.equal((await h.invoke('chat-core:command', 'submit', body)).success, true);
    assert.deepEqual(h.client.commands.at(-1), ['submit', body]);
    stream.send({ prepare: [{ id: 'r1', topic: body.topic, options, replaces: ['a1'] }] });
    await until(() => h.sent.length === 1);
    assert.deepEqual(h.sent[0], ['chat-core:prepare', { id: 'r1', topic: body.topic, options, replaces: ['a1'] }]);
});

test('丢弃话题只在主进程可用', async t => {
    const h = harness(t);
    await h.open();
    const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
    assert.equal((await h.invoke('chat-core:command', 'discard', { topic })).success, false);
    assert.equal(h.client.commands.length, 0);
    assert.equal((await h.host.discard(topic)).success, true);
    assert.deepEqual(h.client.commands, [['discard', { topic }]]);
});
