'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatCoreEffects } = require('../modules/services/chatCoreEffects');
const { createChatCoreHost } = require('../modules/services/chatCoreHost');
const { createHostHooks } = require('../modules/hostHooks');

const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
// 核心发出请求那一刻给的事实；附带功能由它开始。
const body = { messages: [{ role: 'user', content: '在吗' }], model: 'm-1', stream: true, temperature: 0.7, requestId: 'r1' };
const sentFact = { name: '甲', body };
const contextOf = id => ({ agentId: 'a', topicId: 't', itemType: 'agent', agentName: '甲', coreReply: id });
const saved = { id: 'r1', role: 'assistant', content: '你好', finishReason: 'completed', contextUsage: { inputTokens: 7, outputTokens: 2 } };

function setup() {
    const hooks = createHostHooks();
    const payloads = [], sent = [], chunks = [], finishes = [], starts = [], begun = [], models = [], groupCalls = [];
    hooks.on('chat:stream-payload', payload => payloads.push(payload));
    hooks.on('chat:request-start', (...args) => starts.push(args));
    const effects = createChatCoreEffects({
        // 结束之后的事由订阅方（chatReplyFinish）做；这里按通道名记下，断言沿用“结束通知”的说法。
        hooks, onFinished: payload => sent.push(['chat-core:finished', payload]),
        beginCall: args => {
            begun.push(args);
            return { chunk: chunk => chunks.push(chunk), finish: result => finishes.push(result) };
        },
        beginGroup: args => {
            groupCalls.push(args);
            return { chunk: chunk => chunks.push(chunk), finish: result => finishes.push(result) };
        },
        recordModelUsage: async model => { models.push(model); },
    });
    return { effects, payloads, sent, chunks, finishes, starts, begun, models, groupCalls };
}
const delta = chunk => chunk.choices[0].delta;

test('正文、思考、工具调用转成上游分片，保存的消息早到也随结束通知带出', () => {
    const { effects, payloads, sent, chunks, finishes } = setup();
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    // sent 与头几段内容同一帧到：先开始，这几段也要转出去。
    effects.accept({ turns: [{ id: 'r1', phase: 'streaming', sent: sentFact, append: [
        { part: 0, reasoning: '想' }, { part: 1, text: '你' },
        { part: 2, calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    ] }] });
    effects.accept({ changes: [{ topic, upsert: saved, after: null }], turns: [{ id: 'r1', append: [{ part: 3, text: '好' }] }] });
    assert.equal(sent.length, 0);
    const pressure = { usage: { inputTokens: 9, outputTokens: 3 }, inputAudit: { items: [{ kind: 'system' }] } };
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', settled: { usage: { input: 9, output: 3 }, pressure, finishReason: 'stop' } }] });

    assert.deepEqual(delta(chunks[0]), { reasoning_content: '想' });
    assert.deepEqual(delta(chunks[1]), { content: '你' });
    assert.equal(delta(chunks[2]).tool_calls[0].index, 0);
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
    assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 9, completion_tokens: 3 });
    assert.deepEqual(finishes, [undefined]);
    assert.ok(payloads.every(payload => payload.messageId === 'r1'));
    assert.deepEqual(payloads[0].context, contextOf('r1'));
    assert.deepEqual(payloads.map(payload => payload.type), ['data', 'data', 'data', 'data', 'end']);
    assert.equal(payloads.at(-1).usage.inputTokens, 9);
    assert.deepEqual(sent, [['chat-core:finished', { id: 'r1', topic, phase: 'completed', error: null, message: saved, pressure }]]);
});

test('请求发出时：通知挂钩、记一次模型使用、开始调用记录；重连后再给的 sent 不重来', async () => {
    const { effects, starts, begun, models, chunks, finishes } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    assert.deepEqual([starts, begun, models], [[], [], []], '请求还没发出');
    effects.accept({ turns: [{ id: 'r1', sent: sentFact }] });
    assert.deepEqual(starts, [['r1', contextOf('r1')]]);
    assert.deepEqual(begun, [{ id: 'r1', context: contextOf('r1'), body }]);
    assert.deepEqual(models, ['m-1']);
    // 事件流断开重连：回复还在进行，第一帧再带一遍 sent 和至今的全部内容。
    effects.accept({ turns: [{ id: 'r1', append: [{ part: 0, text: '你' }] }] });
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'streaming', sent: sentFact, append: [{ part: 0, text: '你好' }] }] });
    effects.accept({ turns: [{ id: 'r1', sent: sentFact }] });
    assert.equal(starts.length, 1);
    assert.equal(begun.length, 1);
    assert.deepEqual(models, ['m-1']);
    assert.deepEqual(chunks.map(chunk => delta(chunk).content), ['你', '好']);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed' }] });
    assert.deepEqual(finishes, [undefined]);
    // 结束之后再出现的 sent（重连后补给的结束帧）不会重新开始。
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'completed', sent: sentFact }] });
    assert.equal(starts.length, 1);
    assert.equal(begun.length, 1);
});

