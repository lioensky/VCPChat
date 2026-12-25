import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCoreReply, createCorePrepareResponder, CONTINUE_TASK_PROMPT } from '../modules/chat/coreReplyRequest.js';

const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
const checkpoint = { id: 'cp', role: 'user', content: '摘要', contextCompaction: { checkpoint: '摘要' } };
const long = (id, role = 'assistant') => ({ id, role, content: '旧'.repeat(900) });

// 假的窗口接口：历史放在内存里，压缩把截止楼层之前的内容换成一条快照；sendToVCP 记下交给核心的请求。
function fixture({ history, limit = 500, compaction = true, fail = null, compacts = true }) {
    const state = { history: structuredClone(history), sent: [], compactions: [], extended: [], failures: [] };
    const api = {
        async getAgentConfig() { return { name: 'A', model: 'm', contextTokenLimit: limit, systemPrompt: '' }; },
        async getChatHistory() { return structuredClone(state.history); },
        async sendToVCP(...args) { state.sent.push(args); return { streamingStarted: true }; },
        async chatCorePreparing(...args) { state.extended.push(args); },
        async chatCorePrepareFailed(...args) { state.failures.push(args); },
    };
    const compact = async ({ agentId, topicId, history: given, throughMessageId }) => {
        state.compactions.push({ agentId, topicId, throughMessageId, ids: given.map(message => message.id) });
        if (fail) throw new Error(fail);
        if (!compacts) return;
        const through = throughMessageId === null ? state.history.length
            : state.history.findIndex(message => message.id === throughMessageId) + 1;
        state.history = [checkpoint, ...state.history.slice(through)];
    };
    const settings = { vcpServerUrl: 'http://vcp.test', enableContextCompaction: compaction };
    const prepare = request => prepareCoreReply({ request: { topic, ...request }, api, settings, compact });
    return { state, api, prepare };
}
const sentMessages = state => state.sent[0].find(Array.isArray);
const sentText = state => JSON.stringify(sentMessages(state));

test('核心要求压缩的接续：先压缩整段历史，再用快照组装请求', async () => {
    const { state, prepare } = fixture({ history: [{ id: 'u1', role: 'user', content: '开始' }, long('r1')], limit: 100000 });
    await prepare({ id: 'reply_1', continuation: true, compress: true });
    assert.deepEqual(state.compactions, [{ agentId: 'a', topicId: 't', throughMessageId: null, ids: ['u1', 'r1'] }]);
    // 核心已经给了 15 分钟，不必再申请。
    assert.equal(state.extended.length, 0);
    assert.equal(state.sent.length, 1);
    const text = sentText(state);
    assert.ok(text.includes('摘要') && text.includes(CONTINUE_TASK_PROMPT));
    assert.ok(!text.includes('旧旧旧'));
});

test('核心要求压缩而队首是用户消息：只压缩到它之前，用户消息原样发出', async () => {
    const { state, prepare } = fixture({
        history: [{ id: 'u1', role: 'user', content: '开始' }, long('r1'), { id: 'u2', role: 'user', content: '插话' }],
        limit: 100000,
    });
    await prepare({ id: 'reply_2', answers: 'u2', compress: true });
    assert.equal(state.compactions[0].throughMessageId, 'r1');
    assert.deepEqual(state.history.map(message => message.id), ['cp', 'u2']);
    const text = sentText(state);
    assert.ok(text.includes('摘要') && text.includes('插话') && !text.includes('旧旧旧'));
});

test('普通请求在组装时核对预算：接近上限先申请延时、压缩，再组装', async () => {
    const { state, prepare } = fixture({ history: [long('r0'), { id: 'u1', role: 'user', content: '你好' }] });
    await prepare({ id: 'reply_3', answers: 'u1' });
    assert.deepEqual(state.extended, [[topic, 'reply_3']]);
    assert.equal(state.compactions[0].throughMessageId, 'r0');
    assert.ok(sentText(state).includes('你好') && !sentText(state).includes('旧旧旧'));
});

test('预算充足或未开启压缩时不压缩', async () => {
    const roomy = fixture({ history: [{ id: 'r0', role: 'assistant', content: '短' }, { id: 'u1', role: 'user', content: '你好' }] });
    await roomy.prepare({ id: 'reply_4', answers: 'u1' });
    assert.equal(roomy.state.compactions.length, 0);
    assert.equal(roomy.state.sent.length, 1);

    const off = fixture({ history: [long('r0'), { id: 'u1', role: 'user', content: '你好' }], compaction: false });
    await off.prepare({ id: 'reply_5', answers: 'u1', compress: true });
    assert.equal(off.state.compactions.length, 0);
    assert.ok(sentText(off.state).includes('旧旧旧'));
});

test('压缩失败、压缩后仍超限、本轮单独就超限：都不发请求并给出原因', async () => {
    const failed = fixture({ history: [long('r0')], fail: '压缩模型不可用' });
    await assert.rejects(failed.prepare({ id: 'reply_6', continuation: true, compress: true }), /自动压缩失败：压缩模型不可用/);
    assert.equal(failed.state.sent.length, 0);

    const useless = fixture({ history: [long('r0'), long('r1')], compacts: false });
    await assert.rejects(useless.prepare({ id: 'reply_7', continuation: true, compress: true }), /压缩后的请求估算 \d+ token，超过上限 500/);
    assert.equal(useless.state.sent.length, 0);

    const huge = fixture({ history: [long('r0'), long('u1', 'user')] });
    await assert.rejects(huge.prepare({ id: 'reply_8', answers: 'u1' }), /本轮内容.*超过上限 500/);
    assert.equal(huge.state.compactions.length, 0);
});

test('答复 prepare：失败报给核心；同一请求在压缩期间重复给出只做一次', async () => {
    const failures = [];
    const api = { async chatCorePrepareFailed(...args) { failures.push(args); } };
    let release;
    const runs = [];
    const answer = createCorePrepareResponder({
        api,
        prepare: request => {
            runs.push(request.id);
            return new Promise((_, reject) => { release = () => reject(new Error('自动压缩失败：超时')); });
        },
    });
    const request = { topic, id: 'reply_9', compress: true };
    const first = answer(request);
    const second = answer({ ...request });
    await Promise.resolve();
    assert.deepEqual(runs, ['reply_9']);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(failures, [[topic, 'reply_9', '自动压缩失败：超时']]);
    // 核心暂停后用户继续，会带着同一标识或新标识再来：上一轮结束后照常重做。
    answer(request);
    await Promise.resolve();
    assert.equal(runs.length, 2);
    release();
});
