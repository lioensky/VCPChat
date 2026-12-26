// 聊天核心回复的窗口侧附带效果：结束信号与实时正文两个来源都用假对象。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatCoreFinishEffects, CORE_REPLY_EVENT } from '../modules/renderer/chatCoreFinishEffects.js';
import { createAgentEmotionFeed } from '../modules/renderer/agentEmotionFeed.js';
import { createChatCoreClient } from '../modules/renderer/chatCoreClient.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(overrides = {}) {
    const calls = [];
    const record = name => (...args) => { calls.push([name, ...args]); };
    let finished = null;
    let selected = { type: 'agent', id: 'Nova' };
    let topicId = 't1';
    const target = new EventTarget();
    const events = [];
    target.addEventListener(CORE_REPLY_EVENT, event => events.push(event.detail));
    const effects = createChatCoreFinishEffects({
        api: { onChatCoreFinished: callback => { finished = callback; return () => { finished = null; }; } },
        chatManager: { attemptTopicSummarizationIfNeeded: record('summary') },
        repository: { getHistory: async () => [{}, {}, {}] },
        getSelectedItem: () => selected,
        getTopicId: () => topicId,
        getFlowlock: () => ({ handleFinalizedMessage: record('flowlock') }),
        getTopicList: () => ({ noteTopicActivity: record('activity'), updateTopicMessageCount: record('count') }),
        getPressure: () => ({ setLiveStream: record('live'), refresh: record('refresh'), acceptPressureEvent: record('usage') }),
        notify: record('notify'),
        target,
        reportError: record('error'),
        ...overrides,
    });
    return {
        effects, calls, events, target,
        named: name => calls.filter(call => call[0] === name).map(call => call.slice(1)),
        finish: value => finished(value),
        select: (item, topic) => { selected = item; topicId = topic; },
        get subscribed() { return Boolean(finished); },
    };
}

const reply = (extra = {}) => ({
    id: 'r1', topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 't1' }, phase: 'completed',
    message: { id: 'r1', content: '你好', finishReason: 'completed' }, ...extra,
});

test('a completed reply runs naming, flowlock, notification and count refresh', async () => {
    const h = setup();
    h.finish(reply());
    await settle();
    assert.deepEqual(h.named('summary'), [[{ agentId: 'Nova', topicId: 't1' }]]);
    assert.deepEqual(h.named('flowlock')[0][0], {
        type: 'end', messageId: 'r1', context: { agentId: 'Nova', topicId: 't1' },
        content: '你好', finishReason: 'completed', error: null,
    });
    assert.equal(h.named('notify')[0][0].status, 'completed');
    assert.equal(h.named('notify')[0][0].isActiveTopic, true);
    assert.equal(h.named('activity')[0][0].topicId, 't1');
    assert.deepEqual(h.named('count'), [['t1', 3, { itemId: 'Nova', itemType: 'agent', isCurrent: true }]]);
    assert.deepEqual(h.events.map(e => e.type), ['end']);
    h.effects.dispose();
    assert.equal(h.subscribed, false);
});

test('the reading at the end of a reply reaches the context meter in the stream chunk shape, before the refresh', async () => {
    const h = setup();
    const inputAudit = { items: [{ kind: 'system', tokensEstimate: 400 }] };
    const checkpoint = { tokensBefore: 9000, tokensAfter: 3000 };
    h.finish(reply({ pressure: { usage: { inputTokens: 1200, outputTokens: 30 }, inputAudit, checkpoint } }));
    h.finish(reply({ id: 'r2', message: { id: 'r2', content: '' }, pressure: { checkpoint } }));
    h.finish(reply({ id: 'r3', message: { id: 'r3', content: '' } }));
    await settle();
    const context = { agentId: 'Nova', topicId: 't1' };
    assert.deepEqual(h.named('usage'), [
        [{ type: 'data', messageId: 'r1', context, chunk: { vcp_checkpoint: checkpoint } }],
        [{ type: 'data', messageId: 'r1', context, chunk: { usage: { prompt_tokens: 1200, completion_tokens: 30 }, vcp_input_audit: inputAudit } }],
        [{ type: 'end', messageId: 'r1', context }],
        [{ type: 'data', messageId: 'r2', context, chunk: { vcp_checkpoint: checkpoint } }],
        [{ type: 'end', messageId: 'r2', context }],
    ]);
    const order = h.calls.map(call => call[0]).filter(name => name === 'usage' || name === 'refresh');
    assert.deepEqual(order.slice(0, 4), ['usage', 'usage', 'usage', 'refresh']);
});

test('usage and checkpoint notices during a reply reach the meter at once and are not taken for the end', () => {
    const h = setup();
    const context = { agentId: 'Nova', topicId: 't1' };
    const checkpoint = { tokensBefore: 9000, tokensAfter: 3000 };
    const inputAudit = { items: [{ kind: 'tool', name: 'Search', tokensEstimate: 90 }] };
    h.effects.onLive({ type: 'start', messageId: 'r1', context });
    h.effects.onLive({ type: 'checkpoint', messageId: 'r1', context, checkpoint });
    h.effects.onLive({ type: 'data', messageId: 'r1', context, chunk: '查一下' });
    h.effects.onLive({ type: 'usage', messageId: 'r1', context, usage: { inputTokens: 3100, outputTokens: 20, at: 3 }, inputAudit });
    h.effects.onLive({ type: 'usage', messageId: 'r1', context, usage: { inputTokens: 3400, outputTokens: 8, at: 3 }, inputAudit: null });
    assert.deepEqual(h.named('usage'), [
        [{ type: 'data', messageId: 'r1', context, chunk: { vcp_checkpoint: checkpoint } }],
        [{ type: 'data', messageId: 'r1', context, textLength: 3, chunk: { usage: { prompt_tokens: 3100, completion_tokens: 20 }, vcp_input_audit: inputAudit } }],
        [{ type: 'data', messageId: 'r1', context, textLength: 3, chunk: { usage: { prompt_tokens: 3400, completion_tokens: 8 } } }],
    ]);
    assert.deepEqual(h.events.map(e => e.type), ['start', 'data'], '读数不是正文，也不是收尾');
    h.effects.onLive({ type: 'data', messageId: 'r1', context, chunk: '好' });
    assert.equal(h.named('live').at(-1)[0].text, '查一下好', '回复还在继续');
});