test('群成员的请求发出时只开始调用记录，带着这位成员的身份；挂钩功能与模型使用次数不动', () => {
    const { effects, payloads, sent, chunks, finishes, starts, begun, models, groupCalls } = setup();
    const group = { ownerType: 'group', ownerId: 'g1', topicId: 't1' };
    const author = { agentId: 'a2', avatarUrl: 'file:///a2.png?v=1', avatarColor: 'rgb(1,2,3)', model: 'm-1', modelSource: 'agent' };
    const context = {
        groupId: 'g1', topicId: 't1', agentId: 'a2', agentName: '乙',
        avatarUrl: 'file:///a2.png?v=1', avatarColor: 'rgb(1,2,3)', isGroupMessage: true,
    };
    effects.accept({ turns: [{ id: 'r1', topic: group, speaker: 'a2', phase: 'waiting' }] });
    assert.equal(groupCalls.length, 0, '请求还没发出');
    effects.accept({ turns: [{ id: 'r1', phase: 'streaming', sent: { name: '乙', author, body }, append: [{ part: 0, text: '你好' }] }] });
    assert.deepEqual(groupCalls, [{ id: 'r1', context, body }]);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', settled: { finishReason: 'stop' } }] });
    assert.deepEqual(delta(chunks[0]), { content: '你好' });
    assert.deepEqual(finishes, [undefined]);
    assert.deepEqual([payloads, starts, begun, models], [[], [], [], []]);
    assert.deepEqual(sent.map(([channel, payload]) => [channel, payload.id, payload.topic, payload.phase]), [['chat-core:finished', 'r1', group, 'completed']]);
});

test('群成员的调用记录默认接到真实的记录：参数只记温度、输出上限与是否流式', async t => {
    const trajectory = require('../modules/modelTrajectory');
    const started = [];
    t.mock.method(trajectory, 'beginTrajectoryCall', args => { started.push(args); return { chunk() {}, finish() {} }; });
    // 重新加载，让它拿到替身。
    delete require.cache[require.resolve('../modules/services/chatCoreEffects')];
    const fresh = require('../modules/services/chatCoreEffects');
    t.after(() => { delete require.cache[require.resolve('../modules/services/chatCoreEffects')]; });
    const effects = fresh.createChatCoreEffects({ hooks: createHostHooks(), send() {} });
    const group = { ownerType: 'group', ownerId: 'g1', topicId: 't1' };
    const sentBody = { ...body, max_tokens: 100, vcpchatExtensions: { schemaVersion: 1 } };
    effects.accept({ turns: [{ id: 'r1', topic: group, phase: 'waiting' }] });
    effects.accept({ turns: [{ id: 'r1', sent: { name: '乙', author: { agentId: 'a2' }, body: sentBody } }] });
    assert.deepEqual(started, [{
        sessionKey: 'g1__t1', requestId: 'r1',
        source: { kind: 'group', agentId: 'a2', agentName: '乙', groupId: 'g1', topicId: 't1' },
        model: 'm-1', params: { temperature: 0.7, max_tokens: 100, stream: true },
        messages: body.messages,
    }]);
});

test('默认接到真实的调用记录：请求体去掉 messages 作为参数，回复内容记进同一条', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const trajectory = require('../modules/modelTrajectory');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-effects-'));
    const recorder = trajectory.configureSharedRecorder({ rootDir });
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const effects = createChatCoreEffects({ hooks: createHostHooks(), send() {}, recordModelUsage: async () => {} });
    effects.accept({ turns: [{ id: 'r9', topic, phase: 'streaming', sent: sentFact, append: [{ part: 0, text: '好' }] }] });
    effects.accept({ turns: [{ id: 'r9', phase: 'completed' }] });
    const { records } = await recorder.list('a__t');
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.requestId, 'r9');
    assert.equal(record.status, 'completed');
    assert.deepEqual(record.model, { modelId: 'm-1', params: { model: 'm-1', stream: true, temperature: 0.7 } });
    assert.deepEqual(record.source, { kind: 'main', agentId: 'a', agentName: '甲', topicId: 't' });
    assert.equal(record.request.messages.length, 1);
    assert.match(JSON.stringify(record.response), /好/);
});

