'use strict';

// 回复结束之后的事在主进程做：窗口不在也做，且每条回复只做一次（重连、程序重启都不重做、不漏做）。
// 全用假件：假的核心事件、假的通知与命名，账本用临时目录里的真文件。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createChatReplyFinish } = require('../modules/services/chatReplyFinish');
const { createReplyEffectsLedger } = require('../modules/services/replyEffectsLedger');
const { createFlowlockService } = require('../modules/services/flowlockService');
const { registerFlowlockIpc } = require('../modules/ipc/flowlockHandlers');
const { parse } = require('../Flowlockmodules/flowlock-protocol');

const quiet = { error() {}, warn() {}, log() {} };
const TOPIC = { ownerType: 'agent', ownerId: 'a1', topicId: 't1' };
const saved = (id, content = '做完了', finishReason = 'completed') => ({ id, role: 'assistant', content, finishReason });

async function ledgerFile(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-reply-finish-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return path.join(dir, 'ChatCoreEffects', 'ledger.json');
}

/** 一次“程序运行”：同一个账本文件上新起一套主进程对象。window 为 null 表示没有窗口。 */
function boot(file, { window = null, histories = {}, effects = {}, ledger = null } = {}) {
    const calls = { notify: [], title: [], flowlock: [], sent: [] };
    const finishListeners = new Set();
    const frameListeners = new Set();
    const core = {
        onFinished(listener) { finishListeners.add(listener); return () => finishListeners.delete(listener); },
        onFrame(listener) { frameListeners.add(listener); return () => frameListeners.delete(listener); },
    };
    const finish = createChatReplyFinish({
        core,
        ledger: ledger || createReplyEffectsLedger({ file, logger: quiet }),
        flowlock: { settle: async outcome => { calls.flowlock.push(outcome); await effects.flowlock?.(); } },
        autoTitle: { attempt: async target => { calls.title.push(target); await effects.title?.(); return { titled: true }; } },
        notify: async payload => { calls.notify.push(payload); await effects.notify?.(); return { sent: true }; },
        readHistory: async topic => histories[`${topic.ownerId}/${topic.topicId}`] || [],
        send: (channel, payload) => { if (window) window.push([channel, payload]); calls.sent.push(channel); },
        logger: quiet,
    });
    return {
        finish, calls,
        finished: async payload => { for (const listener of finishListeners) listener(payload); await finish.idle(); },
        frame: async frame => { for (const listener of frameListeners) listener(frame); await new Promise(resolve => setImmediate(resolve)); await finish.idle(); },
    };
}

test('回复在没有窗口时结束：通知、自动命名、心流锁照做，各一次', async t => {
    const app = boot(await ledgerFile(t));
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', error: null, message: saved('reply_1'), pressure: null });

    assert.deepEqual(app.calls.notify, [{
        status: 'completed', messageId: 'reply_1', context: { agentId: 'a1', topicId: 't1' },
        content: '做完了', error: null, isActiveTopic: false,
    }]);
    assert.deepEqual(app.calls.title, [{ agentId: 'a1', topicId: 't1' }]);
    assert.equal(app.calls.flowlock.length, 1);
    assert.equal(app.calls.flowlock[0].message.id, 'reply_1');

    // 事件流重连后核心再给一遍同一条的结束：什么都不重做
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', error: null, message: saved('reply_1'), pressure: null });
    assert.equal(app.calls.notify.length, 1);
    assert.equal(app.calls.title.length, 1);
    assert.equal(app.calls.flowlock.length, 1);
});

test('程序重启后同一条回复的结束再来：不重复命名、不重复通知', async t => {
    const file = await ledgerFile(t);
    const first = boot(file);
    await first.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    assert.equal(first.calls.notify.length, 1);

    const second = boot(file);
    await second.frame({ reset: true, turns: [{ id: 'reply_1', topic: TOPIC, phase: 'completed', settled: { message: saved('reply_1') } }] });
    await second.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    assert.deepEqual(second.calls, { notify: [], title: [], flowlock: [], sent: [] });
});

