'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const os = require('node:os');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');

test('host IPC enforces sender, queues group messages and hands single-chat submissions to the core', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-host-'));
    t.after(() => fs.remove(root));
    const scope = { itemType: 'group', itemId: 'g', topicId: 'topic_g' };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const file = queue.getHistoryPath(scope.itemId, scope.topicId);
    await fs.outputJson(file, [{ id: 'previous', timestamp: Date.now() + 1000 }]);
    const handlers = new Map();
    const events = [];
    const advances = [];
    const toCore = [];
    const contents = { id: 1, isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: {
            handle: (channel, handler) => handlers.set(channel, handler),
            removeHandler: channel => handlers.delete(channel),
        },
        advanceGroup: async request => { advances.push(request); },
        submitAgent: async request => { toCore.push(request); return { success: true, queued: true, entryId: 'core-entry' }; },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); });
    const invoke = (name, ...args) => handlers.get(`topic-admission:${name}`)({ sender: contents }, ...args);
    assert.equal((await handlers.get('topic-admission:list')({ sender: {} })).code, 'FORBIDDEN');
    // 单聊的占用、接续、推进确认已经没有入口
    for (const gone of ['acquire', 'release', 'relay', 'cancel-relay', 'ack', 'ready', 'fail', 'uncertain']) {
        assert.equal(handlers.has(`topic-admission:${gone}`), false, gone);
    }
    await host.service.acquire(scope, 'existing-round');
    const content = '发送'.repeat(1024);
    const attachments = [{ _fileManagerData: { imageFrames: ['AAAA'.repeat(65536)] } }];
    const pending = await invoke('submit', {
        scope, message: { id: 'withdraw', role: 'user', timestamp: 1, content: '不要发送' },
    });
    assert.equal((await invoke('withdraw', scope, pending.entryId)).success, true);
    await invoke('submit', {
        scope, message: { id: 'human', role: 'user', timestamp: 1, content, attachments }, triggerPolicy: 'reply',
    });
    const { entries: [preview] } = await invoke('list', scope);
    assert.deepEqual(events.filter(event => event.channel === 'topic-admission:changed').at(-1).payload, [preview]);
    assert.equal(preview.state, 'queued');
    assert.equal(preview.deferred, true);
    assert.equal(preview.message.id, 'human');
    assert.equal(preview.message.content, `${content.slice(0, 511)}…`);
    assert.equal(Object.hasOwn(preview.message, 'attachments'), false);
    assert.deepEqual(host.service.snapshot(scope)[0].message.attachments, attachments);
    await host.service.release(scope, 'existing-round');
    for (let i = 0; i < 100 && !advances.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(advances.length, 1);
    assert.deepEqual(Object.keys(advances[0]).sort(), ['automatic', 'invitePrompt', 'messageId', 'scope', 'token']);
    assert.equal(events.some(event => event.channel === 'topic-admission:advance'), false);
    const history = await fs.readJson(file);
    assert.deepEqual(history.map(message => message.id), ['previous', 'human']);
    assert.ok(history[1].timestamp > history[0].timestamp);
    assert.equal(history[1].content, content);
    assert.deepEqual(history[1].attachments, attachments);
    const committed = events.find(event => event.channel === 'topic-admission:committed').payload;
    assert.deepEqual(committed, { scope, messageId: 'human' });
    await host.service.release(scope, advances[0].token);
    assert.deepEqual((await invoke('list')).entries, []);

    // 单聊话题：原样转给聊天核心，旧排队不留任何痕迹
    const single = { itemType: 'agent', itemId: 'a', topicId: 'topic_a' };
    const request = { scope: single, message: { id: 'letter', role: 'assistant', content: 'hi' }, triggerPolicy: 'reply' };
    assert.deepEqual(await invoke('submit', request), { success: true, queued: true, entryId: 'core-entry' });
    assert.deepEqual(toCore, [request]);
    assert.deepEqual(host.service.snapshot(), []);
    assert.equal(await fs.pathExists(queue.getHistoryPath('a', 'topic_a')), false);
});
test('without a connected core a single-chat submission is refused, never queued in JS', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-host-'));
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const handlers = new Map();
    const contents = { id: 1, isDestroyed: () => false, send() {} };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler() {} },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
    const result = await handlers.get('topic-admission:submit')({ sender: contents }, {
        scope: { itemType: 'agent', itemId: 'a', topicId: 't' }, message: { id: 'm', role: 'user', content: 'x' },
    });
    assert.equal(result.success, false);
    assert.match(result.error, /聊天核心未接通/);
    assert.deepEqual(host.service.snapshot(), []);
});
test('旧版本留下的单聊排队原样留在日志里，不推进、不显示，核心接收后才去掉', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-legacy-'));
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const journalFile = path.join(root, 'TopicMessageQueue', 'pending.json');
    const single = { itemType: 'agent', itemId: 'a', topicId: 't' };
    const group = { itemType: 'group', itemId: 'g', topicId: 't' };
    await fs.outputJson(queue.getHistoryPath('a', 't'), []);
    await fs.outputJson(queue.getHistoryPath('g', 't'), []);
    const legacy = [
        { entryId: 'queued', scope: single, state: 'queued', triggerPolicy: 'reply', invitePrompt: 'p',
            message: { id: 'm1', role: 'user', content: '排着的', attachments: [{ name: 'a.png' }] } },
        { entryId: 'returned', scope: single, state: 'returned', message: { id: 'm2', role: 'user', content: '待退回' } },
        { entryId: 'running', scope: single, state: 'advancing', leaseToken: 'x', committed: true,
            message: { id: 'm3', role: 'user', content: '进行中' } },
    ];
    await fs.outputJson(journalFile, { version: 3, standaloneLeases: [{ scope: single, token: 'x' }], dispatchReceipts: [],
        entries: [...legacy, { entryId: 'g1', scope: group, state: 'queued', message: { id: 'gm', role: 'assistant', content: '群聊' } }] });
    const advances = [];
    const events = [];
    const contents = { id: 1, isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle() {}, removeHandler() {} },
        advanceGroup: async request => { advances.push(request); },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
    assert.deepEqual(host.service.legacyAgentEntries(), legacy);
    assert.deepEqual(host.service.snapshot().map(entry => entry.entryId), ['g1']);
    assert.deepEqual(host.service.returnedMessages(), []);
    assert.equal(host.service.hasActiveWork(), false);
    // 群聊的排队照常处理，每次写日志都带着单聊的旧条目
    assert.equal((await host.service.resume(group)).success, true);
    for (let i = 0; i < 100 && host.service.snapshot().length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual((await fs.readJson(journalFile)).entries, legacy);
    assert.deepEqual(await queue.read(single), []);
    assert.equal(advances.length, 0);
    await host.service.forgetLegacyAgentEntries(['queued', 'running']);
    assert.deepEqual((await fs.readJson(journalFile)).entries.map(entry => entry.entryId), ['returned']);
    assert.deepEqual(host.service.legacyAgentEntries().map(entry => entry.entryId), ['returned']);
});
for (const connected of [false, true]) {
    test(`group advancement ${connected ? 'uses host adapter' : 'pauses when disconnected'} without renderer dispatch`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-group-'));
        t.after(() => fs.remove(root));
        const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
        const scope = { itemType: 'group', itemId: 'g', topicId: 't' };
        await fs.outputJson(queue.getHistoryPath('g', 't'), []);
        const events = [];
        const calls = [];
        const contents = { id: 1, isDestroyed: () => false,
            send: (channel, payload) => events.push({ channel, payload }) };
        const host = await createTopicMessageAdmissionHost({
            appDataRoot: root, historyQueue: queue, validate: async () => {},
            getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
            ipcMain: { handle() {}, removeHandler() {} },
            advanceGroup: connected ? async (request, admission) => {
                calls.push(request);
                assert.equal((await admission.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
                await admission.release(scope, request.token);
            } : null,
        });
        t.after(async () => { await host.dispose(); await queue.dispose(); });
        await host.service.submit({
            scope, message: { id: 'visitor', role: 'assistant', content: 'hello' },
            triggerPolicy: 'reply',
        });
        const deadline = Date.now() + 3000;
        while (connected ? !(calls.length && !host.service.snapshot().length)
            : host.service.snapshot()[0]?.state !== 'failed') {
            assert.ok(Date.now() < deadline, 'group routing must reach its terminal admission state');
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal(events.some(event => event.channel === 'topic-admission:advance'), false);
        assert.equal((await queue.read(scope))[0].id, 'visitor');
        if (connected) {
            assert.equal(calls.length, 1);
            assert.deepEqual(host.service.snapshot(), []);
        } else {
            assert.equal(host.service.snapshot()[0].error, '群聊推进运行时尚未接通，已暂停');
            assert.equal(host.service.leases.size, 0);
        }
    });
}
test('assistant terminal IPC updates only its ID against latest history and refuses deleted topics', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-terminal-host-'));
    const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'users') });
    await queue.replace(scope, [
        { id: 'human', role: 'user', content: 'edited concurrently' },
        { id: 'reply', role: 'assistant', content: 'partial', feedback: 'preserve' },
    ]);
    const handlers = new Map();
    const contents = { id: 1, isDestroyed: () => false, send() {} };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler() {} },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
    const handler = handlers.get('topic-admission:persist-assistant');
    const invoke = message => handler({ sender: contents }, scope, message);
    const terminal = { id: 'reply', role: 'assistant', content: 'final', isThinking: false };
    assert.equal((await handler({ sender: {} }, scope, terminal)).code, 'FORBIDDEN');
    await queue.mutate(scope, history => [...history, { id: 'visitor', role: 'assistant', content: 'new visitor' }]);
    assert.equal((await invoke(terminal)).success, true);
    assert.equal((await invoke(terminal)).success, true);
    const history = await queue.read(scope);
    assert.deepEqual(history.map(message => message.id), ['human', 'reply', 'visitor']);
    assert.equal(history[0].content, 'edited concurrently');
    assert.equal(history[1].feedback, 'preserve');
    assert.equal(history[1].content, 'final');
    assert.equal((await invoke({ ...terminal, id: 'human' })).success, false);
    assert.equal((await invoke({ ...terminal, isPendingStream: true })).success, false);
    const directory = path.dirname(queue.getHistoryPath('a', 't'));
    await queue.run(scope, () => fs.remove(directory));
    assert.equal((await invoke(terminal)).success, false);
    assert.equal(await fs.pathExists(directory), false);
});