test('附带功能出错不打断事件流，结束通知照发', async () => {
    const hooks = createHostHooks({ logger: { error() {}, warn() {} } });
    const sent = [], errors = [];
    hooks.on('chat:request-start', () => { throw new Error('坏挂钩'); });
    const effects = createChatCoreEffects({
        hooks, onFinished: payload => sent.push(['chat-core:finished', payload]), logger: { error: (...args) => errors.push(args) },
        beginCall: () => { throw new Error('记录器坏了'); },
        recordModelUsage: async () => { throw new Error('写不了'); },
    });
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'streaming', sent: sentFact, append: [{ part: 0, text: '你' }] }] });
    effects.accept({ turns: [{ id: 'r1', phase: 'completed' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent.map(([, event]) => [event.id, event.phase]), [['r1', 'completed']]);
    assert.deepEqual(errors.map(([label]) => label), ['[ChatCore] call record not started', '[ChatCore] model usage not recorded']);
});

test('停止与失败的收尾；请求没发出去的回复也发结束通知', () => {
    const { effects, payloads, sent, finishes, starts } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }, { id: 'r2', topic, phase: 'waiting' }, { id: 'r3', topic, phase: 'waiting' }] });
    effects.accept({ turns: [{ id: 'r1', sent: sentFact }, { id: 'r2', sent: sentFact }] });
    effects.accept({ turns: [{ id: 'r1', phase: 'cancelled' }, { id: 'r2', phase: 'failed', error: '超时' }, { id: 'r3', phase: 'failed', error: '组装失败' }] });

    assert.deepEqual(finishes, [{ aborted: true }, { error: { name: 'Error', message: '超时' } }]);
    assert.deepEqual(payloads.map(({ type, aborted, error }) => [type, aborted, error]), [['end', true, undefined], ['error', undefined, '超时']]);
    assert.deepEqual(sent.map(([, event]) => [event.id, event.phase, event.message]), [['r1', 'cancelled', null], ['r2', 'failed', null], ['r3', 'failed', null]]);
    assert.deepEqual(starts.map(([id]) => id), ['r1', 'r2'], 'r3 的请求从没发出');
});

test('重连后的完整内容只转新增部分，结束通知不重发', () => {
    const { effects, chunks, sent } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    effects.accept({ turns: [{ id: 'r1', sent: sentFact, append: [{ part: 0, text: '你' }] }] });
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'streaming', append: [{ part: 0, text: '你好' }] }] });
    assert.deepEqual(chunks.map(chunk => delta(chunk).content), ['你', '好']);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed' }] });
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'completed' }] });
    assert.equal(sent.length, 1);
});

test('核心重启后第一帧里没有的回复：收掉已开始的功能，并告诉主窗口', () => {
    const { effects, payloads, finishes, sent } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting', sent: sentFact }, { id: 'r2', topic, phase: 'waiting' }] });
    effects.accept({ reset: true });
    assert.deepEqual(payloads.map(({ messageId, type, error }) => [messageId, type, error]), [['r1', 'error', '聊天核心已重启']]);
    assert.deepEqual(finishes, [{ error: { name: 'Error', message: '聊天核心已重启' } }]);
    // r2 的请求没发出去，没有要收的功能，但主窗口同样要知道它没有结局了。
    // 没看到结局的带 lost：真实的结局由订阅方到历史里找。
    assert.deepEqual(sent.map(([channel, event]) => [channel, event.id, event.phase, event.lost]),
        [['chat-core:finished', 'r1', 'failed', true], ['chat-core:finished', 'r2', 'failed', true]]);
});

test('结局看不到的回复（gone）给主窗口发失败；已经结束的回复再来 sent 不理会', () => {
    const { effects, payloads, sent, finishes, starts } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting', sent: sentFact }, { id: 'r2', topic, phase: 'waiting' }] });
    effects.accept({ turns: [{ id: 'r1', gone: true }, { id: 'r2', phase: 'cancelled' }] });
    assert.deepEqual(sent.map(([, event]) => [event.id, event.phase, event.topic, event.lost]),
        [['r1', 'failed', topic, true], ['r2', 'cancelled', topic, undefined]]);
    effects.accept({ turns: [{ id: 'r2', topic, sent: sentFact }] });
    assert.deepEqual(starts.map(([id]) => id), ['r1']);
    assert.deepEqual(payloads.map(({ messageId, type }) => [messageId, type]), [['r1', 'error']]);
    assert.equal(finishes.length, 1);
});

