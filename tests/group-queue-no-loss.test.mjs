// 群聊排队：插话、停止、等待、写入失败交错时，消息和邀请不丢，占用总会归还。
// 群聊引擎、处理器、历史队列、准入都是真实的，只替换 Electron 和网络。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { waitFor as poll } from './helpers/wait-for.mjs';

const require = createRequire(import.meta.url);
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');
const conversationContext = require('../modules/services/conversationContext.js');

const waitFor = (predicate, message) => poll(predicate, { timeout: 10000, message });
const G = 'g1', T = 't1';
const seed = [{ id: 'old', role: 'assistant', agentId: 'a', name: '成员a', content: '旧回复' }];
for (const name of ['log', 'info', 'warn', 'error']) console[name] = () => {};
let ipcMain = null;
require.cache[require.resolve('electron')] = { id: 'electron', loaded: true, exports: { get ipcMain() { return ipcMain; } } };

async function fixture(t, { mode = 'sequential', members = ['a', 'b'], stream = true, history = seed, decide = async () => { throw new Error('unused'); } } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-group-queue-'));
    const json = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
    const userData = path.join(root, 'UserData'), agents = path.join(root, 'Agents'), settings = path.join(root, 'settings.json');
    json(settings, { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions', vcpApiKey: 'test', userName: '用户' });
    for (const id of members) json(path.join(agents, id, 'config.json'), { name: `成员${id}`, model: 'm', systemPrompt: '测试', streamOutput: stream });
    json(path.join(root, 'AgentGroups', G, 'config.json'), { id: G, name: '群', members, mode, topics: [{ id: T, name: '已命名的话题' }] });
    const historyFile = path.join(userData, G, 'topics', T, 'history.json');
    json(historyFile, history);

    // 半分钟以上的计时器不真等，由 elapse 拨过去。
    const realTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    const long = new Set();
    globalThis.setTimeout = (fn, ms, ...args) => {
        if (!(ms >= 30000)) return realTimers.setTimeout(fn, ms, ...args);
        const timer = { fn, ms, unref() {} };
        long.add(timer);
        return timer;
    };
    globalThis.clearTimeout = timer => { if (!long.delete(timer)) realTimers.clearTimeout(timer); };

    const control = { failHistory: 0, failJournal: 0, journal: null };
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: { warn() {} } });
    const write = queue.write.bind(queue);
    queue.write = async (...args) => {
        if (control.failHistory > 0) { control.failHistory--; throw new Error('磁盘已满'); }
        return write(...args);
    };

    const requests = [], realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        if (String(url).endsWith('/interrupt')) return Response.json({ success: true });
        const body = JSON.parse(options.body), request = { body: options.body };
        requests.push(request);
        if (!body.stream) {
            return new Promise(resolve => { request.done = () => resolve(Response.json({ choices: [{ message: { content: '答' } }] })); });
        }
        let controller;
        const reply = new ReadableStream({ start(value) { controller = value; } });
        const abort = () => { try { controller.error(new DOMException('stop', 'AbortError')); } catch { /* 已结束 */ } };
        options.signal?.addEventListener('abort', abort, { once: true });
        request.done = () => {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '答' } }] })}\n\ndata: [DONE]\n\n`));
            controller.close();
        };
        request.fail = () => controller.error(new Error('连接断开'));
        request.abort = abort;
        return new Response(reply);
    };

    const handlers = new Map();
    ipcMain = { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) };
    for (const file of ['../Groupmodules/groupchat.js', '../modules/ipc/groupChatHandlers.js']) delete require.cache[require.resolve(file)];
    const groupChat = require('../Groupmodules/groupchat.js');
    const groupHandlers = require('../modules/ipc/groupChatHandlers.js');
    groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT: root, USER_DATA_DIR: userData, AGENT_DIR: agents, SETTINGS_FILE: settings });
    conversationContext.initialize({ load: owner => groupChat.getAgentGroupConfig(owner.id), workspace: () => ({ workspaces: [], activeWorkspaceId: null }), rules: async () => ({ rules: [] }) });
    const webContents = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send() {} });
    const window = { webContents, isDestroyed: () => false };
    const { service, dispose } = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => window, ipcMain, logger: { warn() {}, error() {} }, advanceGroup: request => groupHandlers.advanceTopicAdmission(request) });
    const save = service.store.save;
    service.store.save = async (...args) => {
        if (control.failJournal > 0) { control.failJournal--; throw new Error('日志写入失败'); }
        await save(...args);
        await control.journal?.(args[0]);
    };
    groupHandlers.initialize(window, { AGENT_DIR: agents, USER_DATA_DIR: userData, historyMutationQueue: queue, topicAdmission: service, jevService: { decide }, getMainWindow: () => window });

    const call = (name, ...args) => handlers.get(name)({ sender: webContents }, G, T, ...args);
    const f = {
        control, requests, service, groupChat,
        say: id => call('send-group-chat-message', { id, role: 'user', name: '用户', content: { text: `说${id}` } }),
        invite: agent => call('inviteAgentToSpeak', agent),
        enqueue: agent => call('enqueue-jev-group-agent', agent),
        redo: () => call('redo-group-chat-message', 'old', 'a'),
        stopQueue: () => call('interrupt-group-chat-queue'),
        history: () => JSON.parse(fs.readFileSync(historyFile, 'utf8')),
        request: async count => { await waitFor(() => requests.length >= count, `第 ${count} 次请求没有发出`); return requests[count - 1]; },
        waiting: count => waitFor(() => service.waiters.size >= count, `没有 ${count} 个等待者`),
        elapse(ms) { for (const timer of [...long]) if (timer.ms <= ms) { long.delete(timer); timer.fn(); } },
        pendingTimer: ms => [...long].some(timer => timer.ms === ms),
        idle: () => waitFor(() => !groupChat.hasActiveGroupWork() && !service.leases.size && !service.entries.length, '占用或排队没有归零'),
    };
    t.after(async () => {
        await dispose();
        for (const request of requests) request.abort?.();
        await queue.dispose();
        globalThis.fetch = realFetch;
        Object.assign(globalThis, realTimers);
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    return f;
}
const has = (f, id) => f.history().some(message => message.id === id);
/** 甲说完后让一次邀请插在乙前面，乙留在等待里。 */
async function secondSpeakerWaiting(f) {
    await f.say('u1');
    const first = await f.request(1);
    const invited = f.invite('a');
    await f.waiting(1);
    first.done();
    const second = await f.request(2);
    await f.waiting(1);
    return { second, invited };
}

test('停止队列后立即发言：上一轮还有成员在等，也不清掉这条消息', async t => {
    const f = await fixture(t);
    const { second } = await secondSpeakerWaiting(f);
    await f.stopQueue();
    await f.say('u2');
    await f.say('u3');
    second.done();
    const next = await f.request(3);
    assert.match(next.body, /说u2/);
    next.done();
    (await f.request(4)).done();
    await f.idle();
    // 被停的乙不再为 u1 发言；u2 重新从甲开始，u3 插在中间。
    assert.ok(has(f, 'u2') && has(f, 'u3'));
    assert.equal(f.requests.length, 4);
});

for (const [name, stop] of [['停止队列', f => f.stopQueue()],
    ['中止当前回复', f => f.groupChat.interruptGroupRequest(JSON.parse(f.requests[0].body).messageId || JSON.parse(f.requests[0].body).requestId)]]) {
    test(`${name}：还没进历史的排队发言记账交还，由窗口放回输入框`, async t => {
        const f = await fixture(t);
        await f.say('u1');
        const first = await f.request(1);
        await f.say('u2');
        assert.equal((await stop(f)).success, true);
        const returned = f.service.returnedMessages();
        assert.deepEqual(returned.map(({ scope, message }) => [scope.itemType, scope.itemId, scope.topicId, message.id]), [['group', G, T, 'u2']]);
        await f.service.confirmReturned(returned.map(entry => entry.entryId));
        try { first.done(); } catch { /* 已中止 */ }
        await f.idle();
        assert.ok(has(f, 'u1') && !has(f, 'u2'));
    });
}

test('插话交接时等待者恰好被唤醒：两边不互等', async t => {
    const f = await fixture(t);
    const { second } = await secondSpeakerWaiting(f);
    await f.say('u2');
    // u2 开始推进的同时又来一条，它的写入会唤醒等待者；写完时交接已经排在后面。
    let sending = null;
    f.control.journal = async entries => {
        if (!sending && entries.some(entry => entry.message.id === 'u2' && entry.state === 'advancing')) sending = f.say('u3');
        else if (sending && entries.some(entry => entry.message.id === 'u3' && entry.state === 'queued')) {
            f.control.journal = null;
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    };
    second.done();
    const third = await f.request(3);
    assert.match(third.body, /说u2/);
    third.done();
    for (const n of [4, 5]) (await f.request(n)).done();
    await f.idle();
    assert.ok(has(f, 'u3'));
});

for (const [name, wait] of [['邀请', f => f.invite('a')], ['重做', f => f.redo()]]) {
    test(`前一位说了两分钟以上：等待中的${name}不丢`, async t => {
        const f = await fixture(t, { members: ['a'], mode: 'sequential' });
        await f.say('u1');
        const first = await f.request(1);
        const waiting = wait(f);
        await f.waiting(1);
        f.elapse(180000);
        first.done();
        (await f.request(2)).done();
        assert.notEqual((await waiting)?.success, false);
        await f.idle();
    });
}

test('前一位说了两分钟以上：本轮后面的成员照常发言；停止后等待者不再发言', async t => {
    const f = await fixture(t);
    const { second } = await secondSpeakerWaiting(f);
    f.elapse(180000);
    second.done();
    (await f.request(3)).done();
    await f.idle();
    assert.equal(f.history().at(-1).agentId, 'b');

    await f.say('u2');
    const speaking = await f.request(4);
    void f.invite('b');
    await f.waiting(1);
    await f.stopQueue();
    speaking.done();
    await f.idle();
    assert.equal(f.requests.length, 4);
});

test('等待总会结束：前一位生成失败就轮到下一位，终稿存不上或准入服务停止时给出失败回执', async t => {
    const f = await fixture(t, { members: ['a'] });
    await f.say('u1');
    const first = await f.request(1);
    const next = f.invite('a');
    await f.waiting(1);
    first.fail();
    const second = await f.request(2);
    const lost = f.invite('a');
    await f.waiting(1);
    f.control.failHistory = 10;
    second.done();
    assert.equal((await lost).success, false);
    await next;
    f.control.failHistory = 0;

    await f.idle();
    void f.invite('a');
    await f.request(3);
    const quitting = f.invite('a');
    await f.waiting(1);
    void f.service.dispose();
    assert.equal((await quitting).success, false);
});

for (const name of ['本轮成员', '邀请']) {
    test(`归还占用时日志写不进去（${name}）：稍后补上，排队继续`, async t => {
        const f = await fixture(t, { members: ['a', 'b'] });
        let speaking;
        if (name === '邀请') {
            void f.invite('a').catch(() => {});
            speaking = await f.request(1);
        } else {
            await f.say('u1');
            (await f.request(1)).done();
            speaking = await f.request(2);
        }
        await f.say('u2');
        f.control.failJournal = 1;
        speaking.done();
        await waitFor(() => f.control.failJournal === 0);
        await waitFor(() => f.pendingTimer(30000), '没有安排重试');
        f.elapse(30000);
        const count = f.requests.length;
        (await f.request(count + 1)).done();
        (await f.request(count + 2)).done();
        await f.idle();
        assert.ok(has(f, 'u2'));
    });
}

test('第二位成员的终稿存不上：话题不会一直占用', async t => {
    const f = await fixture(t);
    await f.say('u1');
    (await f.request(1)).done();
    const second = await f.request(2);
    f.control.failHistory = 10;
    second.done();
    await waitFor(() => f.control.failHistory < 10);
    await f.idle();
    f.control.failHistory = 0;
    assert.equal((await f.say('u2')).success, true);
    await f.request(3);
});

test('邀请的终稿存不上：不再一直算作正在生成', async t => {
    const f = await fixture(t, { mode: 'invite_only', stream: false });
    const invited = f.invite('a');
    const request = await f.request(1);
    f.control.failHistory = 10;
    request.done();
    await Promise.allSettled([invited]);
    assert.equal(f.groupChat.hasActiveGroupWork(), false);
});

/** 裁判：每次裁决挂起，由测试给出人选或错误。 */
function judge() {
    const calls = [];
    const decide = state => new Promise((resolve, reject) => calls.push({
        state: JSON.stringify(state), fail: () => reject(new Error('裁判不可用')),
        pick: agent => resolve({ answers: { continue_discussion: { noul: agent ? 1 : 0 },
            speaker_routing: { probabilities: { agent_0: agent === 'a' ? 1 : 0, agent_1: agent === 'b' ? 1 : 0, end_conversation: agent ? 0 : 1 } } } }),
    }));
    return { decide, call: async n => { await waitFor(() => calls.length >= n, `没有第 ${n} 次裁决`); return calls[n - 1]; } };
}

test('JEV 裁判失败：后面排队的消息不清掉', async t => {
    const { decide, call } = judge();
    const f = await fixture(t, { mode: 'jev', decide });
    await f.say('u1');
    const first = await call(1);
    await f.say('u2');
    first.fail();
    const next = await call(2);
    assert.match(next.state, /说u2/);
    next.pick(null);
    await f.idle();
});

test('JEV 裁决期间来了新消息：作废的那次裁决失败，不连累新消息', async t => {
    const { decide, call } = judge();
    const f = await fixture(t, { mode: 'jev', decide });
    await f.say('u1');
    (await call(1)).pick('a');
    (await f.request(1)).done();
    const stale = await call(2), before = f.groupChat.getJevGroupChatState(G, T).historyRevision;
    await f.say('u2');
    await waitFor(() => f.groupChat.getJevGroupChatState(G, T).historyRevision > before);
    stale.fail();
    const next = await call(3);
    assert.match(next.state, /说u2/);
    next.pick(null);
    await f.idle();
});

test('JEV 停止后、当前回复收尾前的邀请：收尾后照常发言', async t => {
    const f = await fixture(t, { mode: 'jev', decide: async () => { throw new Error('裁判不可用'); } });
    await f.enqueue('a');
    const speaking = await f.request(1);
    await f.stopQueue();
    assert.equal((await f.enqueue('b')).success, true);
    speaking.done();
    (await f.request(2)).done();
    await f.idle();
    assert.equal(f.history().at(-1).agentId, 'b');
});

test('JEV 停止时还没开口的成员：再次邀请照常发言', async t => {
    const f = await fixture(t, { mode: 'jev', decide: async () => { throw new Error('裁判不可用'); } });
    void f.redo();
    const redoing = await f.request(1);
    await f.enqueue('b');
    await f.waiting(1);
    await f.stopQueue();
    await f.enqueue('b');
    redoing.done();
    (await f.request(2)).done();
    await f.idle();
    assert.equal(f.history().at(-1).agentId, 'b');
});

test('JEV 停止后立即发言：被停的一轮还在等，也不清掉这条消息', async t => {
    const { decide, call } = judge();
    const f = await fixture(t, { mode: 'jev', decide });
    void f.redo();
    const redoing = await f.request(1);
    await f.enqueue('b');
    await f.waiting(1);
    await f.stopQueue();
    await f.say('u1');
    await f.say('u2');
    redoing.done();
    const next = await call(1);
    assert.match(next.state, /说u1/);
    next.pick(null);
    (await call(2)).pick(null);
    await f.idle();
    assert.ok(has(f, 'u2'));
});