for (const mode of ['missing', 'wrong-token', 'thinking', 'ambiguous', 'valid']) {
    test(`reconcile host reads exact durable terminal evidence: ${mode}`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-reconcile-'));
        const scope = { itemType: 'group', itemId: 'g', topicId: 't' };
        const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'users') });
        const terminal = {
            id: 'terminal', role: 'assistant', admissionToken: 'lease',
            admissionTerminal: true, isThinking: false, content: 'saved',
        };
        const history = mode === 'missing' ? []
            : mode === 'wrong-token' ? [{ ...terminal, admissionToken: 'another' }]
            : mode === 'thinking' ? [{ ...terminal, isThinking: true }]
            : mode === 'ambiguous' ? [terminal, { ...terminal, id: 'duplicate' }]
            : [terminal];
        await queue.replace(scope, history);
        await fs.outputJson(path.join(root, 'TopicMessageQueue', 'pending.json'), {
            version: 1, entries: [{
                entryId: 'batch', scope, state: 'advancing', committed: true,
                commitStarted: true, leaseToken: 'lease',
                message: { id: 'human', role: 'user', content: 'question' },
            }],
        });
        const handlers = new Map();
        const events = [];
        const contents = { id: 1, isDestroyed: () => false,
            send: (channel, payload) => events.push({ channel, payload }) };
        const host = await createTopicMessageAdmissionHost({
            appDataRoot: root, historyQueue: queue, validate: async () => {},
            getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
            ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler() {} },
        });
        t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
        const handler = handlers.get('topic-admission:reconcile');
        assert.equal((await handler({ sender: {} }, scope, 'batch')).code, 'FORBIDDEN');
        assert.equal((await handler({ sender: contents }, { ...scope, topicId: 'wrong' }, 'batch')).code,
            'NOT_UNCONFIRMED');
        const result = await handler({ sender: contents }, scope, 'batch');
        assert.equal(result.code, 'NOT_UNCONFIRMED');
        assert.deepEqual(host.service.snapshot(scope), []);
        assert.equal((await host.service.acquire(scope, 'retry')).success, true);
        await host.service.release(scope, 'retry');
        assert.deepEqual(await queue.read(scope), history);
        assert.equal(events.some(event => event.channel === 'topic-admission:advance'), false);
        const journal = await fs.readJson(path.join(root, 'TopicMessageQueue', 'pending.json'));
        assert.equal(journal.entries.length, 0);
    });
}
