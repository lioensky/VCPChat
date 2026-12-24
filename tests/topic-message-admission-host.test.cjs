'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const os = require('node:os');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');

const tick = () => new Promise(resolve => setImmediate(resolve));
test('host IPC enforces sender, commits in admission order and acknowledges advancement', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-host-'));
    t.after(() => fs.remove(root));
    const scope = { itemType: 'agent', itemId: 'a', topicId: 'topic_a' };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const file = queue.getHistoryPath(scope.itemId, scope.topicId);
    await fs.outputJson(file, [{ id: 'previous', timestamp: Date.now() + 1000 }]);
    const handlers = new Map();
    const events = [];
    const contents = { id: 1, isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: {
            handle: (channel, handler) => handlers.set(channel, handler),
            removeHandler: channel => handlers.delete(channel),
        },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); });
    const invoke = (name, ...args) => handlers.get(`topic-admission:${name}`)({ sender: contents }, ...args);
    assert.equal((await handlers.get('topic-admission:list')({ sender: {} })).code, 'FORBIDDEN');
    await invoke('acquire', scope, 'existing-round');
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
    await invoke('release', scope, 'existing-round');
    for (let i = 0; i < 100 && !events.some(event => event.channel === 'topic-admission:advance'); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    const advance = events.find(event => event.channel === 'topic-admission:advance')?.payload;
    assert.ok(advance);
    const history = await fs.readJson(file);
    assert.deepEqual(history.map(message => message.id), ['previous', 'human']);
    assert.ok(history[1].timestamp > history[0].timestamp);
    assert.equal(history[1].content, content);
    assert.deepEqual(history[1].attachments, attachments);
    // 存盘通知带回已存的那条，界面据此核对刚发出的气泡
    const committed = events.find(event => event.channel === 'topic-admission:committed').payload;
    assert.deepEqual(committed, { scope, messageId: 'human', message: history[1] });
    assert.equal((await invoke('ack', advance.token)).success, true);
    await tick();
    assert.equal((await invoke('ack', advance.token)).code, 'STALE_REQUEST');
    assert.equal((await handlers.get('topic-admission:uncertain')({ sender: {} }, scope, advance.token, 'disk full')).code, 'FORBIDDEN');
    assert.equal((await invoke('uncertain', scope, 'old-token', 'late failure')).code, 'STALE_LEASE');
    assert.equal((await invoke('uncertain', scope, advance.token, 'disk full')).cleared, true);
    assert.deepEqual((await invoke('list', scope)).entries, []);
    assert.equal((await invoke('acquire', scope, 'retry')).success, true);
    assert.equal((await invoke('uncertain', scope, advance.token, 'late')).code, 'STALE_LEASE');
    assert.equal((await invoke('release', scope, 'retry')).success, true);
    assert.deepEqual((await invoke('list')).entries, []);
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
        const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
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
test('relay IPC admits silent letters on disk and dispatches exactly one continuation under main-window authority', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-relay-host-'));
    t.after(() => fs.remove(root));
    const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    await fs.outputJson(queue.getHistoryPath('a', 't'), [
        { id: 'old-terminal', role: 'assistant', content: 'tools returned',
            admissionToken: 'old', admissionTerminal: true },
    ]);
    const handlers = new Map(), events = [];
    const contents = { id: 1, isDestroyed: () => false,
        send: (channel, payload) => events.push({ channel, payload }) };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler() {} },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); });
    const invoke = (name, ...args) => handlers.get(`topic-admission:${name}`)({ sender: contents }, ...args);
    await invoke('acquire', scope, 'old');
    await invoke('submit', { scope,
        message: { id: 'silent-letter', role: 'assistant', content: 'new information' },
        triggerPolicy: 'none',
    });
    assert.equal((await handlers.get('topic-admission:relay')(
        { sender: {} }, scope, 'old', { saved: true })).code, 'FORBIDDEN');
    assert.equal((await invoke('relay', scope, 'old', { saved: false })).code, 'UNSAVED_TERMINAL');
    assert.equal((await invoke('relay', scope, 'old', { saved: true })).success, true);
    const deadline = Date.now() + 3000;
    while (!events.some(event => event.channel === 'topic-admission:advance')) {
        assert.ok(Date.now() < deadline, 'relay must dispatch');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    const advances = events.filter(event => event.channel === 'topic-admission:advance');
    assert.equal(advances.length, 1);
    assert.equal(advances[0].payload.continuation, true);
    assert.equal((await invoke('ack', advances[0].payload.token)).success, true);
    assert.deepEqual((await queue.read(scope)).map(message => message.id), ['old-terminal', 'silent-letter']);
    assert.equal((await invoke('relay', scope, 'old', { saved: true })).code, 'STALE_LEASE');
    assert.equal((await invoke('acquire', scope, 'intruder')).code, 'TOPIC_BUSY');
    await invoke('release', scope, advances[0].payload.token, { saved: true });
});
test('host cancellation IPC bypasses an awaited relay journal and persists pause without dispatch', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-relay-cancel-'));
    const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'users') });
    await queue.replace(scope, [{ id: 'terminal', role: 'assistant', admissionToken: 'old', admissionTerminal: true }]);
    const handlers = new Map(), events = [];
    const contents = { id: 1, isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const host = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler() {} },
    });
    t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
    const invoke = (name, ...args) => handlers.get(`topic-admission:${name}`)({ sender: contents }, ...args);
    await invoke('acquire', scope, 'old');
    await invoke('submit', { scope, message: { id: 'human', role: 'user', content: 'pending' } });
    let entered, unblock;
    const reached = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { unblock = resolve; });
    const save = host.service.store.save;
    let first = true;
    host.service.store.save = async (...args) => {
        if (first) { first = false; entered(); await gate; }
        return save(...args);
    };
    const relaying = invoke('relay', scope, 'old', { saved: true });
    await reached;
    assert.equal((await handlers.get('topic-admission:cancel-relay')(
        { sender: {} }, scope, 'old')).code, 'FORBIDDEN');
    assert.equal((await invoke('cancel-relay', scope, 'old')).accepted, true);
    unblock();
    assert.equal((await relaying).code, 'RELAY_CANCELLED');
    await tick();
    assert.equal(events.some(event => event.channel === 'topic-admission:advance'), false);
    assert.deepEqual((await queue.read(scope)).map(message => message.id), ['terminal']);
    const journal = await fs.readJson(path.join(root, 'TopicMessageQueue', 'pending.json'));
    assert.equal(journal.entries[0].state, 'recovered');
    assert.equal(journal.entries[0].relayFrom, 'old');
    assert.deepEqual(journal.standaloneLeases, []);
});

