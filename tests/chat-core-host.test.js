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

function harness(t, { service, client = fakeClient(), hooks } = {}) {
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
        hooks,
        logger: { warn: (...args) => warnings.push(args), error: (...args) => failures.push(args) },
    });
    t.after(() => host.stop());
    const invoke = async (channel, ...args) => handlers.get(channel)({ sender: contents }, ...args);
    // 主进程手里还在等窗口答复的 prepare（窗口刷新后就是照这份接着做）。
    const waitingIds = async () => (await invoke('chat-core:waiting')).map(request => request.id);
    const untilWaiting = async (id, expected = true) => {
        for (let i = 0; i < 500; i++) {
            if ((await waitingIds()).includes(id) === expected) return;
            await tick();
        }
        assert.fail(`等不到：${id} ${expected ? '进入' : '离开'}等待`);
    };
    const open = async () => {
        await until(() => client.streams.length, '事件流建立');
        return client.streams.at(-1);
    };
    return { host, client, handlers, sent, warnings, failures, invoke, open, waitingIds, untilWaiting, destroy: () => { destroyed = true; } };
}

const agentTopic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
const compact = (id, extra = {}) => ({ topic: agentTopic, id, kind: 'compact', through: null, replaces: [], ...extra });

test('压缩请求转给主窗口并记为等待中；窗口可再次取到', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ reset: true, prepare: [compact('r1', { through: 'u3', replaces: ['a1'] }), compact('r2')] });
    await until(() => h.sent.length === 2);
    assert.deepEqual(h.sent, [
        ['chat-core:prepare', compact('r1', { through: 'u3', replaces: ['a1'] })],
        ['chat-core:prepare', compact('r2')],
    ]);
    assert.deepEqual(await h.waitingIds(), ['r1', 'r2']);
    assert.equal(h.client.commands.length, 0);
});

test('群话题的 prepare 在主进程答复，不转给窗口，也不算窗口的等待项', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [{ id: 'g1', topic: { ownerType: 'group', ownerId: 'g', topicId: 't' } }, compact('r1')] });
    await h.untilWaiting('r1');
    assert.deepEqual(h.sent.map(([channel, request]) => [channel, request.id]), [['chat-core:prepare', 'r1']]);
    assert.deepEqual(await h.waitingIds(), ['r1']);
});

test('回复离开 waiting 或事件流重置时清掉等待项', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [compact('r1'), compact('r2'), compact('r3')] });
    await h.untilWaiting('r3');
    stream.send({ turns: [{ id: 'r1', phase: 'streaming' }, { id: 'r2', phase: 'waiting' }, { id: 'r3' }] });
    await h.untilWaiting('r1', false);
    assert.deepEqual(await h.waitingIds(), ['r2', 'r3'], '没有状态变化的帧不清');
    stream.send({ turns: [{ id: 'r2', phase: 'failed' }] });
    await h.untilWaiting('r2', false);
    stream.send({ reset: true, prepare: [compact('r4')] });
    await h.untilWaiting('r4');
    assert.deepEqual(await h.waitingIds(), ['r4']);
});

test('要压缩却没有可用的窗口：当场把原因答复核心，不留等待项', async t => {
    const h = harness(t);
    const stream = await h.open();
    const seen = [];
    h.host.onFrame(frame => seen.push(frame));
    h.destroy();
    stream.send({ prepare: [compact('r1'), { id: 'g1' }] });
    await until(() => h.client.commands.length === 1);
    assert.deepEqual(h.client.commands, [['prepared', { topic: agentTopic, id: 'r1', error: '上下文需要先压缩，但没有可用的窗口' }]]);
    assert.equal(h.sent.length, 0);
    assert.equal(seen.length, 1);
    // 不是压缩的 prepare 不归这里答复，照旧留着等窗口。
    assert.deepEqual(await h.waitingIds(), ['g1']);
});

