// 聊天核心回复结束后窗口这边的显示刷新：结束信号与实时正文两个来源都用假对象。
// 通知、自动命名、心流锁在主进程（tests/chat-reply-finish.test.cjs），窗口里不能再有。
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
    let topicsChanged = null;
    let selected = { type: 'agent', id: 'Nova' };
    let topicId = 't1';
    const target = new EventTarget();
    const events = [];
    target.addEventListener(CORE_REPLY_EVENT, event => events.push(event.detail));
    const effects = createChatCoreFinishEffects({
        api: {
            onChatCoreFinished: callback => { finished = callback; return () => { finished = null; }; },
            onAgentTopicsChanged: callback => { topicsChanged = callback; return () => { topicsChanged = null; }; },
        },
        repository: { getHistory: async () => [{}, {}, {}] },
        getSelectedItem: () => selected,
        setSelectedItem: next => { selected = next; calls.push(['selected', next]); },
        getTopicId: () => topicId,
        getTopicList: () => ({ noteTopicActivity: record('activity'), updateTopicMessageCount: record('count') }),
        getPressure: () => ({ setLiveStream: record('live'), refresh: record('refresh'), acceptPressureEvent: record('usage') }),
        target,
        reportError: record('error'),
        ...overrides,
    });
    return {
        effects, calls, events, target,
        named: name => calls.filter(call => call[0] === name).map(call => call.slice(1)),
        finish: value => finished(value),
        topics: value => topicsChanged(value),
        get selected() { return selected; },
        select: (item, topic) => { selected = item; topicId = topic; },
        get subscribed() { return Boolean(finished || topicsChanged); },
    };
}

const reply = (extra = {}) => ({
    id: 'r1', topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 't1' }, phase: 'completed',
    message: { id: 'r1', content: '你好', finishReason: 'completed' }, ...extra,
});

test('a completed reply refreshes the topic row and the count; nothing else is done in the window', async () => {
    const h = setup();
    h.finish(reply());
    await settle();
    assert.equal(h.named('activity')[0][0].topicId, 't1');
    assert.deepEqual(h.named('count'), [['t1', 3, { itemId: 'Nova', itemType: 'agent', isCurrent: true }]]);
    assert.deepEqual(h.events.map(e => e.type), ['end']);
    assert.deepEqual([...new Set(h.calls.map(call => call[0]))].sort(), ['activity', 'count', 'refresh']);
    h.effects.dispose();
    assert.equal(h.subscribed, false);
});

test('a title saved by the main process reaches the selected agent in the shape it already has', async () => {
    const h = setup();
    h.select({ type: 'agent', id: 'Nova', topics: [{ id: 't1', name: '新话题 1' }] }, 't1');
    h.topics({ itemType: 'agent', itemId: 'Other', topics: [{ id: 't1', name: '别人的' }] });
    h.topics({ itemType: 'group', itemId: 'Nova', topics: [{ id: 't1', name: '群的' }] });
    h.topics({ itemType: 'agent', itemId: 'Nova', topics: [{ id: 't1', name: '新话题 1' }] });
    assert.equal(h.named('selected').length, 0, 'unchanged names do not replace the selection');
    h.topics({ itemType: 'agent', itemId: 'Nova', topics: [{ id: 't1', name: '自动命名' }] });
    assert.deepEqual(h.selected, { type: 'agent', id: 'Nova', topics: [{ id: 't1', name: '自动命名' }] });

    h.select({ type: 'agent', id: 'Nova', config: { name: 'N', topics: [{ id: 't1', name: '新话题 1' }] } }, 't1');
    h.topics({ itemType: 'agent', itemId: 'Nova', topics: [{ id: 't1', name: '自动命名' }] });
    assert.deepEqual(h.selected.config, { name: 'N', topics: [{ id: 't1', name: '自动命名' }] });
    assert.equal(h.selected.topics, undefined);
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

test('a background topic gets its row refreshed without reading its history', async () => {
    const h = setup();
    h.finish(reply({ topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 'other' } }));
    await settle();
    assert.equal(h.named('activity')[0][0].topicId, 'other');
    assert.equal(h.named('count').length, 0);
});

test('cancelled and failed replies end the portrait as before', async () => {
    const h = setup();
    h.finish(reply({ phase: 'cancelled', message: { id: 'r1', content: '半', finishReason: 'cancelled' } }));
    h.finish(reply({ id: 'r2', phase: 'failed', message: null, error: '断了' }));
    await settle();
    assert.deepEqual(h.events.map(e => [e.type, e.messageId]), [['end', 'r1'], ['error', 'r2']]);
});

test('one failing refresh does not stop the others, and side or group topics are ignored', async () => {
    const h = setup({ getTopicList: () => ({ noteTopicActivity: () => { throw new Error('boom'); }, updateTopicMessageCount() {} }) });
    h.finish(reply({ topic: { ownerType: 'group', ownerId: 'G', topicId: 't1' } }));
    h.finish(reply({ topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 'sidechat_1700000000000_ab12' } }));
    assert.equal(h.calls.length, 0);
    h.finish(reply());
    await settle();
    assert.equal(h.named('error').length, 1);
    assert.equal(h.named('refresh').length, 1);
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

// 随应用带的两个侧栏插件靠“回复结束”刷新：只订阅聊天核心的结束通知。旧的流事件接口早已不在预加载里，不留那条死分支。
test('随附插件只订阅 chat-core:finished，不再引用已经没有的 onVCPStreamEvent', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const name of ['AgentSoulSideCard', 'GuanLanTerminal']) {
        const source = await readFile(new URL(`../VCPDistributedServer/Plugin/${name}/plugin.js`, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /onVCPStreamEvent|unsubStream/, name);
        assert.match(source, /onChatCoreFinished\?\.\(/, name);
    }
    const preload = await readFile(new URL('../preloads/api/chat.js', import.meta.url), 'utf8');
    assert.doesNotMatch(preload, /onVCPStreamEvent/);
});