// 主窗换文档：同一个 webContents，旧文档的确认不能留下没人收尾的占用。
async function documentFixture(t) {
    const { EventEmitter } = require('node:events');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-doc-'));
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const scope = { itemType: 'agent', itemId: 'a', topicId: 'topic_a' };
    await fs.outputJson(queue.getHistoryPath('a', 'topic_a'), []);
    const handlers = new Map(), advances = [];
    const contents = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false,
        send: (channel, payload) => { if (channel === 'topic-admission:advance') advances.push(payload); } });
    const host = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler() {} }, logger: { warn() {}, error() {} } });
    t.after(async () => { await host.dispose(); await queue.dispose(); await fs.remove(root); });
    const until = async predicate => {
        const deadline = Date.now() + 3000;
        while (!predicate()) { assert.ok(Date.now() < deadline, 'timeout'); await new Promise(resolve => setTimeout(resolve, 5)); }
    };
    return { host, scope, advances, until,
        invoke: (name, ...args) => handlers.get(`topic-admission:${name}`)({ sender: contents }, ...args),
        claim: token => host.service.claimDispatch(token, contents),
        ask: id => handlers.get('topic-admission:submit')({ sender: contents }, { scope, message: { id, role: 'user', content: id }, triggerPolicy: 'reply' }),
        navigate: () => contents.emit('did-navigate', {}, 'file:///main.html') };
}

test('推进时窗口报告无法开始：这一轮和后面的排队都保留，点继续后重新推进', async t => {
    const f = await documentFixture(t);
    await f.invoke('ready');
    await f.ask('q1');
    await f.until(() => f.advances.length === 1);
    await f.ask('q2');
    assert.equal((await f.invoke('ack', f.advances[0].token, '服务地址未配置')).success, true);
    assert.deepEqual(f.host.service.snapshot(f.scope).map(({ message, state, error }) => [message.id, state, error]),
        [['q1', 'failed', '服务地址未配置'], ['q2', 'recovered', '上一轮未完成：服务地址未配置']]);
    await f.invoke('resume', f.scope);
    await f.until(() => f.advances.length === 2);
    assert.equal(f.advances[1].messageId, 'q1');
});

for (const acknowledged of [true, false]) {
    test(`推进${acknowledged ? '已确认' : '未确认'}但请求未发出时刷新：新文档就绪后原样再推进一次，排队不丢`, async t => {
        const f = await documentFixture(t);
        await f.invoke('ready');
        await f.ask('q1');
        await f.until(() => f.advances.length === 1);
        await f.ask('q2');
        const [first] = f.advances;
        if (acknowledged) assert.equal((await f.invoke('ack', first.token)).success, true);
        f.navigate();
        assert.equal(f.claim(first.token), null, '旧文档不能再发出');
        assert.equal((await f.invoke('ack', first.token)).code, 'STALE_REQUEST');
        await f.invoke('ready');
        assert.deepEqual(f.advances.map(a => [a.token, a.messageId]), [[first.token, 'q1'], [first.token, 'q1']]);
        assert.equal((await f.invoke('ack', first.token)).success, true);
        const claim = f.claim(first.token);
        assert.equal(claim.questionId, 'q1');
        assert.equal(f.claim(first.token), null, '只派发一次');
        claim.end();
        await f.invoke('release', f.scope, first.token, { saved: true });
        await f.until(() => f.advances.length === 3);
        assert.equal(f.advances[2].messageId, 'q2');
        f.navigate();
        await f.invoke('ready');
        assert.equal(f.advances.length, 4);
    });
}