test('主进程端把事件流接到挂钩与结束的订阅方；结束通知不由它发给窗口', async () => {
    const hooks = createHostHooks();
    const sent = [];
    const finished = [];
    let push;
    const next = new Promise(resolve => { push = resolve; });
    const host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client: { async *chatHostFrames() { yield await next; await new Promise(() => {}); } } }),
        getWindow: () => ({ webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) } }),
        hooks,
    });
    const off = host.onFinished(payload => finished.push(payload));
    push({ turns: [{ id: 'r1', topic, phase: 'completed' }, { id: 'r2', topic, phase: 'cancelled' }] });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(finished.map(({ id, phase }) => [id, phase]), [['r1', 'completed'], ['r2', 'cancelled']]);
    assert.deepEqual(sent, [], '结束之后的事不经窗口');
    off();
    host.stop();
});

test('重连后再给一遍的结束事实按回复标识去重：挂钩、调用记录与结束通知都只有一次', () => {
    const { effects, payloads, sent, finishes, chunks } = setup();
    const settled = { message: saved, usage: { inputTokens: 9, outputTokens: 3 }, pressure: { usage: { inputTokens: 9, outputTokens: 3 } }, finishReason: 'stop' };
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'waiting', sent: sentFact }] });
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', append: [{ part: 0, text: '你好' }], settled }] });
    const once = { payloads: payloads.length, chunks: chunks.length };
    // 事件流断开重连：30 秒内结束的回复连同 settled 再给一遍，之后的普通帧里也可能再出现。
    for (let round = 0; round < 3; round++) {
        effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'completed', append: [{ part: 0, text: '你好' }], settled }] });
    }
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'completed', settled }] });
    assert.deepEqual({ payloads: payloads.length, chunks: chunks.length }, once);
    assert.equal(finishes.length, 1);
    assert.deepEqual(sent, [['chat-core:finished', { id: 'r1', topic, phase: 'completed', error: null, message: saved, pressure: settled.pressure }]]);
    // 断线期间结束的回复，重连后第一次见到：通知一次。
    effects.accept({ reset: true, turns: [
        { id: 'r1', topic, phase: 'completed', settled },
        { id: 'r2', topic, phase: 'completed', settled: { message: { ...saved, id: 'r2' } } },
    ] });
    effects.accept({ reset: true, turns: [{ id: 'r2', topic, phase: 'completed', settled: { message: { ...saved, id: 'r2' } } }] });
    assert.deepEqual(sent.map(([, event]) => event.id), ['r1', 'r2']);
});

test('结束通知带核心结束时的上下文读数（最后一次请求的用量、明细、存档通知），没有时为 null', () => {
    const { effects, sent } = setup();
    const first = { inputTokens: 9, outputTokens: 3 };
    const last = { inputTokens: 40, outputTokens: 5 };
    const pressure = { usage: last, checkpoint: { tokensBefore: 90, tokensAfter: 30 } };
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'waiting' }, { id: 'r2', topic, phase: 'waiting' }] });
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', settled: { message: saved, usage: first, lastUsage: last, pressure } }] });
    effects.accept({ turns: [{ id: 'r2', phase: 'cancelled' }] });
    assert.deepEqual(sent.map(([, payload]) => payload.pressure), [pressure, null]);
});

