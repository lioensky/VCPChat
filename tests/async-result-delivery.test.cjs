'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAsyncResultDelivery, createAsyncResultLedger, WAKE_WINDOW_MS } = require('../modules/services/asyncResultDelivery');
const { createTopicSubmission } = require('../modules/services/topicSubmission');

const NOW = 1798000000000;
const topics = {
    'agent:nova:topic_1': { scope: { itemType: 'agent', itemId: 'nova', topicId: 'topic_1' } },
    'group:topic_g': { scope: { itemType: 'group', itemId: 'team', topicId: 'topic_g' }, config: { members: ['nova', 'kerr'] } },
};
const resolver = {
    resolve: async ({ topicId, itemId, itemType }) => {
        const found = topics[itemId ? `${itemType}:${itemId}:${topicId}` : `${itemType}:${topicId}`];
        if (!found) throw new Error(`未找到话题: ${topicId}`);
        return found;
    },
};
const item = (taskId, ageMs = 1000, extra = {}) => ({
    pluginName: 'AsyncToolRunner', taskId, status: 'Succeed', conversation: { agentId: 'nova', topicId: 'topic_1' }, publishedAt: NOW - ageMs, ...extra,
});

/** 服务器的未确认列表：确认过的不再列出。 */
function fixture({ results = [], answers = [], failAck = 0, submission, schedule } = {}) {
    const acked = [];
    const submitted = [];
    const ledger = {
        lists: 0,
        list: async () => {
            ledger.lists++;
            return { now: NOW, results: results.filter(r => !acked.includes(r.taskId)) };
        },
        acknowledge: async ({ taskId }) => {
            if (failAck-- > 0) throw new Error('offline');
            acked.push(taskId);
        },
    };
    const delivery = createAsyncResultDelivery({
        submission: submission || {
            submit: async request => {
                submitted.push(request);
                const answer = answers.shift();
                if (answer) throw Object.assign(new Error(answer), { code: answer });
                return { success: true };
            },
        },
        resolver, ledger, logger: { warn() {} }, now: () => NOW, ...(schedule ? { schedule } : {}),
    });
    return { delivery, ledger, acked, submitted, results };
}

test('同步：未确认的结果作为后台任务的来信交给发起的话题，核心收下后确认', async () => {
    const { delivery, submitted, acked } = fixture({ results: [item('atr-1')] });
    await delivery.sync();
    assert.equal(submitted.length, 1);
    const [request] = submitted;
    assert.deepEqual(request.scope, topics['agent:nova:topic_1'].scope);
    assert.equal(request.triggerPolicy, 'reply');
    assert.equal(request.unlessSent, true);
    assert.equal(request.message.role, 'assistant');
    assert.equal(request.message.name, '后台任务');
    assert.match(request.message.id, /^msg_async_[0-9a-f]{32}$/);
    assert.match(request.message.content, /^\[后台任务的发言\]:\n后台任务 AsyncToolRunner（任务 atr-1）已完成，结果已填入/);
    assert.deepEqual(request.message._metadata, {
        createdBy: 'plugin', isPluginReply: true, asyncResult: { pluginName: 'AsyncToolRunner', taskId: 'atr-1', status: 'Succeed' },
    });
    assert.match(request.invitePrompt, /^\[系统提示:\] /);
    assert.equal(request.dispatch.key, 'async-result:AsyncToolRunner:atr-1');
    assert.deepEqual(acked, ['atr-1']);
});

test('发布不超过 10 分钟的请求回复，更早的只放进话题', async () => {
    const { delivery, submitted } = fixture({ results: [item('short', 3 * 60e3), item('edge', WAKE_WINDOW_MS), item('long', WAKE_WINDOW_MS + 1)] });
    await delivery.sync();
    const by = Object.fromEntries(submitted.map(r => [r.message._metadata.asyncResult.taskId, r]));
    assert.equal(by.short.triggerPolicy, 'reply');
    assert.equal(by.edge.triggerPolicy, 'reply');
    assert.equal(by.long.triggerPolicy, 'none');
    assert.equal(by.long.invitePrompt, undefined);
    assert.equal(by.long.unlessSent, undefined);
    assert.equal(by.long.dispatch.key, 'async-result:AsyncToolRunner:long');
});

test('带发起对话的推送只当提醒；同步进行中再被叫，跑完再跑一遍，不并发', async () => {
    const results = [item('atr-1')];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const submitted = [];
    const { delivery, ledger } = fixture({ results, submission: { submit: async request => { submitted.push(request); await gate; } } });
    assert.equal(delivery.handlePush({ type: 'plugin_callback_notification', data: { status: 'Succeed' } }), false, '没有发起对话：只作通知');
    assert.equal(delivery.handlePush({ data: { ...item('atr-1'), requestId: 'atr-1' } }), true);
    await new Promise(resolve => setImmediate(resolve));
    results.push(item('atr-2'));
    const second = delivery.sync();
    delivery.handlePush({ data: { conversation: {} } });
    assert.equal(submitted.length, 1, '第一次还没交完，不并发');
    release();
    await second;
    assert.equal(ledger.lists, 2, '叫了两次也只补跑一遍');
    assert.deepEqual(submitted.map(r => r.message._metadata.asyncResult.taskId), ['atr-1', 'atr-2']);
});

