'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTopicSubmission, createTopicIdleGate } = require('../modules/services/topicSubmission');
const { createChatCoreHost } = require('../modules/services/chatCoreHost');

const single = { itemType: 'agent', itemId: 'Nova', topicId: 'topic_1' };
const group = { itemType: 'group', itemId: 'team', topicId: 'topic_g' };
const letter = { id: 'm1', role: 'assistant', name: 'Kerr', content: 'hi' };

function fixture(answer = { success: true, ok: true, id: 'entry-1' }) {
    const core = [], queued = [];
    const submission = createTopicSubmission({
        getChatCore: () => ({ command: async (name, body) => { core.push({ name, body }); return answer; } }),
    });
    return { submission, core, queued };
}

test('单聊话题的投递交给聊天核心，回执形状与旧排队相同', async () => {
    const { submission, core, queued } = fixture();
    const silent = await submission.submit({ scope: single, message: letter, requestId: 'req', invitePrompt: '不该带上' });
    assert.deepEqual(silent, { success: true, queued: true, entryId: 'entry-1' });
    assert.deepEqual(core[0], { name: 'submit', body: {
        topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 'topic_1' }, message: letter, trigger: 'none',
    } });
    await submission.submit({ scope: single, message: letter, triggerPolicy: 'reply', invitePrompt: '请回应' });
    assert.equal(core[1].body.trigger, 'reply');
    assert.equal(core[1].body.prompt, '请回应');
    await submission.submit({ scope: single, message: letter, triggerPolicy: 'reply' });
    assert.equal(Object.hasOwn(core[2].body, 'prompt'), false);
    assert.equal(Object.hasOwn(core[2].body, 'unlessSent'), false);
    await submission.submit({ scope: single, message: letter, triggerPolicy: 'reply', unlessSent: true });
    assert.equal(core[3].body.unlessSent, true);
    await submission.submit({ scope: single, message: letter, unlessSent: true });
    assert.equal(Object.hasOwn(core[4].body, 'unlessSent'), false, '不请求回复时无意义，不带');
    assert.equal(queued.length, 0);
});

test('群聊话题同样交给聊天核心，回执形状不变；邀请指令取群配置，不随投递带上', async () => {
    const { submission, core, queued } = fixture();
    const request = { scope: group, message: letter, triggerPolicy: 'reply', invitePrompt: 'invite' };
    assert.deepEqual(await submission.submit(request), { success: true, queued: true, entryId: 'entry-1' });
    assert.deepEqual(core, [{ name: 'submit', body: {
        topic: { ownerType: 'group', ownerId: 'team', topicId: 'topic_g' }, message: letter, trigger: 'reply',
    } }]);
    await submission.submit({ scope: group, message: letter });
    assert.equal(core[1].body.trigger, 'none');
    assert.equal(queued.length, 0);
});

test('群聊指定发言者和本次指令交给核心，仅在请求回复时生效', async () => {
    const { submission, core } = fixture();
    const options = { pinnedSpeakerId: 'Nova', turnInstruction: '回答问题', invitePrompt: 'invite' };
    const request = { scope: group, message: letter, ...options };
    await submission.submit({ ...request, triggerPolicy: 'reply' });
    assert.deepEqual(core[0].body.options, options);
    await submission.submit(request);
    assert.equal(Object.hasOwn(core[1].body, 'options'), false);
});

test('群聊的 speakers 只在请求回复时带上，提示随邀请带给他们', async () => {
    const { submission, core } = fixture();
    await submission.submit({ scope: group, message: letter, triggerPolicy: 'reply', speakers: ['Nova'], invitePrompt: '接着做' });
    assert.deepEqual(core[0].body.speakers, ['Nova']);
    assert.equal(core[0].body.prompt, '接着做');
    await submission.submit({ scope: group, message: letter, speakers: ['Nova'] });
    assert.equal(Object.hasOwn(core[1].body, 'speakers'), false);
    await submission.submit({ scope: single, message: letter, triggerPolicy: 'reply', speakers: ['Nova'] });
    assert.equal(Object.hasOwn(core[2].body, 'speakers'), false, '单聊不带');
});