test('多轮流内用量、缓存与思考 token、响应模型与 vcpchatExtensions 剔除完整落盘轨迹', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const trajectory = require('../modules/modelTrajectory');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-effects-rounds-'));
    const recorder = trajectory.configureSharedRecorder({ rootDir });
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const effects = createChatCoreEffects({ hooks: createHostHooks(), recordModelUsage: async () => {} });
    const sentBody = {
        ...body,
        vcpchatExtensions: { schemaVersion: 1, messageTimestampBindings: [{ messageId: 'm1', textSha256: 'abc' }] },
    };
    const r1Usage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedInputTokens: 600, reasoningTokens: 80 };
    const r2Usage = { inputTokens: 1500, outputTokens: 300, totalTokens: 1800, cachedInputTokens: 1000, reasoningTokens: 120 };
    const r3Usage = { inputTokens: 2100, outputTokens: 150, totalTokens: 2250, cachedInputTokens: 1500, reasoningTokens: 50 };

    effects.accept({ turns: [{ id: 'r-multi', topic, phase: 'streaming', sent: { name: '甲', body: sentBody }, append: [
        { part: 0, offset: 0, reasoning: '先查一下' },
        { round: 0, rev: 1, usage: r1Usage },
        { part: 1, calls: [{ id: 'c1', type: 'function', function: { name: 'FileOperator', arguments: '{}' } }] },
        { part: 2, offset: 0, text: '<<<[VCP_TOOL_BATCH_START:1798600001000]>>>\n[本轮工具调用摘要:] ok\n<<<[VCP_TOOL_BATCH_END:1798600001000]>>>\n' },
        { round: 1, rev: 1, usage: r2Usage },
        { part: 3, calls: [{ id: 'c2', type: 'function', function: { name: 'CodeSearcher', arguments: '{}' } }] },
        { part: 4, offset: 0, text: '<<<[VCP_TOOL_BATCH_START:1798600002000]>>>\n[本轮工具调用摘要:] ok\n<<<[VCP_TOOL_BATCH_END:1798600002000]>>>\n最终答复' },
        { round: 2, rev: 1, usage: r3Usage },
    ] }] });
    effects.accept({ turns: [{ id: 'r-multi', phase: 'completed', settled: {
        usage: r1Usage, lastUsage: r3Usage, finishReason: 'stop', model: 'gemini-real-id',
    } }] });

    const { records } = await recorder.list('a__t');
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal('vcpchatExtensions' in record.model.params, false);
    assert.equal(record.response.modelId, 'gemini-real-id');
    assert.equal(record.response.usage.rounds, 3);
    assert.equal(record.response.usage.inputTokens, 4600);
    assert.equal(record.response.usage.outputTokens, 650);
    assert.equal(record.response.usage.cachedInputTokens, 3100);
    assert.equal(record.response.usage.reasoningTokens, 250);
    assert.equal(record.response.usage.lastRound.inputTokens, 2100);
    assert.equal(record.response.usage.lastRound.cachedInputTokens, 1500);
    assert.equal(record.response.batchUsages.length, 2);
    assert.equal(record.response.batchUsages[0].inputTokens, 1000);
    assert.equal(record.response.batchUsages[0].cachedInputTokens, 600);
    assert.equal(record.response.batchUsages[1].inputTokens, 1500);
    assert.equal(record.response.batchUsages[1].reasoningTokens, 120);
});

test('重连时同 part 带 offset 切分不丢字且流内 usage 按 (round, rev) 严格去重', () => {
    const { effects, chunks } = setup();
    const u0 = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 50 };
    effects.accept({ turns: [{ id: 'r-off', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '你' },
    ] }] });
    // 重连回放：part 0 被 host usage 切成两段，且第一段覆盖已发出的 '你'
    effects.accept({ reset: true, turns: [{ id: 'r-off', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '你好' },
        { round: 0, rev: 1, usage: u0 },
        { part: 0, offset: 2, text: '<<<[VCP_TOOL_BATCH_START:1]>>>' },
    ] }] });
    // 再次重连回放相同内容与 usage，应当全部去重
    effects.accept({ reset: true, turns: [{ id: 'r-off', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '你好' },
        { round: 0, rev: 1, usage: u0 },
        { part: 0, offset: 2, text: '<<<[VCP_TOOL_BATCH_START:1]>>>' },
    ] }] });
    const texts = chunks.filter(c => c.choices?.[0]?.delta?.content).map(c => c.choices[0].delta.content);
    const usages = chunks.filter(c => c.usage).map(c => c.usage);
    assert.deepEqual(texts, ['你', '好', '<<<[VCP_TOOL_BATCH_START:1]>>>']);
    assert.deepEqual(usages, [{ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 50 } }]);
});

