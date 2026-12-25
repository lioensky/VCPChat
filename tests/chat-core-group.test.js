'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');
const { createChatCoreGroup } = require('../modules/services/chatCoreGroup.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 500; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

const G = { ownerType: 'group', ownerId: 'g1', topicId: 't1' };
const TRANSPORT = { url: 'http://vcp/v1/chat/completions', interruptUrl: 'http://vcp/v1/interrupt', apiKey: 'key' };
const AUTHOR = { agentId: 'a2', avatarUrl: 'file:///a2.png', avatarColor: 'rgb(1,2,3)', model: 'm', modelSource: 'agent' };

/** 假的核心：一条可推帧的事件流，命令全部记下。 */
function fakeClient() {
    const commands = [];
    let stream = null;
    return {
        commands,
        get stream() { return stream; },
        reply: async () => ({ ok: true }),
        async chat(name, body) {
            commands.push([name, body]);
            return this.reply(name, body);
        },
        async *chatHostFrames({ signal }) {
            const queue = [];
            let wake = () => {};
            stream = { send(frame) { queue.push(frame); wake(); } };
            signal.addEventListener('abort', () => { queue.push(null); wake(); });
            for (;;) {
                while (!queue.length) await new Promise(resolve => { wake = resolve; });
                const frame = queue.shift();
                if (!frame) return;
                yield frame;
            }
        },
    };
}

async function harness(t, deps = {}) {
    const client = fakeClient();
    const sent = [];
    const hooked = [];
    const calls = [];
    const summarized = [];
    const warnings = [];
    const host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client, lifecycle: { handshake: {}, start: async () => true } }),
        getWindow: () => ({ webContents: { send: (channel, payload) => sent.push([channel, payload]), isDestroyed: () => false } }),
        hooks: { emit: (...args) => hooked.push(args) },
        logger: { warn() {}, error: (...args) => warnings.push(args) },
    });
    const group = createChatCoreGroup({
        core: host,
        loadAgent: async id => (id === 'gone' ? { error: 'missing' } : { id, name: id.toUpperCase() }),
        groupChat: { getAgentGroupConfig: async id => ({ id, members: ['a1', 'gone', 'a2'], mode: 'jev', agentDataPath: 'unused' }) },
        readHistory: async () => [{ id: 'msg_1', role: 'user', content: '大家好' }, { id: 'msg_2', role: 'assistant', agentId: 'a1', content: '好' }],
        buildRequest: async request => ({
            transport: TRANSPORT, name: 'Nova', author: AUTHOR,
            body: { messages: [{ role: 'user', content: 'hi' }], model: 'm', temperature: 0.7, stream: true, max_tokens: 100, requestId: request.replyId },
        }),
        beginCall: args => {
            const call = { args, chunks: [], finished: null, chunk(chunk) { this.chunks.push(chunk); }, finish(result = {}) { this.finished = result; } };
            calls.push(call);
            return call;
        },
        summarize: async (groupId, topicId) => { summarized.push(`${groupId}/${topicId}`); },
        logger: { warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args), log() {} },
        ...deps,
    });
    t.after(() => { group.stop(); host.stop(); });
    await until(() => client.stream, '事件流建立');
    const prepared = () => client.commands.filter(([name]) => name === 'prepared').map(([, body]) => body);
    return { client, host, group, sent, hooked, calls, summarized, warnings, prepared, send: frame => client.stream.send(frame) };
}

const replyPrepare = (extra = {}) => ({
    kind: 'reply', topic: G, id: 'reply_ab12', speaker: 'a2', round: 'round_x', answers: 'msg_1',
    invited: false, automatic: false, continuation: false, compress: false, prompt: null, ...extra,
});
const planPrepare = (extra = {}) => ({
    kind: 'plan', topic: G, id: 'plan_cd34', round: 'round_x', answers: 'msg_1', autonomous: 2,
    forceContinue: false, spoken: { a1: 1, a2: 1 }, invited: [], ...extra,
});
const round = (extra = {}) => ({ id: 'round_x', mode: 'sequential', speaking: 'a2', plan: [], deciding: false, closing: false, ...extra });