test('重新生成、续写取得占用后刷新：随即归还，请求在途的等它结束；归宿主的不碰', async t => {
    const f = await documentFixture(t);
    const held = () => f.host.service.leases.size;
    await f.invoke('ready');
    for (const dispatched of [false, true]) {
        assert.equal(f.claim('regen'), null, '没有占用不能发出');
        assert.equal((await f.invoke('acquire', f.scope, 'regen')).success, true);
        const claim = dispatched ? f.claim('regen') : null;
        f.navigate();
        await f.invoke('ready');
        if (dispatched) {
            await new Promise(resolve => setTimeout(resolve, 20));
            assert.equal(held(), 1, '请求还在途');
            claim.end();
        }
        await f.until(() => held() === 0);
    }
    await f.invoke('acquire', f.scope, 'hosted');
    f.claim('hosted').toHost();
    f.navigate();
    await f.invoke('ready');
    assert.equal(held(), 1);
    await f.invoke('release', f.scope, 'hosted', { saved: true });
});

test('取得占用的日志写到一半刷新两次：回执作废并归还，不登记给新文档', async t => {
    const f = await documentFixture(t);
    await f.invoke('ready');
    const pending = f.invoke('acquire', f.scope, 'regen');
    for (let i = 0; i < 2; i++) { f.navigate(); await f.invoke('ready'); }
    assert.equal((await pending).code, 'STALE_REQUEST');
    await f.until(() => f.host.service.leases.size === 0);
    assert.equal((await f.invoke('acquire', f.scope, 'next')).success, true);
});

test('换文档后，旧文档标识的调用一律拒绝', async t => {
    const f = await documentFixture(t);
    await f.invoke('ready', 'one');
    assert.equal((await f.invoke('acquire', f.scope, 'regen', 'one')).success, true);
    f.navigate();
    await f.invoke('ready', 'two');
    await f.until(() => f.host.service.leases.size === 0);
    assert.equal((await f.invoke('acquire', f.scope, 'again', 'one')).code, 'STALE_REQUEST');
    assert.equal((await f.invoke('acquire', f.scope, 'again', 'two')).success, true);
    for (const call of [['release', f.scope, 'again', {}, 'one'], ['uncertain', f.scope, 'again', '', 'one'], ['ack', 'again', null, 'one'],
        ['persist-assistant', f.scope, { id: 'r', role: 'assistant', admissionToken: 'again' }, 'one']]) {
        assert.equal((await f.invoke(...call)).code, 'STALE_REQUEST', call[0]);
    }
    assert.equal(f.host.service.leases.size, 1);
});

test('发出前按了停止再刷新：不交给新文档重新生成，占用归还', async t => {
    for (const saved of [false, true]) {
        const f = await documentFixture(t);
        await f.invoke('ready');
        await f.ask('q1');
        await f.until(() => f.advances.length === 1);
        const [{ token }] = f.advances;
        await f.invoke('ack', token);
        if (!saved) f.host.service.stopLaunch(`admission_${token}`);
        else assert.equal((await f.invoke('persist-assistant', f.scope,
            { id: 'r', role: 'assistant', content: '', admissionToken: token })).success, true);
        f.navigate();
        await f.invoke('ready');
        await f.until(() => f.host.service.leases.size === 0);
        assert.equal(f.advances.length, 1);
        assert.equal(f.claim(token), null);
    }
});

test('重新推进后新文档报告失败：占用归还', async t => {
    const f = await documentFixture(t);
    await f.invoke('ready');
    await f.ask('q1');
    await f.until(() => f.advances.length === 1);
    await f.invoke('ack', f.advances[0].token);
    f.navigate();
    await f.invoke('ready');
    await f.invoke('ack', f.advances[0].token, '准备失败');
    await f.until(() => f.host.service.leases.size === 0);
});

test('文档加载期间轮到的消息等文档就绪再推进，不按超时清空', async t => {
    const f = await documentFixture(t);
    await f.invoke('ready');
    f.navigate();
    await f.ask('q1');
    await f.until(() => f.host.service.leases.size === 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(f.advances.length, 0);
    await f.invoke('ready');
    assert.equal(f.advances[0].messageId, 'q1');
});