test('流内已有用量时中途取消不重喂 settled.lastUsage，保持 trailingRoundUsage 为 null 且不双计', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const trajectory = require('../modules/modelTrajectory');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-effects-abort-'));
    const recorder = trajectory.configureSharedRecorder({ rootDir });
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const effects = createChatCoreEffects({ hooks: createHostHooks(), recordModelUsage: async () => {} });
    const u0 = { inputTokens: 800, outputTokens: 100, totalTokens: 900 };
    effects.accept({ turns: [{ id: 'r-abort', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '开始' },
        { round: 0, rev: 1, usage: u0 },
        { part: 1, calls: [{ id: 'c1', type: 'function', function: { name: 'FileOperator', arguments: '{}' } }] },
        { part: 2, offset: 0, text: '\n<<<[VCP_TOOL_BATCH_START:1798600003000]>>>\n[本轮工具调用摘要:] ok\n<<<[VCP_TOOL_BATCH_END:1798600003000]>>>\n第二轮说一半' },
    ] }] });
    // 第二轮中途取消，尚未汇报第二轮用量；settled.lastUsage 仍是首轮 u0
    effects.accept({ turns: [{ id: 'r-abort', phase: 'cancelled', settled: { usage: u0, lastUsage: u0 } }] });

    const { records } = await recorder.list('a__t');
    assert.equal(records.length, 1);
    assert.equal(records[0].response.batchUsages.length, 1);
    assert.equal(records[0].response.batchUsages[0].inputTokens, 800);
    assert.equal(records[0].response.trailingRoundUsage, null);
    assert.equal(records[0].response.usage.inputTokens, 800);
});

test('省略输入字段的蛇形用量对象不被 toOpenAiUsage 丢弃', () => {
    const chunks = [];
    const effects = createChatCoreEffects({
        hooks: createHostHooks(),
        recordModelUsage: async () => {},
        beginCall: () => ({ chunk: c => chunks.push(c), finish() {}, fail() {}, abort() {} }),
    });
    effects.accept({ turns: [{ id: 'r-out-only', topic, phase: 'streaming', sent: sentFact, append: [
        { round: 0, rev: 1, usage: { completion_tokens: 25, total_tokens: 25 } },
    ] }] });
    assert.deepEqual(chunks.at(-1).usage, { completion_tokens: 25, total_tokens: 25 });
});

test('文本协议多轮（无原生 tool_calls 且前后输入 token 相等）经由轨迹记录器准确切分两轮', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const trajectory = require('../modules/modelTrajectory');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-effects-text-multi-'));
    const recorder = trajectory.configureSharedRecorder({ rootDir });
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const effects = createChatCoreEffects({ hooks: createHostHooks(), recordModelUsage: async () => {} });
    const u0 = { inputTokens: 1000, outputTokens: 25, totalTokens: 1025, cachedInputTokens: 600, reasoningTokens: 8 };
    const u1 = { inputTokens: 1000, outputTokens: 30, totalTokens: 1030 };
    effects.accept({ turns: [{ id: 'r-text-multi', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '先查一下\n' },
        { round: 0, rev: 1, usage: u0 },
        { part: 0, offset: 5, text: '<<<[VCP_TOOL_BATCH_START:real]>>>\nok\n<<<[VCP_TOOL_BATCH_END:real]>>>\n答复' },
        { round: 1, rev: 1, usage: u1 },
    ] }] });
    effects.accept({ turns: [{ id: 'r-text-multi', phase: 'completed', settled: { usage: u0, lastUsage: u1, finishReason: 'stop', model: 'm' } }] });

    const { records } = await recorder.list('a__t');
    assert.equal(records.length, 1);
    assert.equal(records[0].response.usage.rounds, 2);
    assert.equal(records[0].response.usage.inputTokens, 2000);
    assert.equal(records[0].response.usage.outputTokens, 55);
    assert.deepEqual(records[0].response.batchUsages, [u0]);
    assert.deepEqual(records[0].response.trailingRoundUsage, u1);
});

