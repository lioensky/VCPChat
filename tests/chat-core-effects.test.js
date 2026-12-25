'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatCoreEffects } = require('../modules/services/chatCoreEffects');
const { createChatCoreHost } = require('../modules/services/chatCoreHost');
const { createHostHooks } = require('../modules/hostHooks');

const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
const context = { agentId: 'a', topicId: 't', agentName: '甲' };
const saved = { id: 'r1', role: 'assistant', content: '你好', finishReason: 'completed', contextUsage: { inputTokens: 7, outputTokens: 2 } };

function setup() {
    const hooks = createHostHooks();
    const payloads = [], sent = [], chunks = [], finishes = [];
    hooks.on('chat:stream-payload', payload => payloads.push(payload));
    const effects = createChatCoreEffects({ hooks, send: (...args) => sent.push(args) });
    const call = { chunk: chunk => chunks.push(chunk), finish: result => finishes.push(result) };
    return { effects, call, payloads, sent, chunks, finishes };
}
const delta = chunk => chunk.choices[0].delta;

test('正文、思考、工具调用转成上游分片，保存的消息早到也随结束通知带出', () => {
    const { effects, call, payloads, sent, chunks, finishes } = setup();
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.accept({ turns: [{ id: 'r1', phase: 'streaming', append: [
        { part: 0, reasoning: '想' }, { part: 1, text: '你' },
        { part: 2, calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    ] }] });
    effects.accept({ changes: [{ topic, upsert: saved, after: null }], turns: [{ id: 'r1', append: [{ part: 3, text: '好' }] }] });
    assert.equal(sent.length, 0);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', settled: { usage: { input: 9, output: 3 }, finishReason: 'stop' } }] });

    assert.deepEqual(delta(chunks[0]), { reasoning_content: '想' });
    assert.deepEqual(delta(chunks[1]), { content: '你' });
    assert.equal(delta(chunks[2]).tool_calls[0].index, 0);
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
    assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 9, completion_tokens: 3 });
    assert.deepEqual(finishes, [undefined]);
    assert.ok(payloads.every(payload => payload.messageId === 'r1' && payload.context === context));
    assert.deepEqual(payloads.map(payload => payload.type), ['data', 'data', 'data', 'data', 'end']);
    assert.equal(payloads.at(-1).usage.inputTokens, 9);
    assert.deepEqual(sent, [['chat-core:finished', { id: 'r1', topic, phase: 'completed', error: null, message: saved }]]);
});

test('停止与失败的收尾；没登记的回复也发结束通知', () => {
    const { effects, call, payloads, sent, finishes } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }, { id: 'r2', topic, phase: 'waiting' }, { id: 'r3', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.track('r2', context, call);
    effects.accept({ turns: [{ id: 'r1', phase: 'cancelled' }, { id: 'r2', phase: 'failed', error: '超时' }, { id: 'r3', phase: 'failed', error: '组装失败' }] });

    assert.deepEqual(finishes, [{ aborted: true }, { error: { name: 'Error', message: '超时' } }]);
    assert.deepEqual(payloads.map(({ type, aborted, error }) => [type, aborted, error]), [['end', true, undefined], ['error', undefined, '超时']]);
    assert.deepEqual(sent.map(([, event]) => [event.id, event.phase, event.message]), [['r1', 'cancelled', null], ['r2', 'failed', null], ['r3', 'failed', null]]);
});

test('重连后的完整内容只转新增部分，结束通知不重发', () => {
    const { effects, call, chunks, sent } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.accept({ turns: [{ id: 'r1', append: [{ part: 0, text: '你' }] }] });
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'streaming', append: [{ part: 0, text: '你好' }] }] });
    assert.deepEqual(chunks.map(chunk => delta(chunk).content), ['你', '好']);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed' }] });
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'completed' }] });
    assert.equal(sent.length, 1);
});

test('核心重启或请求没交出去时收掉已开始的功能', () => {
    const { effects, call, payloads, finishes, sent } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.accept({ reset: true });
    effects.track('r2', context, call);
    effects.abandon('r2', '这条回复不再需要请求');
    effects.abandon('r2', '重复');
    assert.deepEqual(payloads.map(payload => payload.type), ['error', 'error']);
    assert.equal(finishes.length, 2);
    // 重启丢掉的 r1 也要告诉主窗口；r2 只是请求没交出去，结局仍由核心给。
    assert.deepEqual(sent.map(([channel, event]) => [channel, event.id, event.phase]), [['chat-core:finished', 'r1', 'failed']]);
});

test('结局看不到的回复给主窗口发失败；组装完成前就结束的回复当场收尾', () => {
    const { effects, call, payloads, sent, finishes } = setup();
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'waiting' }, { id: 'r2', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.accept({ turns: [{ id: 'r1', gone: true }, { id: 'r2', phase: 'cancelled' }] });
    assert.deepEqual(sent.map(([, event]) => [event.id, event.phase, event.topic]), [['r1', 'failed', topic], ['r2', 'cancelled', topic]]);
    effects.track('r2', context, call);
    effects.abandon('r2', '这条回复不再需要请求');
    assert.deepEqual(payloads.map(({ messageId, type, aborted }) => [messageId, type, aborted]), [['r1', 'error', undefined], ['r2', 'end', true]]);
    assert.deepEqual(finishes.at(-1), { aborted: true });
});

test('主进程端把事件流接到挂钩与主窗口', async () => {
    const hooks = createHostHooks();
    const sent = [];
    let push;
    const next = new Promise(resolve => { push = resolve; });
    const host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client: { async *chatHostFrames() { yield await next; await new Promise(() => {}); } } }),
        getWindow: () => ({ webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) } }),
        hooks,
    });
    push({ turns: [{ id: 'r1', topic, phase: 'completed' }] });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent.map(([channel]) => channel), ['chat-core:finished']);
    host.stop();
});

test('重连后再给一遍的结束事实按回复标识去重：挂钩、调用记录与结束通知都只有一次', () => {
    const { effects, call, payloads, sent, finishes, chunks } = setup();
    const settled = { message: saved, usage: { inputTokens: 9, outputTokens: 3 }, finishReason: 'stop' };
    effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'waiting' }] });
    effects.track('r1', context, call);
    effects.accept({ turns: [{ id: 'r1', phase: 'completed', append: [{ part: 0, text: '你好' }], settled }] });
    const once = { payloads: payloads.length, chunks: chunks.length };
    // 事件流断开重连：30 秒内结束的回复连同 settled 再给一遍，之后的普通帧里也可能再出现。
    for (let round = 0; round < 3; round++) {
        effects.accept({ reset: true, turns: [{ id: 'r1', topic, phase: 'completed', append: [{ part: 0, text: '你好' }], settled }] });
    }
    effects.accept({ turns: [{ id: 'r1', topic, phase: 'completed', settled }] });
    assert.deepEqual({ payloads: payloads.length, chunks: chunks.length }, once);
    assert.equal(finishes.length, 1);
    assert.deepEqual(sent, [['chat-core:finished', { id: 'r1', topic, phase: 'completed', error: null, message: saved }]]);
    // 断线期间结束的回复，重连后第一次见到：通知一次。
    effects.accept({ reset: true, turns: [
        { id: 'r1', topic, phase: 'completed', settled },
        { id: 'r2', topic, phase: 'completed', settled: { message: { ...saved, id: 'r2' } } },
    ] });
    effects.accept({ reset: true, turns: [{ id: 'r2', topic, phase: 'completed', settled: { message: { ...saved, id: 'r2' } } }] });
    assert.deepEqual(sent.map(([, event]) => event.id), ['r1', 'r2']);
});