test('核心没有接受或没有启动时抛出，由调用方保留原文；无效的消息不会发给核心', async () => {
    const refused = fixture({ success: false, error: '话题不存在或已删除', code: 'NOT_FOUND' });
    await assert.rejects(refused.submission.submit({ scope: single, message: letter }),
        error => error.message === '话题不存在或已删除' && error.code === 'NOT_FOUND');
    const offline = createTopicSubmission({ getChatCore: () => null });
    await assert.rejects(offline.submit({ scope: single, message: letter }), error => error.code === 'CORE_UNAVAILABLE');
    const { submission, core } = fixture();
    await assert.rejects(submission.submit({ scope: single, message: { role: 'assistant' } }), /Message id and role required/);
    await assert.rejects(submission.submit({ scope: single, message: { ...letter, role: 'system' } }), /Message id and role required/);
    await assert.rejects(submission.submit({ scope: single, message: letter, triggerPolicy: 'always' }), /Invalid trigger policy/);
    await assert.rejects(submission.submit({ scope: { itemType: 'agent' }, message: letter }), /投递目标无效/);
    assert.equal(core.length, 0);
});

test('归档前占住话题：单聊与群聊都向聊天核心占住、做完放开', async () => {
    let answer = { success: true, lease: 'lease-g' };
    const commands = [];
    const core = { command: async (name, body) => { commands.push([name, body]); return name === 'hold' ? answer : { success: true }; } };
    const gate = createTopicIdleGate({ getChatCore: () => core });
    const topic = { ownerType: 'agent', ownerId: 'Nova', topicId: 'topic_1' };
    const groupTopic = { ownerType: 'group', ownerId: 'team', topicId: 'topic_g' };
    assert.equal(await gate.withIdleTopic(group, () => 'moved'), 'moved');
    assert.deepEqual(commands, [['hold', { topic: groupTopic }], ['release', { topic: groupTopic, lease: 'lease-g' }]]);
    commands.length = 0;
    answer = { success: false, code: 'CONFLICT', error: '话题正在回复' };
    await assert.rejects(gate.withIdleTopic(group, () => assert.fail('一轮群聊没完时不执行')), error => error.code === 'TOPIC_BUSY');
    commands.length = 0;
    await assert.rejects(gate.withIdleTopic(single, () => assert.fail('忙时不执行')), error => error.code === 'TOPIC_BUSY');
    assert.deepEqual(commands, [['hold', { topic }]]);
    answer = { success: false, code: 'INTERNAL', error: '磁盘错误' };
    await assert.rejects(gate.withIdleTopic(single, () => assert.fail('占不住就不执行')), /磁盘错误/);
    // 占住之后才执行；成功、失败都放开。
    answer = { success: true, lease: 'lease-1' };
    commands.length = 0;
    assert.equal(await gate.withIdleTopic(single, async () => { commands.push('operation'); return 'archived'; }), 'archived');
    await assert.rejects(gate.withIdleTopic(single, async () => { throw new Error('搬不动'); }), /搬不动/);
    const release = ['release', { topic, lease: 'lease-1' }];
    assert.deepEqual(commands, [['hold', { topic }], 'operation', release, ['hold', { topic }], release]);
    // 核心没启动：没有事务可冲突，直接执行。
    answer = { success: false, code: 'CORE_UNAVAILABLE' };
    assert.equal(await gate.withIdleTopic(single, () => 'offline'), 'offline');
});

test('派工带上回执凭据，核心认出重发时如实带回', async () => {
    const { submission, core } = fixture({ success: true, ok: true, id: 'entry-1', replayed: true, queued: false });
    const dispatch = { key: 'k'.repeat(64), fingerprint: 'f'.repeat(64), extra: '不外传' };
    const accepted = await submission.submit({ scope: single, message: letter, triggerPolicy: 'reply', dispatch });
    assert.deepEqual(core[0].body.receipt, { key: dispatch.key, fingerprint: dispatch.fingerprint });
    assert.deepEqual(accepted, { success: true, queued: true, entryId: 'entry-1', replayed: true });
});

