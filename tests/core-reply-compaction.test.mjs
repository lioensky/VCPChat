import test from 'node:test';
import assert from 'node:assert/strict';
import { compactForCore, createCorePrepareResponder } from '../modules/chat/coreReplyRequest.js';

const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
const history = [
    { id: 'u1', role: 'user', content: '开始' },
    { id: 'r1', role: 'assistant', content: '旧回复' },
    { id: 'r1_thinking', role: 'assistant', content: '', isThinking: true },
    { id: 'u2', role: 'user', content: '接着' },
];

// 假的窗口接口：历史放在内存里；记下压缩收到的参数与答复核心的内容。
function fixture({ stored = history, fail = null, compacts = true, acknowledged = { success: true } } = {}) {
    const state = { compactions: [], compacted: [], failures: [], errors: [] };
    const api = {
        async getChatHistory(...args) { state.read = args; return structuredClone(stored); },
        async chatCoreCompacted(...args) { state.compacted.push(args); return acknowledged; },
        async chatCorePrepareFailed(...args) { state.failures.push(args); },
    };
    const compact = compacts ? async ({ agentId, topicId, history: given, throughMessageId, replaces }) => {
        state.compactions.push({ agentId, topicId, throughMessageId, replaces, ids: given.map(message => message.id) });
        if (fail) throw new Error(fail);
    } : undefined;
    const answer = createCorePrepareResponder({
        api,
        reportError: (label, error) => state.errors.push([label, error.message]),
        prepare: request => compactForCore({ request, api, compact }),
    });
    return { state, answer };
}

test('压缩到核心指定的消息为止：思考占位不算，做完告诉核心', async () => {
    const { state, answer } = fixture();
    await answer({ topic, id: 'reply_1', kind: 'compact', through: 'r1', replaces: [] });
    assert.deepEqual(state.read, ['a', 't']);
    assert.deepEqual(state.compactions, [{ agentId: 'a', topicId: 't', throughMessageId: 'r1', replaces: [], ids: ['u1', 'r1', 'u2'] }]);
    assert.deepEqual(state.compacted, [[topic, 'reply_1']]);
    assert.deepEqual(state.failures, []);
});

test('through 为 null 或没给：压缩整段历史', async () => {
    for (const request of [{ through: null }, {}]) {
        const { state, answer } = fixture();
        await answer({ topic, id: 'reply_1', kind: 'compact', ...request });
        assert.equal(state.compactions[0].throughMessageId, null);
        assert.equal(state.compacted.length, 1);
    }
});

test('重新回复要换掉的消息当作不存在', async () => {
    const { state, answer } = fixture();
    await answer({ topic, id: 'reply_1', kind: 'compact', through: 'u1', replaces: ['r1', 'u2'] });
    assert.deepEqual(state.compactions[0].ids, ['u1']);
    assert.equal(state.compactions[0].throughMessageId, 'u1');
    assert.deepEqual(state.compactions[0].replaces, ['r1', 'u2']);
});

test('压缩失败：原因报给核心，不说压缩好了', async () => {
    const { state, answer } = fixture({ fail: '摘要模型不可用' });
    await answer({ topic, id: 'reply_1', kind: 'compact', through: null });
    assert.deepEqual(state.compacted, []);
    assert.deepEqual(state.failures, [[topic, 'reply_1', '自动压缩失败：摘要模型不可用']]);
    assert.deepEqual(state.errors, [['[ChatCore] context not compacted', '自动压缩失败：摘要模型不可用']]);
});

test('窗口没有压缩能力或读不到历史：同样报给核心', async () => {
    const without = fixture({ compacts: false });
    await without.answer({ topic, id: 'reply_1', kind: 'compact', through: null });
    assert.deepEqual(without.state.failures, [[topic, 'reply_1', '上下文需要先压缩，但当前窗口无法压缩']]);

    const unreadable = fixture({ stored: { error: '话题不存在' } });
    await unreadable.answer({ topic, id: 'reply_2', kind: 'compact', through: null });
    assert.deepEqual(unreadable.state.compactions, []);
    assert.deepEqual(unreadable.state.failures, [[topic, 'reply_2', '话题不存在']]);
});

test('不是压缩的 prepare 不归这里：不读历史、不答复', async () => {
    const { state, answer } = fixture();
    assert.equal(answer({ topic, id: 'reply_1' }), undefined);
    assert.equal(answer({ topic, id: 'reply_2', kind: 'build' }), undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.read, undefined);
    assert.deepEqual([state.compactions, state.compacted, state.failures], [[], [], []]);
});

test('同一请求在压缩期间被再次给出：只压缩一次、只答复一次；做完后可以再来', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const calls = [];
    const compacted = [];
    const api = {
        async getChatHistory() { return structuredClone(history); },
        async chatCoreCompacted(...args) { compacted.push(args); return { success: true }; },
        async chatCorePrepareFailed() { assert.fail('不该报失败'); },
    };
    const answer = createCorePrepareResponder({
        api,
        prepare: request => compactForCore({ request, api, compact: async () => { calls.push(request.id); await gate; } }),
    });
    const request = { topic, id: 'reply_1', kind: 'compact', through: null };
    const first = answer(request);
    // 重连后核心再给一遍，刷新窗口后也会从主进程补问一遍。
    assert.equal(answer({ ...request }), first);
    const other = answer({ ...request, id: 'reply_2' });
    assert.notEqual(other, first);
    release();
    await Promise.all([first, other]);
    assert.deepEqual(calls, ['reply_1', 'reply_2']);
    assert.deepEqual(compacted, [[topic, 'reply_1'], [topic, 'reply_2']]);
    await answer(request);
    assert.deepEqual(calls, ['reply_1', 'reply_2', 'reply_1']);
});