test('群话题的发言请求在主进程组装并答复，不转给窗口', async t => {
    const built = [];
    const h = await harness(t, {
        buildRequest: async request => {
            built.push(request);
            return { transport: TRANSPORT, name: 'Nova', author: AUTHOR, body: { messages: [], model: 'm', stream: true, requestId: request.replyId } };
        },
    });
    h.send({ prepare: [replyPrepare(), { id: 'r_agent', topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 't' } }] });
    await until(() => h.prepared().length === 1, '答复发出');
    assert.deepEqual(built, [{ groupId: 'g1', topicId: 't1', agentId: 'a2', replyId: 'reply_ab12', answers: 'msg_1' }]);
    assert.deepEqual(h.prepared()[0], {
        topic: G, id: 'reply_ab12',
        request: { transport: TRANSPORT, body: { messages: [], model: 'm', stream: true, requestId: 'reply_ab12' }, name: 'Nova', author: AUTHOR },
    });
    // 单聊的仍转给窗口，群聊的不转、也不算窗口要答复的等待项。
    assert.deepEqual(h.sent.filter(([channel]) => channel === 'chat-core:prepare').map(([, request]) => request.id), ['r_agent']);
    assert.equal(h.host.isWaiting('reply_ab12'), false);
    assert.deepEqual(h.group.building(), []);
});

test('投递方给的邀请指令随请求带给组装；没有触发消息时不带 answers', async t => {
    const built = [];
    const h = await harness(t, {
        buildRequest: async request => { built.push(request); return { transport: TRANSPORT, name: 'Nova', author: AUTHOR, body: { messages: [] } }; },
    });
    h.send({ prepare: [replyPrepare({ answers: null, prompt: '请 {{VCPChatAgentName}} 出牌', invited: true })] });
    await until(() => h.prepared().length === 1);
    assert.deepEqual(built, [{ groupId: 'g1', topicId: 't1', agentId: 'a2', replyId: 'reply_ab12', invitePrompt: '请 {{VCPChatAgentName}} 出牌' }]);
});

test('组装失败答复 error，话题因此暂停并写明原因', async t => {
    const h = await harness(t, { buildRequest: async () => { throw new Error('Agent Nova (a2) 无法响应：当前成员未配置模型。'); } });
    h.send({ prepare: [replyPrepare(), replyPrepare({ id: 'reply_none', speaker: null }), { topic: G, id: 'x1', kind: 'other' }] });
    await until(() => h.prepared().length === 3);
    assert.deepEqual(h.prepared().map(answer => [answer.id, answer.error, 'request' in answer]).sort((a, b) => a[0].localeCompare(b[0])), [
        ['reply_ab12', 'Agent Nova (a2) 无法响应：当前成员未配置模型。', false],
        ['reply_none', '群聊发言请求没有指明成员', false],
        ['x1', '未知的请求类型：other', false],
    ]);
    assert.equal(h.calls.length, 0, '没发出的请求不记调用');
});

test('调用轨迹照事件流记录；挂钩功能不收群聊的流', async t => {
    const h = await harness(t);
    h.send({ turns: [{ id: 'reply_ab12', topic: G, speaker: 'a2', phase: 'waiting' }], prepare: [replyPrepare()] });
    await until(() => h.prepared().length === 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].args, {
        sessionKey: 'g1__t1', requestId: 'reply_ab12',
        source: { kind: 'group', agentId: 'a2', agentName: 'Nova', groupId: 'g1', topicId: 't1' },
        model: 'm', params: { temperature: 0.7, max_tokens: 100, stream: true },
        messages: [{ role: 'user', content: 'hi' }],
    });
    h.send({ turns: [{ id: 'reply_ab12', phase: 'streaming', append: [{ part: 0, text: '你好' }] }] });
    h.send({ turns: [{ id: 'reply_ab12', phase: 'completed', settled: { message: { id: 'reply_ab12', role: 'assistant', content: '你好' }, finishReason: 'stop' } }] });
    await until(() => h.calls[0].finished);
    assert.deepEqual(h.calls[0].chunks[0], { choices: [{ delta: { content: '你好' } }] });
    assert.deepEqual(h.calls[0].finished, {});
    assert.equal(h.hooked.length, 0);
    // 窗口照常得到结局（J3 用）。
    assert.deepEqual(h.sent.filter(([channel]) => channel === 'chat-core:finished').map(([, payload]) => [payload.id, payload.topic, payload.phase]),
        [['reply_ab12', G, 'completed']]);
});