test('见过开头、没等到结局就退出的回复：重启后从历史找回结局补做一次；核心还带着的等它的结束帧', async t => {
    const file = await ledgerFile(t);
    const first = boot(file);
    await first.frame({ turns: [{ id: 'reply_1', topic: TOPIC, phase: 'waiting' }, { id: 'reply_2', topic: TOPIC, phase: 'streaming' }] });
    assert.deepEqual(first.calls.notify, []);

    // 重启：reply_1 已经存进历史（退出前存好、结束帧没来得及处理）；reply_2 由核心恢复，还在事件流里
    const histories = { 'a1/t1': [{ id: 'u1', role: 'user', content: 'q' }, saved('reply_1', '退出前存好的')] };
    const second = boot(file, { histories });
    await second.frame({ reset: true, turns: [{ id: 'reply_2', topic: TOPIC, phase: 'streaming' }] });
    assert.deepEqual(second.calls.notify.map(call => [call.messageId, call.status, call.content]), [['reply_1', 'completed', '退出前存好的']]);
    assert.deepEqual(second.calls.title, [{ agentId: 'a1', topicId: 't1' }]);
    assert.equal(second.calls.flowlock.length, 1);

    // reply_2 的结局照常从事件流来：一次
    await second.finished({ id: 'reply_2', topic: TOPIC, phase: 'failed', error: '程序异常退出', message: saved('reply_2', '半截', 'failed') });
    assert.deepEqual(second.calls.notify.map(call => [call.messageId, call.status]), [['reply_1', 'completed'], ['reply_2', 'failed']]);

    // 再重启一次：都处理过了
    const third = boot(file, { histories });
    await third.frame({ reset: true, turns: [] });
    assert.deepEqual(third.calls.notify, []);
});

test('没看到结局的回复（核心重启、视图已清除）：历史里有就按存下的结局，没有才算失败', async t => {
    const histories = { 'a1/t1': [saved('reply_1', '其实完成了')] };
    const app = boot(await ledgerFile(t), { histories });
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'failed', error: '回复结果未知', message: null, lost: true });
    assert.deepEqual(app.calls.notify.map(call => [call.status, call.content, call.error]), [['completed', '其实完成了', null]]);
    assert.equal(app.calls.title.length, 1);

    await app.finished({ id: 'reply_9', topic: TOPIC, phase: 'failed', error: '聊天核心已重启', message: null, lost: true });
    assert.deepEqual(app.calls.notify.at(-1), {
        status: 'failed', messageId: 'reply_9', context: { agentId: 'a1', topicId: 't1' },
        content: '', error: '聊天核心已重启', isActiveTopic: false,
    });
    assert.equal(app.calls.title.length, 1, 'a failed reply is not named');
});

// 结局一步一记：程序在任何一步被强行结束，重启后接着做。通知不能重做（先记后做），命名与心流锁可以重做（先做后记）。
const never = () => new Promise(() => {});
const until = async (check, label) => {
    for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    assert.fail(`等不到：${label}`);
};
const stepsOnDisk = async (file, id) => JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{}')).open?.[id]?.steps || [];