test('旧版本留下的单聊与群聊排队按话题交给核心，交成的才从日志去掉', async () => {
    const { importLegacyQueue } = require('../modules/services/legacyQueueImport');
    const entry = (entryId, topicId, id, more = {}) => ({
        entryId, scope: { itemType: 'agent', itemId: 'Nova', topicId }, message: { id, role: 'user', content: id },
        state: 'recovered', triggerPolicy: 'reply', invitePrompt: '', ...more,
    });
    const entries = [
        entry('e1', 't1', 'u1'), entry('e2', 't1', 'a1', { triggerPolicy: 'none', invitePrompt: '请回应' }),
        entry('e3', 't1', 'r1', { state: 'returned' }), entry('e4', 't2', 'r2', { state: 'returned' }),
        entry('e5', 'gone', 'u5'), entry('e6', 'down', 'u6'),
        entry('g1', 'tg', 'gu1', { scope: group, invitePrompt: '群里不带' }),
        // 同名的单聊与群聊话题各交各的
        entry('g2', 'topic_g', 'au1', { scope: { itemType: 'agent', itemId: 'team', topicId: 'topic_g' } }),
        { entryId: 'lease', kind: 'lease-diagnostic', scope: group }, { entryId: 'broken', scope: group },
    ];
    const commands = [];
    let saved = null;
    const store = { loadState: async () => ({ entries }), save: async kept => { saved = kept; } };
    const result = await importLegacyQueue({
        store,
        command: async (name, body) => {
            commands.push([name, body]);
            if (body.topic.topicId === 'gone') return { success: false, code: 'NOT_FOUND' };
            return body.topic.topicId === 'down' ? { success: false, code: 'CORE_UNAVAILABLE' } : { success: true };
        },
    });
    assert.deepEqual(commands[0], ['import', {
        topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 't1' },
        queue: [{ message: entries[0].message, trigger: 'reply' }, { message: entries[1].message, trigger: 'none', prompt: '请回应' }],
        returned: [{ message: entries[2].message }],
        paused: '旧版本留下的排队，等待继续',
    }]);
    assert.deepEqual(commands[1][1], { topic: { ownerType: 'agent', ownerId: 'Nova', topicId: 't2' }, queue: [], returned: [{ message: entries[3].message }] });
    assert.deepEqual(commands[4][1], {
        topic: { ownerType: 'group', ownerId: 'team', topicId: 'topic_g' },
        queue: [{ message: entries[6].message, trigger: 'reply' }], returned: [], paused: '旧版本留下的排队，等待继续',
    });
    assert.equal(commands[5][1].topic.ownerType, 'agent');
    assert.equal(commands.length, 6);
    assert.deepEqual(saved.map(item => item.entryId), ['e6'], '话题已不在的、不是消息的也去掉，核心没接到的留着');
    assert.deepEqual(result, { imported: 6, kept: 1 });
    const empty = { loadState: async () => ({ entries: [] }), save: assert.fail };
    assert.deepEqual(await importLegacyQueue({ store: empty, command: assert.fail }), { imported: 0, kept: 0 });
});

test('主进程从核心事件流得知话题忙不忙', async t => {
    let push;
    const frames = { async *[Symbol.asyncIterator]() {
        for (;;) {
            const frame = await new Promise(resolve => { push = resolve; });
            if (!frame) return;
            yield frame;
        }
    } };
    const host = createChatCoreHost({
        ipcMain: { handle() {} },
        getService: () => ({ client: { chatHostFrames: () => frames, chat: async () => ({ ok: true }) } }),
        getWindow: () => null,
        logger: { warn() {}, error() {} },
    });
    t.after(() => { host.stop(); push?.(null); });
    const seen = [];
    host.onFrame(frame => seen.push(frame));
    const send = async frame => {
        for (let i = 0; i < 100 && !push; i++) await new Promise(resolve => setImmediate(resolve));
        const deliver = push; push = null;
        deliver(frame);
        for (let i = 0; i < 100 && seen.at(-1) !== frame; i++) await new Promise(resolve => setImmediate(resolve));
    };
    const topic = { ownerType: 'agent', ownerId: 'Nova', topicId: 'topic_1' };
    assert.equal(host.isBusy(single), false);
    assert.equal(host.hasActiveWork(), false);
    await send({ reset: true, activity: [{ id: 'r1', topic, phase: 'streaming' }] });
    assert.equal(host.isBusy(single), true);
    assert.equal(host.isBusy({ itemId: 'nova', topicId: 'TOPIC_1' }), true, '话题的身份不分大小写');
    assert.equal(host.isBusy({ ...single, topicId: 'topic_2' }), false);
    assert.equal(host.hasActiveWork(), true);
    // 回复结束，但还有停着等用户处理的排队：话题仍算忙，退出不必拦
    await send({ activity: [], queues: [{ topic, queue: [{ id: 'e1', preview: 'x' }], returned: [], paused: '失败' }] });
    assert.equal(host.isBusy(single), true);
    assert.equal(host.hasActiveWork(), false);
    await send({ queues: [{ topic, queue: [], returned: [{ id: 'e2' }], paused: null }] });
    assert.equal(host.isBusy(single), true);
    await send({ queues: [{ topic, queue: [], returned: [], paused: null }] });
    assert.equal(host.isBusy(single), false);
    await send({ activity: [{ id: 'r2', topic, phase: 'waiting' }] });
    await send({ reset: true });
    assert.equal(host.isBusy(single), false, '重连后的第一帧重新给出全部状态');
});