test('a background topic is named and notified as inactive without reading its history', async () => {
    const h = setup();
    h.finish(reply({ topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 'other' } }));
    await settle();
    assert.equal(h.named('summary').length, 1);
    assert.equal(h.named('notify')[0][0].isActiveTopic, false);
    assert.equal(h.named('count').length, 0);
});

test('cancelled and failed replies keep the old distinctions', async () => {
    const h = setup();
    h.finish(reply({ phase: 'cancelled', message: { id: 'r1', content: '半', finishReason: 'cancelled' } }));
    h.finish(reply({ id: 'r2', phase: 'failed', message: null, error: '断了' }));
    await settle();
    assert.equal(h.named('summary').length, 0);
    assert.deepEqual(h.named('flowlock').map(([e]) => e.type), ['end', 'error']);
    assert.deepEqual(h.named('notify').map(([n]) => [n.status, n.messageId]), [['failed', 'r2']]);
});

test('one failing effect does not stop the others, and side or group topics are ignored', async () => {
    const h = setup({ chatManager: { attemptTopicSummarizationIfNeeded: () => { throw new Error('boom'); } } });
    h.finish(reply({ topic: { ownerType: 'group', ownerId: 'G', topicId: 't1' } }));
    h.finish(reply({ topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 'sidechat_1700000000000_ab12' } }));
    assert.equal(h.calls.length, 0);
    h.finish(reply());
    await settle();
    assert.equal(h.named('error').length, 1);
    assert.equal(h.named('flowlock').length, 1);
    assert.equal(h.named('notify').length, 1);
});

test('the portrait gets live text and ends only after the visible reply has settled', () => {
    const h = setup();
    const portrait = [];
    const director = {
        begin: id => portrait.push(`begin:${id}`), append: (id, text) => portrait.push(`append:${text}`),
        end: () => portrait.push('end'), fail: () => portrait.push('fail'), activeMessageId: null,
    };
    createAgentEmotionFeed({
        director, getAgentId: () => 'Nova', coreEvents: h.target,
    });
    const context = { agentId: 'Nova', topicId: 't1' };
    h.effects.onLive({ type: 'start', messageId: 'r1', context });
    h.effects.onLive({ type: 'data', messageId: 'r1', context, chunk: '你' });
    h.finish(reply());
    h.effects.onLive({ type: 'data', messageId: 'r1', context, chunk: '好' });
    h.effects.onLive({ type: 'end', messageId: 'r1', context });
    assert.deepEqual(portrait, ['begin:r1', 'append:你', 'append:好', 'end']);
    assert.deepEqual(h.named('live').map(([v]) => v.text ?? null), ['你', '你好', null]);
});

test('switching away after the finish signal still ends the portrait', () => {
    const h = setup();
    const context = { agentId: 'Nova', topicId: 't1' };
    h.effects.onLive({ type: 'start', messageId: 'r1', context });
    h.finish(reply());
    h.effects.onLive({ type: 'discard', messageId: 'r1' });
    assert.deepEqual(h.events.map(e => e.type), ['start', 'end']);
});

test('the view client reports the visible reply live text in order', async () => {
    const topic = { ownerType: 'agent', ownerId: 'Nova', topicId: 't1' };
    const frames = [
        { reset: true, turns: [{ id: 'r1', topic, phase: 'streaming', append: [{ text: '你' }] }] },
        { changes: [{ topic, upsert: { id: 'r1', content: '你好', finishReason: 'completed' } }],
            turns: [{ id: 'r1', phase: 'completed', append: [{ text: '好' }] }] },
    ];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(frames.map(f => `data:${JSON.stringify(f)}\n\n`).join(''));
    const live = [];
    let done;
    const ended = new Promise(resolve => { done = resolve; });
    const noop = () => {};
    const client = createChatCoreClient({
        api: { chatCoreView: async () => ({ success: true, url: 'http://test', token: '' }) },
        getScope: () => ({ itemType: 'agent', itemId: 'Nova', topicId: 't1' }),
        describe: () => ({}),
        stream: { startStreamingMessage: noop, appendStreamChunk: noop, projectStreamTerminal: noop, discardStreamingMessage: noop },
        history: { sync: noop, settled: noop, remove: noop },
    });
    client.onTurn(event => { live.push([event.type, event.chunk ?? null]); if (event.type === 'end') done(); });
    try {
        client.watch();
        await ended;
        assert.deepEqual(live, [['start', null], ['data', '你'], ['data', '好'], ['end', null]]);
    } finally {
        client.dispose();
        globalThis.fetch = realFetch;
    }
});