test('通知已弹出、命名与心流锁做到一半时程序被强行结束：重启后不再通知，命名与心流锁各补做一次', async t => {
    const file = await ledgerFile(t);
    const first = boot(file, { effects: { title: never, flowlock: never } });
    void first.finish.finish({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    await until(async () => first.calls.notify.length === 1 && (await stepsOnDisk(file, 'reply_1')).includes('notify'), '通知记账');
    assert.deepEqual(await stepsOnDisk(file, 'reply_1'), ['notify'], '命名与心流锁没做完，不能记成做过');

    // 重启：历史里有这条回复
    const histories = { 'a1/t1': [saved('reply_1')] };
    const second = boot(file, { histories });
    await second.frame({ reset: true, turns: [] });
    assert.deepEqual(second.calls.notify, [], '通知不重做');
    assert.deepEqual(second.calls.title, [{ agentId: 'a1', topicId: 't1' }]);
    assert.equal(second.calls.flowlock.length, 1);

    const third = boot(file, { histories });
    await third.frame({ reset: true, turns: [] });
    assert.deepEqual([third.calls.notify.length, third.calls.title.length, third.calls.flowlock.length], [0, 0, 0]);
});

test('命名已做完并记账、心流锁没做完就被强行结束：重启后只补心流锁；没存进历史的结局（撤回）按账上记的接着做', async t => {
    const file = await ledgerFile(t);
    const first = boot(file, { effects: { flowlock: never } });
    void first.finish.finish({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    void first.finish.finish({ id: 'reply_2', topic: TOPIC, phase: 'retracted', message: null });
    await until(async () => (await stepsOnDisk(file, 'reply_1')).includes('title')
        && JSON.parse(await fs.readFile(file, 'utf8')).open?.reply_2?.phase === 'retracted', '命名记账');

    const second = boot(file, { histories: { 'a1/t1': [saved('reply_1')] } });
    await second.frame({ reset: true, turns: [] });
    assert.deepEqual([second.calls.notify.length, second.calls.title.length], [0, 0]);
    assert.deepEqual(second.calls.flowlock.map(outcome => [outcome.id, outcome.phase]), [['reply_1', 'completed'], ['reply_2', 'retracted']]);
});

test('账写不成：记日志并重试，不吞掉；附带功能照做一次，本次运行内不重复；之后写成了就补上', async t => {
    const file = await ledgerFile(t);
    const realFs = require('fs-extra');
    let broken = true;
    let writes = 0;
    const errors = [];
    const ledger = createReplyEffectsLedger({
        file, retryDelaysMs: [1, 1],
        logger: { ...quiet, error: (...args) => errors.push(args.join(' ')) },
        files: { ...realFs, writeFile: async (...args) => { writes++; if (broken) throw new Error('磁盘已满'); return realFs.writeFile(...args); } },
    });
    await assert.rejects(ledger.open('reply_0', TOPIC), /磁盘已满/);
    assert.equal(writes, 3, '一次写入加两次重试');
    assert.equal(errors.filter(line => /账本写入失败/.test(line)).length, 3);

    const app = boot(file, { ledger });
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1') });
    assert.deepEqual([app.calls.notify.length, app.calls.title.length, app.calls.flowlock.length], [1, 1, 1]);

    broken = false;
    await ledger.flush();
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.ok(onDisk.done.includes('reply_1'), '没写成的那几笔随下一次写入补上');
});

test('停止与撤回不通知、不命名；群聊与辅助对话只交给心流锁判断；一项出错不影响其余', async t => {
    const app = boot(await ledgerFile(t));
    await app.finished({ id: 'c1', topic: TOPIC, phase: 'cancelled', message: saved('c1', '半截', 'cancelled') });
    await app.finished({ id: 'c2', topic: TOPIC, phase: 'retracted', message: null });
    await app.finished({ id: 'g1', topic: { ownerType: 'group', ownerId: 'g', topicId: 'gt' }, phase: 'completed', message: saved('g1') });
    await app.finished({ id: 's1', topic: { ...TOPIC, topicId: 'sidechat_1_ab' }, phase: 'completed', message: saved('s1') });
    assert.deepEqual(app.calls.notify, []);
    assert.deepEqual(app.calls.title, []);
    assert.deepEqual(app.calls.flowlock.map(outcome => outcome.id), ['c1', 'c2', 'g1', 's1']);

    const file = await ledgerFile(t);
    const broken = boot(file);
    broken.finish.setViewing(TOPIC);
    const originalNotify = broken.calls.notify.push.bind(broken.calls.notify);
    broken.calls.notify.push = payload => { originalNotify(payload); throw new Error('notification broke'); };
    await broken.finished({ id: 'r1', topic: TOPIC, phase: 'completed', message: saved('r1') });
    assert.equal(broken.calls.notify[0].isActiveTopic, true, 'the window reported it is looking at this topic');
    assert.equal(broken.calls.title.length, 1);
    assert.equal(broken.calls.flowlock.length, 1);
});

test('窗口只收到显示用的结束通知；窗口不在时不发也不报错，之后载入的窗口不补发', async t => {
    const window = [];
    const app = boot(await ledgerFile(t), { window });
    const pressure = { usage: { inputTokens: 10, outputTokens: 2 } };
    await app.finished({ id: 'reply_1', topic: TOPIC, phase: 'completed', error: null, message: saved('reply_1'), pressure });
    assert.deepEqual(window, [['chat-core:finished', {
        id: 'reply_1', topic: TOPIC, phase: 'completed', error: null, message: saved('reply_1'), pressure,
    }]]);
});

/** 一个假的主窗口页面：能发 IPC、会“刷新”。 */
function fakeWindow() {
    const contents = new EventEmitter();
    contents.mainFrame = {};
    contents.received = [];
    contents.send = (channel, payload) => contents.received.push([channel, payload]);
    contents.isDestroyed = () => false;
    return { webContents: contents, event: { sender: contents, senderFrame: contents.mainFrame } };
}

test('窗口在心流途中刷新：会话与心跳留在主进程，新页面取到现状，心流继续', async () => {
    const timers = [];
    const submitted = [];
    let current = fakeWindow();
    const flowlock = createFlowlockService({
        submit: async (topic, prompt) => { submitted.push(prompt); return { success: true }; },
        claims: { claim: async () => ({ success: false, code: 'NOT_FOUND' }), restore: async () => ({}), listPending: async () => ({ success: true, requests: [] }) },
        readSettings: async () => ({ vcpServerUrl: 'http://vcp', flowlockContinueDelay: 3 }),
        readAgentConfig: async () => ({ name: 'Nova' }),
        readHistory: async () => [{ role: 'assistant', content: 'x' }],
        parse,
        publish: event => current?.webContents.send('flowlock:event', event),
        logger: quiet,
        timers: {
            setTimeout: (fn, delay) => { const handle = { fn, delay }; timers.push(handle); return handle; },
            clearTimeout: handle => { if (handle) handle.cleared = true; },
        },
    });
    const handlers = new Map();
    const viewing = [];
    registerFlowlockIpc({
        ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => handlers.set(channel, fn) },
        flowlock, finish: { setViewing: topic => viewing.push(topic) }, getWindow: () => current,
    });
    const control = (command, payload) => handlers.get('flowlock:control')(current.event, command, payload);
    const fire = async () => {
        const timer = timers.filter(item => !item.cleared && !item.fired).at(-1);
        timer.fired = true;
        timer.fn();
        await new Promise(resolve => setImmediate(resolve));
    };

    // 窗口发启动：答复里带着做完之后的现状
    const started = await control('start', { agentId: 'a1', topicId: 't1', options: { startImmediately: true } });
    assert.equal(started.success, true);
    assert.deepEqual(started.sessions.map(session => [session.agentId, session.status]), [['a1', 'active']]);
    handlers.get('chat-core:viewing')(current.event, TOPIC);
    assert.deepEqual(viewing, [TOPIC]);
    await fire();
    assert.equal(submitted.length, 1);

    // 压缩途中刷新：旧页面发起的挂起收回，窗口在看的话题清掉
    await flowlock.settle({ id: 'reply_1', topic: TOPIC, phase: 'completed', message: saved('reply_1', '继续') });
    const suspended = await control('suspend', { agentId: 'a1', topicId: 't1' });
    assert.equal(suspended.sessions[0].contextCompactionSuspended, true);
    const old = current;
    old.webContents.emit('did-navigate');
    assert.equal(flowlock.getSession('a1').contextCompactionSuspended, false);
    assert.equal(viewing.at(-1), null);

    // 没有窗口的那一段：心跳照发，回复结束照排下一轮
    current = null;
    await fire();
    assert.equal(submitted.length, 2);
    await flowlock.settle({ id: 'reply_2', topic: TOPIC, phase: 'completed', message: saved('reply_2', '继续') });

    // 新页面载入：取现状，不靠补发错过的事件
    current = fakeWindow();
    const state = await handlers.get('flowlock:state')(current.event);
    assert.deepEqual(state.map(session => [session.agentId, session.topicId, session.status, session.round]), [['a1', 't1', 'active', 2]]);
    await fire();
    assert.equal(submitted.length, 3);
    assert.ok(current.webContents.received.some(([channel, event]) => channel === 'flowlock:event' && event.type === 'heartbeat'));

    // 别的页面（子框架、其他窗口）不能操作
    const stranger = fakeWindow();
    assert.deepEqual(await handlers.get('flowlock:control')(stranger.event, 'stop', { agentId: 'a1' }), { success: false, error: '仅主窗口可用' });
    assert.deepEqual(await handlers.get('flowlock:state')(stranger.event), []);
    assert.deepEqual(await control('nope', {}), { success: false, error: '未知命令' });
    assert.equal((await control('stop', { agentId: 'a1', options: { silent: true } })).sessions.length, 0);
});