test('端到端防漂移：行首单行三反引号/畸形头/波浪围栏、同输入显式轮次切换与非法流内用量回退', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const trajectory = require('../modules/modelTrajectory');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-core-effects-fence-round-'));
    const recorder = trajectory.configureSharedRecorder({ rootDir });
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

    const effects = createChatCoreEffects({ hooks: createHostHooks(), recordModelUsage: async () => {} });
    // 1) 行首单行 ```inline``` + 已换行畸形批次头 + ~~~ 围栏示例 + 批次内未闭合 ```js，3 轮精确落盘
    const u0 = { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 };
    const u1 = { inputTokens: 1000, outputTokens: 30, totalTokens: 1030 };
    const u2 = { inputTokens: 1000, outputTokens: 40, totalTokens: 1040 };
    const p0 = '```inline```\n<<<[VCP_TOOL_BATCH_START:broken\n~~~\n<<<[VCP_TOOL_BATCH_START:fake]>>>\n~~~\n查一下\n';
    const p1 = '<<<[VCP_TOOL_BATCH_START:b1]>>>\n```js\nconst x = 1;\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n再查一下\n';
    const p2 = '<<<[VCP_TOOL_BATCH_START:b2]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b2]>>>\n完成';
    effects.accept({ turns: [{ id: 'r-fence-3', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: p0 },
        { round: 0, rev: 1, usage: u0 },
        { part: 0, offset: p0.length, text: p1 },
        { round: 1, rev: 1, usage: u1 },
        { part: 0, offset: p0.length + p1.length, text: p2 },
        { round: 2, rev: 1, usage: u2 },
    ] }] });
    effects.accept({ turns: [{ id: 'r-fence-3', phase: 'completed', settled: { usage: u0, lastUsage: u2, finishReason: 'stop', model: 'm' } }] });

    // 2) 无工具批次的纠偏重试：依靠 Rust 权威 item.round 透传，同 inputTokens 仍准确记为 2 轮
    effects.accept({ turns: [{ id: 'r-retry-round', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '尝试一' },
        { round: 0, rev: 1, usage: { inputTokens: 1000, outputTokens: 10, totalTokens: 1010 } },
        { part: 0, offset: 3, text: '尝试二' },
        { round: 1, rev: 1, usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 } },
    ] }] });
    effects.accept({ turns: [{ id: 'r-retry-round', phase: 'completed', settled: { finishReason: 'stop', model: 'm' } }] });

    // 3) 非法/非有限流内 item.usage 不得置位 sawStreamUsage 屏蔽合法 settledUsage
    effects.accept({ turns: [{ id: 'r-bad-usage', topic, phase: 'streaming', sent: sentFact, append: [
        { part: 0, offset: 0, text: '正常文本' },
        { round: 0, rev: 1, usage: { prompt_tokens: 'bad' } },
    ] }] });
    effects.accept({ turns: [{ id: 'r-bad-usage', phase: 'completed', settled: {
        usage: { inputTokens: 400, outputTokens: 50, totalTokens: 450 },
        finishReason: 'stop',
        model: 'm',
    } }] });

    const { records } = await recorder.list('a__t');
    assert.equal(records.length, 3);
    assert.equal(records[0].response.usage.rounds, 3);
    assert.equal(records[0].response.usage.inputTokens, 3000);
    assert.equal(records[0].response.usage.outputTokens, 90);
    assert.deepEqual(records[0].response.batchUsages, [u0, u1]);
    assert.deepEqual(records[0].response.trailingRoundUsage, u2);

    assert.equal(records[1].response.usage.rounds, 2);
    assert.equal(records[1].response.usage.inputTokens, 2000);
    assert.equal(records[1].response.usage.outputTokens, 30);

    assert.equal(records[2].response.usage.inputTokens, 400);
    assert.equal(records[2].response.usage.outputTokens, 50);
    assert.equal(records[2].response.usage.estimated, undefined);
});

test('Rust byte timing survives host settlement and JSONL replay independently of text deltas', async t => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const { createModelTrajectoryRecorder } = require('../modules/modelTrajectory');
    const rootDir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'core-timing-'));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const recorder = createModelTrajectoryRecorder({ rootDir });
    const timing = { firstByteMs: 120, maxGapMs: 75, byteChunks: 7, bytes: 418, tailIdleMs: 16 };
    for (const [phase, status] of [['completed', 'completed'], ['failed', 'error'], ['cancelled', 'aborted']]) {
        const sessionKey = `agent_a__topic_${phase}`;
        const effects = createChatCoreEffects({ hooks: createHostHooks(), beginCall: ({ id }) => recorder.begin({
            sessionKey, requestId: id, source: { kind: 'main' }, model: body.model, messages: body.messages,
        }) });
        effects.accept({ turns: [{ id: phase, topic, phase: 'streaming', sent: sentFact, append: [{ part: 0, text: '答' }] }] });
        effects.accept({ turns: [{ id: phase, phase, settled: { timing, finishReason: 'stop' } }] });
        await recorder.list(sessionKey);
        const [record] = (await createModelTrajectoryRecorder({ rootDir }).list(sessionKey)).records;
        assert.equal(record.status, status);
        assert.deepEqual(record.timing, timing);
    }
});