test('交不成、确认没送到的，下次同步用同一消息标识与回执键再交', async () => {
    const ctx = fixture({ results: [item('atr-1'), item('atr-2')], answers: ['CORE_UNAVAILABLE'], failAck: 1 });
    await ctx.delivery.sync();
    assert.deepEqual(ctx.acked, [], 'atr-1 核心没收下、atr-2 确认没送到：都不算送达');
    await ctx.delivery.sync();
    assert.deepEqual(ctx.acked, ['atr-1', 'atr-2']);
    const keys = ctx.submitted.map(r => [r.message.id, r.dispatch.key, r.dispatch.fingerprint].join());
    assert.equal(keys[0], keys[2]);
    assert.equal(keys[1], keys[3]);
});

test('话题不存在、不属于发起的 Agent 或条目不合格：不投递、不确认', async () => {
    const { delivery, submitted, acked } = fixture({
        results: [
            item('t1', 0, { conversation: { agentId: 'kerr', topicId: 'topic_1' } }),
            item('t2', 0, { conversation: { agentId: 'nova', topicId: 'topic_gone' } }),
            item('t3', 0, { conversation: { agentId: 'stranger', topicId: 'topic_g' } }),
            item('../x'), item('t4', 0, { publishedAt: undefined }),
        ],
    });
    await delivery.sync();
    assert.equal(submitted.length, 0);
    assert.deepEqual(acked, []);
});

test('群话题：请发起的那位成员接着说', async () => {
    const { delivery, submitted } = fixture({ results: [item('g1', 0, { conversation: { agentId: 'kerr', topicId: 'topic_g' } })] });
    await delivery.sync();
    assert.deepEqual(submitted[0].scope, topics['group:topic_g'].scope);
    assert.deepEqual(submitted[0].speakers, ['kerr']);
    assert.equal(submitted[0].message.isGroupMessage, true);
});

test('经 topicSubmission 交给核心：请求回复、带回执与 unlessSent；核心重放同一回执也算收下', async () => {
    const core = [];
    const submission = createTopicSubmission({
        getChatCore: () => ({ command: async (name, body) => { core.push(body); return { success: true, id: 'e1', replayed: core.length > 1 }; } }),
    });
    const results = [item('atr-1')];
    const acked = [];
    const delivery = createAsyncResultDelivery({
        submission, resolver, logger: { warn() {} },
        ledger: { list: async () => ({ now: NOW, results }), acknowledge: async ({ taskId }) => { acked.push(taskId); } },
    });
    await delivery.sync();
    await delivery.sync();
    assert.equal(core[0].trigger, 'reply');
    assert.equal(core[0].unlessSent, true);
    assert.match(core[0].prompt, /后台运行的 AsyncToolRunner/);
    assert.equal(core[0].receipt.key, 'async-result:AsyncToolRunner:atr-1');
    assert.deepEqual(core[1].receipt, core[0].receipt);
    assert.deepEqual(acked, ['atr-1', 'atr-1']);
});

test('服务器接口：带聊天密钥；旧版服务器（404）或未配置时没有可取的', async () => {
    const calls = [];
    const ledger = createAsyncResultLedger({
        readSettings: async () => ({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions', vcpApiKey: 'k' }),
        fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return { ok: true, status: 200, json: async () => (url.endsWith('/undelivered') ? { now: NOW, results: [item('d-1')] } : { acknowledged: true }) };
        },
    });
    assert.deepEqual(await ledger.list(), { now: NOW, results: [item('d-1')] });
    await ledger.acknowledge({ pluginName: 'AgentAssistant', taskId: 'd-1' });
    assert.equal(calls[0].url, 'http://127.0.0.1:6005/v1/async-results/undelivered');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer k');
    assert.equal(calls[1].url, 'http://127.0.0.1:6005/v1/async-results/ack');
    assert.deepEqual(JSON.parse(calls[1].init.body), { pluginName: 'AgentAssistant', taskId: 'd-1' });

    const old = createAsyncResultLedger({ readSettings: async () => ({ vcpServerUrl: 'http://127.0.0.1:6005', vcpApiKey: 'k' }), fetchImpl: async () => ({ ok: false, status: 404 }) });
    assert.deepEqual((await old.list()).results, []);
    const unset = createAsyncResultLedger({ readSettings: async () => ({}), fetchImpl: async () => { throw new Error('不该请求'); } });
    assert.deepEqual((await unset.list()).results, []);
});

test('有条目没交成时稍后自己再同步一次，间隔逐次加倍；全部交成后不再安排', async () => {
    const timers = [];
    const schedule = (fn, ms) => { timers.push({ fn, ms }); return {}; };
    const ctx = fixture({ results: [item('atr-1')], answers: ['CORE_UNAVAILABLE', 'CORE_UNAVAILABLE'], schedule });
    await ctx.delivery.sync();
    assert.deepEqual(timers.map(t => t.ms), [30000]);
    await timers[0].fn();
    assert.deepEqual(timers.map(t => t.ms), [30000, 60000]);
    await timers[1].fn();
    assert.deepEqual(ctx.acked, ['atr-1']);
    assert.equal(timers.length, 2, '交成后不再安排重试');
});