test('核心不接受答复时收掉已开始的调用记录', async t => {
    const h = await harness(t);
    h.client.reply = async name => { if (name === 'prepared') throw Object.assign(new Error('答复已过期'), { code: 'CONFLICT' }); return { ok: true }; };
    h.send({ prepare: [replyPrepare()] });
    await until(() => h.calls[0]?.finished);
    assert.equal(h.calls[0].finished.error.message, '答复已过期');
});

test('重连后再次给出的请求不重复组装；回复先结束的不再答复', async t => {
    let release;
    let builds = 0;
    const h = await harness(t, {
        buildRequest: () => new Promise(resolve => {
            builds += 1;
            release = () => resolve({ transport: TRANSPORT, name: 'Nova', author: AUTHOR, body: { messages: [] } });
        }),
    });
    h.send({ turns: [{ id: 'reply_ab12', topic: G, speaker: 'a2', phase: 'waiting' }], prepare: [replyPrepare()] });
    await until(() => builds === 1);
    h.send({ reset: true, turns: [{ id: 'reply_ab12', topic: G, speaker: 'a2', phase: 'waiting' }], prepare: [replyPrepare()] });
    await settle();
    assert.equal(builds, 1);
    assert.deepEqual(h.group.building(), ['reply_ab12']);
    // 用户在组装期间停止了这条回复。
    h.send({ turns: [{ id: 'reply_ab12', phase: 'cancelled' }] });
    await until(() => h.group.building().length === 0);
    release();
    await settle();
    assert.equal(h.prepared().length, 0);
    assert.deepEqual(h.calls.map(call => call.finished), [{ aborted: true }], '已结束的回复不留下悬着的调用记录');
});

test('JEV 裁决：给出下一批发言者，或收场', async t => {
    const asked = [];
    let decision = { shouldStop: false, stopReason: null, selectedAgentIds: ['a2', 'a1'] };
    const h = await harness(t, { decide: async (...args) => { asked.push(args); return decision; } });
    h.send({ prepare: [planPrepare()] });
    await until(() => h.prepared().length === 1);
    assert.deepEqual(h.prepared()[0], { topic: G, id: 'plan_cd34', plan: { speakers: ['a2', 'a1'], stop: null } });
    const [members, history, config, runtime, options] = asked[0];
    assert.deepEqual(members, [{ id: 'a1', name: 'A1' }, { id: 'a2', name: 'A2' }], '读不到配置的成员不参加');
    assert.equal(history.length, 2);
    assert.equal(config.id, 'g1');
    assert.deepEqual(runtime, {
        trigger: 'user_message', autonomousRound: 3, forceContinue: false, latestUserMessageId: 'msg_1',
        speechCounts: { a1: 1, a2: 1 }, manuallyQueuedAgentIds: [],
    });
    assert.equal(options.signal.aborted, false);

    decision = { shouldStop: true, stopReason: 'end_option_selected', selectedAgentIds: [] };
    h.send({ prepare: [planPrepare({ id: 'plan_2', answers: null, forceContinue: true, autonomous: 0, invited: ['a1'] })] });
    await until(() => h.prepared().length === 2);
    assert.deepEqual(h.prepared()[1], { topic: G, id: 'plan_2', plan: { speakers: [], stop: 'end_option_selected' } });
    assert.deepEqual([asked[1][3].trigger, asked[1][3].autonomousRound, asked[1][3].forceContinue, asked[1][3].manuallyQueuedAgentIds],
        ['continue', 1, true, ['a1']]);
    assert.equal(h.calls.length, 0);
});