test('监听者出错不影响事件流', async t => {
    const h = harness(t);
    const stream = await h.open();
    const seen = [];
    h.host.onFrame(() => { throw new Error('坏监听'); });
    const stop = h.host.onFrame(frame => seen.push(frame));
    stream.send({ prepare: [compact('r1')] });
    await until(() => seen.length === 1);
    assert.deepEqual(await h.waitingIds(), ['r1']);
    assert.equal(h.failures.length, 1);
    stop();
    stream.send({});
    await until(() => h.failures.length === 2);
    assert.equal(seen.length, 1);
});

test('压缩完成与失败都经核心答复，并结束等待', async t => {
    const h = harness(t);
    const stream = await h.open();
    stream.send({ prepare: [compact('r1'), compact('r2')] });
    await h.untilWaiting('r2');
    assert.deepEqual(await h.invoke('chat-core:compacted', agentTopic, 'r1'), { success: true, ok: true });
    await h.invoke('chat-core:prepare-failed', agentTopic, 'r2', '');
    assert.deepEqual(h.client.commands, [
        ['prepared', { topic: agentTopic, id: 'r1', compacted: true }],
        ['prepared', { topic: agentTopic, id: 'r2', error: '请求组装失败' }],
    ]);
    assert.deepEqual(await h.invoke('chat-core:waiting'), []);
});

test('请求发出的事实（sent）交给附带功能：挂钩得知请求开始，内容随后转出', async t => {
    const { createHostHooks } = require('../modules/hostHooks');
    const hooks = createHostHooks();
    const starts = [], payloads = [];
    hooks.on('chat:request-start', (...args) => starts.push(args));
    hooks.on('chat:stream-payload', payload => payloads.push(payload));
    const h = harness(t, { hooks });
    const finished = [];
    h.host.onFinished(payload => finished.push(payload));
    const stream = await h.open();
    const body = { messages: [{ role: 'user', content: '在吗' }], stream: true };
    stream.send({ turns: [{ id: 'r1', topic: agentTopic, phase: 'streaming', sent: { name: '甲', body }, append: [{ part: 0, text: '在' }] }] });
    await until(() => payloads.length === 1);
    assert.deepEqual(starts, [['r1', { agentId: 'a', topicId: 't', itemType: 'agent', agentName: '甲', coreReply: 'r1' }]]);
    assert.equal(payloads[0].chunk.choices[0].delta.content, '在');
    stream.send({ turns: [{ id: 'r1', phase: 'completed' }] });
    // 结束之后的事交给订阅方（chatReplyFinish），主进程端自己不往窗口发。
    await until(() => finished.length === 1);
    assert.deepEqual([finished[0].id, finished[0].phase], ['r1', 'completed']);
    assert.deepEqual(h.sent, []);
    assert.equal(starts.length, 1);
});

test('只放行主窗口', async t => {
    const h = harness(t);
    await h.open();
    const stranger = { sender: {} };
    // 命令与视图另放行语音、划词窗口（见 chat-core-host-aux.test.js），别的窗口一律拒绝。
    for (const channel of ['chat-core:command', 'chat-core:view']) {
        assert.deepEqual(await h.handlers.get(channel)(stranger, 'submit', {}), { success: false, error: '仅聊天窗口可用' }, channel);
    }
    for (const channel of ['chat-core:prepare-failed', 'chat-core:compacted', 'chat-core:waiting']) {
        assert.deepEqual(await h.handlers.get(channel)(stranger, 'submit', {}), { success: false, error: '仅主窗口可用' }, channel);
    }
    assert.equal(h.client.commands.length, 0);
});

