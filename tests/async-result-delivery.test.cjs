'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAsyncResultDelivery } = require('../modules/services/asyncResultDelivery');
const { createTopicSubmission } = require('../modules/services/topicSubmission');

const NOW = 1798000000000;
const scopes = {
    'agent:nova:topic_1': { itemType: 'agent', itemId: 'nova', topicId: 'topic_1' },
    'group:team:topic_g': { itemType: 'group', itemId: 'team', topicId: 'topic_g' },
};
const resolver = {
    resolve: async ({ topicId, itemId, itemType }) => {
        const scope = scopes[`${itemType}:${itemId}:${topicId}`];
        if (!scope) throw new Error(`未找到话题: ${topicId}`);
        return { scope };
    },
};
const placeholder = (taskId, plugin = 'AsyncToolRunner') => `{{VCP_ASYNC_RESULT::${plugin}::${taskId}}}`;
const dispatched = (taskId, extra = {}) => ({ id: `r-${taskId}`, role: 'assistant', content: `任务已提交。\n${placeholder(taskId)}`, timestamp: NOW - 5000, ...extra });
const push = (taskId, extra = {}) => ({ type: 'plugin_callback_notification', data: { requestId: taskId, pluginName: 'AsyncToolRunner', status: 'Succeed', message: '完成', ...extra } });

/** 临时 UserData：histories 为 { '条目/话题': 消息数组 }。 */
function fixture({ histories = {}, answers = [], submission } = {}) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-result-'));
    const write = (key, history) => {
        const [itemId, topicId] = key.split('/');
        const dir = path.join(userDataDir, itemId, 'topics', topicId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history));
    };
    for (const [key, history] of Object.entries(histories)) write(key, history);
    const submitted = [];
    const timers = [];
    const delivery = createAsyncResultDelivery({
        submission: submission || {
            submit: async request => {
                submitted.push(request);
                const answer = answers.shift();
                if (answer) throw Object.assign(new Error(answer), { code: answer });
                return { success: true };
            },
        },
        resolver, userDataDir, logger: { warn() {} }, now: () => Date.now(),
        schedule: (fn, ms) => { timers.push({ fn, ms }); return null; },
    });
    return { delivery, submitted, timers, write, cleanup: () => fs.rmSync(userDataDir, { recursive: true, force: true }) };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('推送到达：按历史里的占位符找到派出它的话题，作为后台任务的来信交过去并请回复', async t => {
    const { delivery, submitted, cleanup } = fixture({ histories: { 'nova/topic_1': [{ id: 'u1', role: 'user', content: '跑一下' }, dispatched('atr-1')] } });
    t.after(cleanup);
    assert.equal(delivery.handlePush(push('atr-1')), true);
    await settle();
    assert.equal(submitted.length, 1);
    const [request] = submitted;
    assert.deepEqual(request.scope, scopes['agent:nova:topic_1']);
    assert.equal(request.triggerPolicy, 'reply');
    assert.equal(request.unlessSent, true);
    assert.equal(request.message.role, 'assistant');
    assert.equal(request.message.name, '后台任务');
    assert.match(request.message.id, /^msg_async_[a-f0-9]{32}$/);
    assert.doesNotMatch(request.message.content, /完成$/, '结果正文由服务器换入占位符，不在来信里重复');
    assert.deepEqual(request.message._metadata.asyncResult, { pluginName: 'AsyncToolRunner', taskId: 'atr-1', status: 'Succeed' });
    assert.match(request.invitePrompt, /AsyncToolRunner（任务 atr-1）已完成/);
    assert.equal(request.dispatch.key, 'async-result:AsyncToolRunner:atr-1');
});

test('不是从话题派出的、用户转述的占位符、已有来信的：不投递', async t => {
    const letter = { id: 'msg_async_x', role: 'assistant', content: '…', _metadata: { asyncResult: { pluginName: 'AsyncToolRunner', taskId: 'atr-3' } } };
    const { delivery, submitted, timers, cleanup } = fixture({ histories: {
        'nova/topic_1': [{ id: 'u1', role: 'user', content: `看看 ${placeholder('atr-2')}` }, dispatched('atr-3'), letter],
    } });
    t.after(cleanup);
    delivery.handlePush(push('atr-2'));
    delivery.handlePush(push('atr-3'));
    await settle();
    assert.equal(submitted.length, 0);
    assert.equal(timers.length, 1, '还找不到的（atr-2）稍后再找一次；已有来信的不再找');
    assert.equal(delivery.handlePush({ type: 'plugin_callback_notification', data: { requestId: '../x', pluginName: 'AsyncToolRunner' } }), false);
    assert.equal(delivery.handlePush({ type: 'vcp_log', data: {} }), false);
});

test('结果先于占位符到（派出它的回复还没写进历史）：稍后再找，写进历史后送达', async t => {
    const { delivery, submitted, timers, write, cleanup } = fixture({ histories: { 'nova/topic_1': [{ id: 'u1', role: 'user', content: '跑一下' }] } });
    t.after(cleanup);
    delivery.handlePush(push('atr-4'));
    await settle();
    assert.equal(submitted.length, 0);
    assert.deepEqual(timers.map(timer => timer.ms), [30000]);
    write('nova/topic_1', [{ id: 'u1', role: 'user', content: '跑一下' }, dispatched('atr-4')]);
    timers.shift().fn();
    await settle();
    assert.equal(submitted.length, 1);
    assert.equal(timers.length, 0);
});

test('交不成的过一会儿用同一消息标识与回执键再交', async t => {
    const { delivery, submitted, timers, cleanup } = fixture({ answers: ['CORE_UNAVAILABLE'], histories: { 'nova/topic_1': [dispatched('atr-5')] } });
    t.after(cleanup);
    delivery.handlePush(push('atr-5'));
    await settle();
    timers.shift().fn();
    await settle();
    assert.equal(submitted.length, 2);
    assert.equal(submitted[1].message.id, submitted[0].message.id);
    assert.deepEqual(submitted[1].dispatch, submitted[0].dispatch);
    assert.equal(timers.length, 0);
});

test('群话题：请发出占位符的那位成员接着说', async t => {
    const { delivery, submitted, cleanup } = fixture({ histories: { 'team/topic_g': [dispatched('atr-6', { agentId: 'kerr', isGroupMessage: true })] } });
    t.after(cleanup);
    delivery.handlePush(push('atr-6'));
    await settle();
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].scope, scopes['group:team:topic_g']);
    assert.deepEqual(submitted[0].speakers, ['kerr']);
    assert.equal(submitted[0].message.isGroupMessage, true);
    assert.equal(submitted[0].message.groupId, 'team');
});

test('经 topicSubmission 交给核心：请求回复、带回执与 unlessSent；核心重放同一回执也算收下', async t => {
    const core = [];
    const submission = createTopicSubmission({
        getChatCore: () => ({ command: async (name, body) => { core.push(body); return { success: true, id: 'e1', replayed: core.length > 1 }; } }),
    });
    const { delivery, cleanup } = fixture({ submission, histories: { 'nova/topic_1': [dispatched('atr-7')] } });
    t.after(cleanup);
    delivery.handlePush(push('atr-7'));
    delivery.handlePush(push('atr-7'));
    await settle();
    assert.equal(core[0].trigger, 'reply');
    assert.equal(core[0].unlessSent, true);
    assert.match(core[0].prompt, /后台运行的 AsyncToolRunner/);
    assert.equal(core[0].receipt.key, 'async-result:AsyncToolRunner:atr-7');
    assert.deepEqual(core[1].receipt, core[0].receipt);
});