test('JEV 裁决失败答复 error；裁决作废时不再等裁判也不答复', async t => {
    let mode = 'fail';
    const signals = [];
    const h = await harness(t, {
        decide: (_members, _history, _config, _runtime, { signal }) => {
            signals.push(signal);
            if (mode === 'fail') return Promise.reject(Object.assign(new Error('Jev 服务未启用，请先在全局设置的“Jev 服务”面板中启用。'), { code: 'JEV_DISABLED' }));
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
        },
    });
    h.send({ prepare: [planPrepare()] });
    await until(() => h.prepared().length === 1);
    assert.deepEqual(h.prepared()[0], { topic: G, id: 'plan_cd34', error: 'Jev 服务未启用，请先在全局设置的“Jev 服务”面板中启用。' });

    mode = 'hang';
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: round({ mode: 'jev', speaking: null, deciding: true }) }], prepare: [planPrepare({ id: 'plan_3' })] });
    await until(() => signals.length === 2);
    assert.equal(signals[1].aborted, false);
    // 等裁决期间有消息入场：核心清掉 deciding，随后会另发一次请求。
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: round({ mode: 'jev', speaking: null, deciding: false }) }] });
    await until(() => signals[1].aborted);
    await settle();
    assert.equal(h.prepared().length, 1);
    assert.deepEqual(h.group.building(), []);
});

test('退出前要问的工作：进行中的一轮算，停着等用户处理的不算', async t => {
    const h = await harness(t);
    const active = async expected => until(() => h.group.hasActiveRound() === expected, `hasActiveRound=${expected}`);
    assert.equal(h.group.hasActiveRound(), false);
    // 两位成员之间：没有回复在流，这一轮还在
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: round({ speaking: null, plan: ['a2'] }) }] });
    await active(true);
    assert.equal(h.host.hasActiveWork(), false);
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: '成员的请求没有组装成', round: round({ speaking: null, plan: ['a2'] }) }] });
    await active(false);
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: round({ mode: 'jev', speaking: null, deciding: true }) }] });
    await active(true);
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: null }] });
    await active(false);
});

test('一轮结束后自动命名；被停止的一轮不命名', async t => {
    const h = await harness(t);
    const queues = value => ({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: value }] });
    h.send(queues(null));
    await settle();
    assert.deepEqual(h.summarized, [], '本来就没有轮次');

    h.send(queues(round()));
    h.send({ turns: [{ id: 'r1', topic: G, speaker: 'a2', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r1', phase: 'completed' }] });
    await settle();
    assert.deepEqual(h.summarized, [], '顺序模式一轮没完不命名');
    assert.equal(h.host.isBusy({ itemId: 'g1', topicId: 't1' }), true, '两位成员之间话题仍算忙');
    h.send(queues(null));
    await until(() => h.summarized.length === 1);
    assert.deepEqual(h.summarized, ['g1/t1']);
    assert.equal(h.host.isBusy({ itemId: 'g1', topicId: 't1' }), false);

    // 停止当前回复并清空计划。
    h.send(queues(round({ id: 'round_y' })));
    h.send({ turns: [{ id: 'r2', topic: G, speaker: 'a2', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r2', phase: 'cancelled' }], ...queues(null) });
    // 只停后续：当前回复说完后收场。
    h.send(queues(round({ id: 'round_z' })));
    h.send(queues(round({ id: 'round_z', closing: true })));
    h.send(queues(null));
    await settle();
    assert.deepEqual(h.summarized, ['g1/t1']);

    // 只停一位、后面的人接着说完：照常命名。
    h.send(queues(round({ id: 'round_w' })));
    h.send({ turns: [{ id: 'r3', topic: G, speaker: 'a1', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r3', phase: 'cancelled' }, { id: 'r4', topic: G, speaker: 'a2', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r4', phase: 'completed' }], ...queues(null) });
    await until(() => h.summarized.length === 2);
});

test('JEV 群每位成员说完就看一次命名；重连后不见了的轮次算结束', async t => {
    const h = await harness(t);
    h.send({ queues: [{ topic: G, queue: [], returned: [], paused: null, round: round({ mode: 'jev' }) }], turns: [{ id: 'r1', topic: G, speaker: 'a2', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r1', phase: 'completed' }] });
    await until(() => h.summarized.length === 1);
    h.send({ turns: [{ id: 'r2', topic: G, speaker: 'a1', phase: 'waiting' }] });
    h.send({ turns: [{ id: 'r2', phase: 'failed', error: '上游 500' }] });
    await settle();
    assert.equal(h.summarized.length, 1, '失败的发言不触发');
    h.send({ reset: true, queues: [], turns: [] });
    await until(() => h.summarized.length === 2);
});