test('只接受固定的命令；prepared 不向窗口开放', async t => {
    const h = harness(t);
    for (const name of ['submit', 'stop', 'withdraw', 'resume', 'confirm-returned']) {
        assert.equal((await h.invoke('chat-core:command', name, { name })).success, true, name);
    }
    for (const name of ['prepared', 'preparing', 'host', '../submit', undefined]) {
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
    stream.send({ prepare: [compact('r1'), compact('r2')] });
    await h.untilWaiting('r2');
    stream.send({ turns: [{ id: 'r1', gone: true }] });
    await h.untilWaiting('r1', false);
    assert.deepEqual(await h.waitingIds(), ['r2']);
});

test('提交带的 options 原样交给核心', async t => {
    const h = harness(t);
    await h.open();
    const options = { model: 'm-2', systemPromptAppend: '口语一点' };
    const body = { topic: agentTopic, message: { id: 'u1', role: 'user' }, options };
    assert.equal((await h.invoke('chat-core:command', 'submit', body)).success, true);
    const sent = h.client.commands.at(-1)[1];
    assert.deepEqual(h.client.commands.at(-1), ['submit', { ...body, receipt: sent.receipt }]);
    assert.match(sent.receipt.key, /^host:/);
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

test('助手名下有回复在进行或排队马上开始时算忙；正在收尾的那条、停着的排队、群话题都不算', async t => {
    const h = harness(t);
    const stream = await h.open();
    const other = { ownerType: 'agent', ownerId: 'a', topicId: 't2' };
    const group = { ownerType: 'group', ownerId: 'a', topicId: 'g' };
    stream.send({ reset: true, activity: [
        { id: 'r1', topic: agentTopic, phase: 'streaming' },
        { id: 'g1', topic: group, speaker: 'b', phase: 'waiting' },
    ] });
    await until(() => h.host.hasActiveWork(), '活动名单到达');
    assert.equal(h.host.isAgentReplying('a'), true);
    assert.equal(h.host.isAgentReplying('A'), true);
    assert.equal(h.host.isAgentReplying('a', { except: 'r1' }), false); // 群话题与助手同名也不算
    assert.equal(h.host.isAgentReplying('b'), false); // 群里发言的成员不算单聊
    assert.deepEqual(h.host.activity().map(({ ageMs, ...task }) => task), [
        { requestId: 'r1', operation: 'chat:reply', state: 'streaming', ownerType: 'agent', ownerId: 'a', topicId: 't' },
        { requestId: 'g1', operation: 'chat:reply', state: 'waiting', ownerType: 'group', ownerId: 'a', topicId: 'g', speaker: 'b' },
    ]);

    // 另一个话题有排队：没停着的马上开始，算忙；停着等用户处理的不算
    stream.send({ queues: [{ topic: other, queue: [{ id: 'e1' }], returned: [], paused: null }] });
    await until(() => h.host.isAgentReplying('a', { except: 'r1' }), '排队到达');
    stream.send({ queues: [{ topic: other, queue: [{ id: 'e1' }], returned: [], paused: 'stopped' }] });
    await until(() => !h.host.isAgentReplying('a', { except: 'r1' }), '排队停住');
    assert.equal(h.host.isBusy({ itemId: 'a', topicId: 't2' }), true);

    // 回复结束：名单里没有了
    stream.send({ activity: [] });
    await until(() => !h.host.hasActiveWork(), '活动名单清空');
    assert.equal(h.host.isAgentReplying('a'), false);
    assert.deepEqual(h.host.activity(), []);

    // 事件流重置：之前记下的排队不再作数
    stream.send({ queues: [{ topic: other, queue: [{ id: 'e1' }], returned: [], paused: null }] });
    await until(() => h.host.isAgentReplying('a'), '排队恢复');
    stream.send({ reset: true });
    await until(() => !h.host.isAgentReplying('a'), '重置');
});

// 提交没等到答复时，核心可能已经收下（话题被占住时它会等上 30 秒再照发）：不能就此说“失败”。
const lost = code => Object.assign(new Error(code === 'TIMEOUT' ? 'VCP-CDS request timed out.' : 'Unable to connect to VCP-CDS.'), { code });
function submitHarness(t, answers, options = {}) {
    const client = fakeClient();
    client.reply = async (name, body) => {
        const answer = answers.shift();
        if (!answer) throw new Error('多问了一次');
        return answer(body);
    };
    const handlers = new Map();
    const contents = { send() {}, isDestroyed: () => false };
    const host = createChatCoreHost({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getService: () => ({ client, lifecycle: { handshake: { port: 1, viewToken: 'v' }, start: async () => true } }),
        getWindow: () => ({ webContents: contents }),
        logger: { warn() {}, error() {} },
        submitRetryMs: [1, 1, 1],
        ...options,
    });
    t.after(() => host.stop());
    return { host, client };
}

test('提交超时：带着同一份回执再问，核心说已经收下（replayed）就是成功，不报失败', async t => {
    const h = submitHarness(t, [
        () => { throw lost('TIMEOUT'); },
        () => { throw lost('UNAVAILABLE'); },
        () => ({ ok: true, id: 'q1', message_id: 'u1', replayed: true, queued: true }),
    ]);
    const body = { topic: agentTopic, message: { id: 'u1', role: 'user', content: '在吗' }, trigger: 'reply' };
    const result = await h.host.command('submit', body);
    assert.deepEqual(result, { success: true, ok: true, id: 'q1', message_id: 'u1', replayed: true, queued: true });
    const receipts = h.client.commands.map(([, sent]) => sent.receipt);
    assert.equal(receipts.length, 3);
    assert.deepEqual(receipts[1], receipts[0]);
    assert.deepEqual(receipts[2], receipts[0]);
    assert.ok(receipts[0].key && receipts[0].fingerprint);
});

test('提交超时后核心明确拒绝才算失败；调用方自带的回执原样使用；始终问不到的如实说不确定', async t => {
    const mine = { key: 'dispatch:1', fingerprint: 'f' };
    const refused = submitHarness(t, [
        () => { throw lost('TIMEOUT'); },
        () => { throw Object.assign(new Error('话题已删除'), { code: 'NOT_FOUND' }); },
    ]);
    assert.deepEqual(await refused.host.command('submit', { topic: agentTopic, trigger: 'reply', receipt: mine }),
        { success: false, error: '话题已删除', code: 'NOT_FOUND' });
    assert.deepEqual(refused.client.commands.map(([, sent]) => sent.receipt), [mine, mine]);

    const silent = submitHarness(t, [1, 2, 3, 4].map(() => () => { throw lost('TIMEOUT'); }));
    const unknown = await silent.host.command('submit', { topic: agentTopic, trigger: 'reply' });
    assert.equal(unknown.success, false);
    assert.equal(unknown.code, 'SUBMIT_UNCONFIRMED');
    assert.equal(unknown.unconfirmed, true);
    assert.match(unknown.error, /尚不确定/);
    assert.equal(silent.client.commands.length, 4);
    // 答复里带着这次用的回执：草稿放回输入框后，用户原样重发时带上它，核心已经收下的原样答复，不多出一条
    assert.deepEqual(unknown.receipt, silent.client.commands[0][1].receipt);
    assert.ok(unknown.receipt.key && unknown.receipt.fingerprint);
    const resent = submitHarness(t, [body => ({ ok: true, id: 'q1', message_id: 'u1', replayed: true, queued: false, sawReceipt: body.receipt })]);
    const again = await resent.host.command('submit', { topic: agentTopic, message: { id: 'u1', role: 'user', content: '在吗' }, trigger: 'reply', receipt: unknown.receipt });
    assert.equal(again.replayed, true);
    assert.deepEqual(again.sawReceipt, unknown.receipt, '重发带着同一份回执到达核心');

    // 一上来就被明确拒绝的不重试
    const direct = submitHarness(t, [() => { throw Object.assign(new Error('话题正忙'), { code: 'CONFLICT' }); }]);
    assert.deepEqual(await direct.host.command('submit', { topic: agentTopic }), { success: false, error: '话题正忙', code: 'CONFLICT' });
    assert.equal(direct.client.commands.length, 1);
});

test('会在占住的话题上等着的命令（submit、import、history）等得比核心的 30 秒久；其余仍是 15 秒', async t => {
    const { ChatDataServiceClient } = require('../modules/services/chatDataService/client.js');
    const client = new ChatDataServiceClient({ port: 1, authToken: 'x' });
    const asked = [];
    client.request = async (method, pathname, body, options = {}) => { asked.push([pathname, options.timeoutMs ?? client.timeoutMs]); return {}; };
    for (const name of ['submit', 'import', 'history', 'stop', 'waiting']) await client.chat(name, {});
    assert.deepEqual(asked, [
        ['/v1/chat/submit', 45000], ['/v1/chat/import', 45000], ['/v1/chat/history', 45000],
        ['/v1/chat/stop', 15000], ['/v1/chat/waiting', 15000],
    ]);
});
