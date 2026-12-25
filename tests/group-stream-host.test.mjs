// 群聊接入运行事实：真实的 groupchat、groupChatHandlers、历史队列、准入、preload 接口与窗口侧 feed / 桥 / 消费端，
// 只替换 Electron、网络和气泡绘制。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createVcpStreamBridge } from '../modules/chat/vcpStreamBridge.js';
import { createHostedStreamFeed } from '../modules/renderer/hostedStreamFeed.js';
import { createGroupStreamSource } from '../modules/renderer/groupStreamSource.js';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';

const require = createRequire(import.meta.url);
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');
const { saveRepliesForQuit, saveRepliesSync } = require('../modules/services/quitReplies.js');
const { createGroupStreamHost } = require('../Groupmodules/groupStreamHost.js');
const conversationContext = require('../modules/services/conversationContext.js');
const chatApi = require('../preloads/api/chat.js').api;
const groupApi = require('../preloads/api/groupChat.js').api;

const scope = { itemType: 'group', itemId: 'g1', topicId: 't1' };
const RECEIPT = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
const ALL = { message: true, invite: true, redo: true };
const encode = text => new TextEncoder().encode(text);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, message = 'condition not reached') {
    const deadline = Date.now() + 5000;
    while (!await predicate()) {
        assert.ok(Date.now() < deadline, message);
        await pause(5);
    }
}
for (const name of ['log', 'warn']) console[name] = () => {};
const { error: realError } = console;
console.error = (...args) => { if (!String(args[0]).startsWith('[GroupChat') && !String(args[0]).startsWith('[Admission')) realError(...args); };

let electronIpc = null;
require.cache[require.resolve('electron')] = { id: 'electron', loaded: true, exports: { get ipcMain() { return electronIpc; } } };

async function fixture({ entries = ALL, mode = 'sequential', members = ['a'], history = [], stream = true, decide = null } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-group-host-'));
    const userData = path.join(root, 'UserData'), agents = path.join(root, 'Agents');
    const json = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
    json(path.join(root, 'settings.json'), { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions', vcpApiKey: 'test', userName: '用户',
        ...(entries === 'unset' ? {} : { groupChatStreamHost: entries ? { message: false, invite: false, redo: false, ...entries } : false }) });
    for (const id of members) json(path.join(agents, id, 'config.json'), { name: `成员${id}`, model: 'test-model', systemPrompt: '测试', streamOutput: stream });
    json(path.join(root, 'AgentGroups', scope.itemId, 'config.json'), { id: scope.itemId, name: '群', members, mode, topics: [{ id: scope.topicId, name: '已命名的话题' }] });
    const historyFile = path.join(userData, scope.itemId, 'topics', scope.topicId, 'history.json');
    json(historyFile, history);

    const control = { failWrites: 0, writes: 0 };
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: { warn() {} } });
    const write = queue.write.bind(queue);
    queue.write = async (...args) => {
        if (control.failWrites > 0) { control.failWrites--; throw Object.assign(new Error('磁盘已满'), control.failCode ? { code: control.failCode } : {}); }
        const result = await write(...args);
        control.writes++;
        return result;
    };

    const handlers = new Map();
    electronIpc = { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name), on: (name, fn) => handlers.set(name, fn) };
    for (const file of ['../Groupmodules/groupchat.js', '../modules/ipc/groupChatHandlers.js']) delete require.cache[require.resolve(file)];
    const groupChat = require('../Groupmodules/groupchat.js');
    const groupHandlers = require('../modules/ipc/groupChatHandlers.js');
    groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT: root, USER_DATA_DIR: userData, AGENT_DIR: agents, SETTINGS_FILE: path.join(root, 'settings.json') });
    conversationContext.initialize({ load: owner => groupChat.getAgentGroupConfig(owner.id), workspace: () => ({ workspaces: [], activeWorkspaceId: null }), rules: async () => ({ rules: [] }) });

    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        if (String(url).endsWith('/interrupt')) return Response.json({ success: true });
        const request = { body: JSON.parse(options.body), aborted: false };
        const body = new ReadableStream({ start(controller) { request.stream = controller; } });
        options.signal.addEventListener('abort', () => {
            request.aborted = true;
            try { request.stream.error(options.signal.reason instanceof Error ? options.signal.reason : new DOMException('stop', 'AbortError')); } catch {}
        }, { once: true });
        request.sse = chunk => request.stream.enqueue(encode(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`));
        request.text = content => request.sse({ choices: [{ delta: { content } }] });
        request.tool = id => request.sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        request.done = () => { request.sse('[DONE]'); request.stream.close(); };
        requests.push(request);
        return control.respond?.() ?? new Response(body);
    };

    let window = null;
    const makeWindow = id => {
        const webContents = Object.assign(new EventEmitter(), { id, dead: false, isDestroyed() { return this.dead; }, send() {} });
        return { webContents, isDestroyed: () => webContents.dead };
    };
    window = makeWindow(1);
    const first = window;
    const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => window, ipcMain: electronIpc, logger: { warn() {}, error() {} }, advanceGroup: request => groupHandlers.advanceTopicAdmission(request) });
    groupHandlers.initialize(first, { AGENT_DIR: agents, USER_DATA_DIR: userData, historyMutationQueue: queue, topicAdmission: admission.service,
        jevService: { decide: decide ?? (async () => { throw new Error('unused'); }) }, getMainWindow: () => window });

    function openDocument({ visible = true, attach = true } = {}) {
        const { webContents } = window;
        const ipcRenderer = Object.assign(new EventEmitter(), {
            invoke: async (name, ...args) => {
                if (!handlers.has(name)) return null; // 单聊宿主的通道，不在本测试里
                return structuredClone(await handlers.get(name)({ sender: webContents }, ...structuredClone(args)));
            },
            send: (name, ...args) => { handlers.get(name)?.({ sender: webContents }, ...structuredClone(args)); },
        });
        ipcRenderer.setMaxListeners(0);
        const doc = { raw: [], visible, bubbles: new Map(), errors: [], queue: [], commits: 0, shownErrors: [] };
        webContents.send = (channel, payload) => ipcRenderer.emit(channel, {}, structuredClone(payload));
        const entriesOf = { ...chatApi, ...groupApi };
        const api = Object.fromEntries(Object.entries(entriesOf).filter(([, entry]) => entry.build).map(([name, entry]) => [name, entry.build({ ipcRenderer })]));
        for (const channel of ['vcp-stream-event', 'group-stream:packet']) ipcRenderer.on(channel, (_event, packet) => doc.raw.push({ channel, ...packet }));
        const report = (...args) => doc.errors.push(args.map(String).join(' '));
        doc.feed = createHostedStreamFeed({ chatAPI: createGroupStreamSource(api), isHidden: () => false, reportError: report });
        const bubble = id => doc.bubbles.get(id);
        const bridge = createVcpStreamBridge({ reportError: report, createConsumer: event => createMainChatStreamConsumer(event, {
            start(message) { doc.bubbles.set(message.id, { id: message.id, agentId: message.agentId, groupId: message.groupId, text: '', calls: 0, state: message.isThinking ? 'thinking' : 'streaming' }); },
            append(id, value) {
                if (typeof value === 'string') bubble(id).text += value;
                else if (value.vcpHostedToolCalls) bubble(id).calls += value.vcpHostedToolCalls.length;
            },
            projectTerminal(id, reason, _context, payload) { Object.assign(bubble(id), { state: 'done', reason, final: payload.fullResponse, segments: payload.assistantSegments }); return payload; },
            async persistTerminal(value) { doc.commits++; return value; },
            setPersistenceState(id, state) { bubble(id).mark = state; },
            renderError({ messageId }) { doc.shownErrors.push(messageId); },
        }) });
        doc.feed.onVCPStreamEvent(event => {
            if (bridge.accept(event)) return;
            if (event.type === 'full_response') doc.bubbles.set(event.messageId, { ...bubble(event.messageId), state: 'done', final: event.fullResponse });
            else if (event.type === 'remove_message') doc.bubbles.delete(event.messageId);
            else doc.queue.push(event);
        }, context => doc.visible && context.groupId === scope.itemId && context.topicId === scope.topicId);
        doc.show = value => { doc.visible = value; doc.feed.refresh(); };
        doc.api = api;
        doc.last = () => [...doc.bubbles.values()].at(-1);
        /** 发给窗口的增量正文（快照随订阅回执返回，不在这里）。 */
        doc.body = () => doc.raw.filter(packet => ['snapshot', 'delta'].includes(packet.type) || (packet.type === 'data' && packet.chunk?.choices));
        if (attach) doc.attached = api.attachGroupStreams();
        f.doc = doc;
        return doc;
    }
    const f = {
        control, requests, handlers, groupChat, queue, admission: admission.service, openDocument,
        history: () => JSON.parse(fs.readFileSync(historyFile, 'utf8')),
        replies: () => f.history().filter(message => message.role === 'assistant'),
        idle: () => waitFor(() => !groupChat.hasActiveGroupWork() && admission.service.leases.size === 0, 'group not idle'),
        async request(count) { await waitFor(() => requests.length >= count, `request ${count}`); return requests[count - 1]; },
        navigate() { window.webContents.emit('did-navigate', {}, 'file:///main.html'); window.webContents.send = () => {}; },
        cancelledNavigation() { window.webContents.emit('did-start-navigation', {}, 'https://example.com/', false, true); },
        reload(options) { f.navigate(); return openDocument(options); },
        closeWindow() { window.webContents.dead = true; window.webContents.emit('destroyed'); },
        rebuildWindow() { window = makeWindow(2); return openDocument(); },
        async close() {
            await admission.dispose();
            await queue.dispose();
            globalThis.fetch = realFetch;
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        },
    };
    openDocument();
    await f.doc.attached;
    return f;
}

let sent = 0;
const speak = {
    message: f => f.doc.api.sendGroupChatMessage(scope.itemId, scope.topicId, { id: `u${++sent}`, role: 'user', name: '用户', content: { text: '问题' } }),
    invite: f => f.doc.api.inviteAgentToSpeak(scope.itemId, scope.topicId, 'a'),
    redo: f => f.doc.api.redoGroupChatMessage(scope.itemId, scope.topicId, f.history().findLast(message => message.role === 'assistant').id, 'a'),
};
const seed = [{ id: 'u0', role: 'user', content: '开场' }, { id: 'old', role: 'assistant', agentId: 'a', name: '成员a', content: '旧回复' }];

for (const entry of Object.keys(speak)) {
    const options = { mode: entry === 'invite' ? 'invite_only' : 'sequential', history: seed };
    const base = () => (entry === 'redo' ? 0 : 1); // 重做先删旧回复

    test(`${entry}：成功、工具调用、只写一次，窗口与历史一致，发言人不是会话身份`, async () => {
        const f = await fixture(options);
        try {
            void speak[entry](f);
            const request = await f.request(1);
            request.text('前'); request.tool('c1'); request.text(`${RECEIPT}后`);
            await waitFor(() => f.doc.last()?.text === `前${RECEIPT}后`, 'live text');
            assert.equal(f.doc.last().calls, 1);
            const before = f.control.writes;
            request.done();
            await f.idle();
            await waitFor(() => f.doc.last().state === 'done');
            assert.equal(f.control.writes - before, 1);
            const saved = f.replies().at(-1), bubble = f.doc.last();
            assert.equal(f.replies().length, base() + 1);
            assert.deepEqual([saved.id, saved.content, saved.agentId, saved.groupId], [bubble.id, `前${RECEIPT}后`, 'a', 'g1']);
            assert.equal(bubble.final, saved.content);
            assert.deepEqual(bubble.segments, saved.assistantSegments);
            assert.equal(saved.assistantSegments.filter(segment => segment.tool_calls).length, 1);
            assert.ok(!f.doc.raw.some(packet => packet.channel === 'vcp-stream-event' && packet.chunk?.choices), '正文只走订阅');
            const starts = f.doc.raw.filter(packet => packet.type === 'start');
            assert.deepEqual(starts.map(packet => [packet.context.groupId, packet.context.agentId]), [['g1', 'a']]);
            assert.deepEqual(f.doc.errors, []);
        } finally { await f.close(); }
    });

    test(`${entry}：上游失败与断流都有明确终态，内容等于历史`, async () => {
        const f = await fixture(options);
        try {
            f.control.respond = () => Response.json({ error: { message: '余额不足' } }, { status: 402 });
            await Promise.all([speak[entry](f), f.request(1)]);
            await f.idle();
            await waitFor(() => f.doc.last()?.state === 'done');
            assert.match(f.replies().at(-1).content, /余额不足/);
            assert.equal(f.doc.last().final, f.replies().at(-1).content);

            f.control.respond = null;
            void speak[entry](f);
            const request = await f.request(2);
            request.text('一半');
            await waitFor(() => f.doc.last()?.text === '一半');
            request.stream.error(new Error('连接断开'));
            await f.idle();
            await waitFor(() => f.doc.last().state === 'done');
            assert.equal(f.doc.last().reason, 'failed');
            assert.match(f.replies().at(-1).content, /连接断开/);
            assert.equal(f.doc.last().final, f.replies().at(-1).content);
            assert.deepEqual(f.doc.errors, []);
        } finally { await f.close(); }
    });

    test(`${entry}：取消保存已收部分，断开上游，只写一次`, async () => {
        const f = await fixture(options);
        try {
            void speak[entry](f);
            const request = await f.request(1);
            request.text('停止前');
            await waitFor(() => f.doc.last()?.text === '停止前');
            const before = f.control.writes;
            assert.equal((await f.groupChat.interruptGroupRequest(f.doc.last().id)).success, true);
            await f.groupChat.interruptGroupRequest(f.doc.last().id); // 重复停止无害
            await f.idle();
            await waitFor(() => f.doc.last().state === 'done');
            assert.equal(request.aborted, true);
            const saved = f.replies().at(-1);
            assert.deepEqual([saved.content, saved.interrupted, f.control.writes - before], ['停止前', true, 1]);
            assert.equal(f.doc.last().final, '停止前');
        } finally { await f.close(); }
    });

    test(`${entry}：切走后零正文，切回一次快照追平，后台结束仍有完整终稿`, async () => {
        const f = await fixture(options);
        try {
            f.doc.show(false);
            void speak[entry](f);
            const request = await f.request(1);
            for (let i = 0; i < 30; i++) request.text(`${i},`);
            const full = Array.from({ length: 30 }, (_, i) => `${i},`).join('');
            await pause(60);
            assert.deepEqual([f.doc.body().length, f.doc.last().text], [0, '']);
            f.doc.show(true);
            await waitFor(() => f.doc.last().text === full, 'catch up');
            assert.equal(f.doc.body().length, 0);
            request.text('前台');
            await waitFor(() => f.doc.last().text === `${full}前台`);
            request.tool('c1');
            await waitFor(() => f.doc.last().calls === 1);
            f.doc.show(false);
            const seen = f.doc.body().length;
            request.text(`${RECEIPT}尾`);
            request.done();
            await f.idle();
            await waitFor(() => f.doc.last().state === 'done');
            assert.equal(f.doc.body().length, seen);
            assert.equal(f.doc.last().final, `${full}前台${RECEIPT}尾`, '只看过一部分也要给出全文');
            assert.equal(f.replies().at(-1).content, f.doc.last().final);
        } finally { await f.close(); }
    });

    test(`${entry}：刷新接回进行中的发言；刷新期间结束的也补一次；重复提交与历史不受影响`, async () => {
        const f = await fixture(options);
        try {
            void speak[entry](f);
            const request = await f.request(1);
            request.text('刷新前'); request.tool('c1');
            await waitFor(() => f.doc.last()?.calls === 1);
            const { id } = f.doc.last();
            f.navigate();
            request.text(`${RECEIPT}刷新中`);
            await pause(20);
            f.openDocument();
            await waitFor(() => f.doc.last()?.text === `刷新前${RECEIPT}刷新中`, 'snapshot');
            assert.deepEqual([f.doc.last().id, f.doc.last().calls], [id, 1]);
            const before = f.control.writes;
            f.navigate();
            request.text('尾');
            request.done();
            await f.idle();
            assert.equal(f.control.writes - before, 1, '没有窗口也写一次');
            f.openDocument();
            await waitFor(() => f.doc.last()?.state === 'done', 'missed terminal');
            assert.equal(f.doc.last().final, `刷新前${RECEIPT}刷新中尾`);
            assert.equal(f.control.writes - before, 1);
            f.reload();
            await f.doc.attached;
            await pause(20);
            assert.equal(f.doc.bubbles.size, 0, '看过的终态不再补发');
            assert.equal(f.replies().filter(message => message.id === id).length, 1);
        } finally { await f.close(); }
    });

    test(`${entry}：开关关闭或只开别的入口时走原路径`, async () => {
        const others = { ...ALL, [entry]: false };
        for (const entries of [null, others]) {
            const f = await fixture({ ...options, entries });
            try {
                assert.equal(await f.doc.attached, entries !== null);
                f.doc.show(false);
                void speak[entry](f);
                const request = await f.request(1);
                request.text('正文');
                await waitFor(() => f.doc.last()?.text === '正文');
                request.done();
                await f.idle();
                await waitFor(() => f.doc.last().state === 'done');
                assert.ok(!f.doc.raw.some(packet => packet.hosted || packet.streamOperationId));
                assert.equal(f.replies().at(-1).content, '正文');
            } finally { await f.close(); }
        }
    });
}

test('重复提交：同一条用户消息只发言一轮；重做同一条只生效一次', async () => {
    const f = await fixture({ history: seed });
    try {
        const message = { id: 'same', role: 'user', name: '用户', content: { text: '问题' } };
        await Promise.all([1, 2].map(() => f.doc.api.sendGroupChatMessage('g1', 't1', message)));
        (await f.request(1)).text('一');
        f.requests[0].done();
        await f.idle();
        await pause(50);
        assert.equal(f.requests.length, 1);
        assert.equal(f.history().filter(item => item.id === 'same').length, 1);

        const target = f.replies().at(-1).id;
        const redos = [1, 2].map(() => f.doc.api.redoGroupChatMessage('g1', 't1', target, 'a'));
        (await f.request(2)).text('二');
        f.requests[1].done();
        await Promise.all(redos);
        await f.idle();
        assert.equal(f.requests.length, 2);
        assert.deepEqual(f.replies().map(item => item.content), ['旧回复', '二']);
    } finally { await f.close(); }
});

test('连点两次邀请：两次发言排队进行，各自一个代际，不并行', async () => {
    const f = await fixture({ mode: 'invite_only', history: seed });
    try {
        const invites = [speak.invite(f), speak.invite(f)];
        const first = await f.request(1);
        first.text('一');
        await pause(300);
        assert.equal(f.requests.length, 1);
        first.done();
        const second = await f.request(2);
        second.text('二');
        second.done();
        await Promise.all(invites);
        await f.idle();
        assert.deepEqual(f.replies().map(item => item.content), ['旧回复', '一', '二']);
        assert.equal(new Set(f.doc.raw.filter(packet => packet.type === 'start').map(packet => packet.streamOperationId)).size, 2);
    } finally { await f.close(); }
});

test('成员严格串行；优雅停止让当前发言写完，后面的不再开始；停止当前也停掉队列', async () => {
    const f = await fixture({ members: ['a', 'b', 'c'] });
    try {
        void speak.message(f);
        const first = await f.request(1);
        first.text('甲');
        await pause(300);
        assert.equal(f.requests.length, 1, '前一位没结束，后一位不开始');
        first.done();
        const second = await f.request(2);
        assert.deepEqual(f.replies().map(item => item.agentId), ['a']);
        second.text('乙');
        await waitFor(() => f.doc.last().text === '乙');
        const stopped = await f.doc.api.interruptGroupChatQueue('g1', 't1');
        assert.equal(stopped.currentReplyContinues, true);
        assert.equal(second.aborted, false);
        second.text('完');
        second.done();
        await f.idle();
        assert.deepEqual([f.requests.length, f.replies().map(item => item.content)], [2, ['甲', '乙完']]);
        assert.equal(new Set(f.doc.raw.filter(packet => packet.type === 'start').map(packet => packet.streamOperationId)).size, 2);

        void speak.message(f);
        const third = await f.request(3);
        third.text('丙');
        await waitFor(() => f.doc.last().text === '丙');
        await f.groupChat.interruptGroupRequest(f.doc.last().id);
        await f.idle();
        await pause(50);
        assert.equal(f.requests.length, 3);
    } finally { await f.close(); }
});

test('思考气泡阶段停止：发言不发出，气泡撤掉，刷新后不补出不存在的消息', async () => {
    const f = await fixture();
    try {
        void speak.message(f);
        await waitFor(() => f.doc.last()?.state === 'thinking');
        await f.doc.api.interruptGroupChatQueue('g1', 't1');
        await f.idle();
        await waitFor(() => f.doc.bubbles.size === 0);
        void speak.message(f);
        await waitFor(() => f.doc.last()?.state === 'thinking');
        f.navigate();
        await f.groupChat.interruptGroupChatQueue('g1', 't1');
        await f.idle();
        f.openDocument();
        await f.doc.attached;
        await pause(20);
        assert.deepEqual([f.doc.bubbles.size, f.requests.length, f.replies().length], [0, 0, 0]);
    } finally { await f.close(); }
});

test('关窗后发言做完并写一次；重建窗口按顺序补上错过的和进行中的', async () => {
    const f = await fixture({ members: ['a', 'b'] });
    try {
        void speak.message(f);
        const first = await f.request(1);
        first.text('甲');
        await waitFor(() => f.doc.last()?.text === '甲');
        f.closeWindow();
        first.done();
        const second = await f.request(2);
        assert.equal(first.aborted, false);
        second.text('乙');
        await pause(20);
        f.rebuildWindow();
        await waitFor(() => f.doc.last()?.text === '乙', 'live speaker');
        assert.deepEqual([...f.doc.bubbles.values()].map(item => [item.agentId, item.state]), [['a', 'done'], ['b', 'streaming']]);
        second.done();
        await f.idle();
        assert.deepEqual(f.replies().map(item => item.content), ['甲', '乙']);
    } finally { await f.close(); }
});

test('点外部链接等没有提交的导航：文档还在，正文不断', async () => {
    const f = await fixture({ mode: 'invite_only', history: seed });
    try {
        void speak.invite(f);
        const request = await f.request(1);
        request.text('前');
        await waitFor(() => f.doc.last()?.text === '前');
        f.cancelledNavigation();
        request.text('后');
        await waitFor(() => f.doc.last().text === '前后', 'body after cancelled navigation');
        request.done();
        await f.idle();
        await waitFor(() => f.doc.last().state === 'done');
    } finally { await f.close(); }
});

test('桌面推送：话题不在屏幕上也收到完整正文', async () => {
    const f = await fixture();
    try {
        f.doc.show(false);
        void speak.message(f);
        const request = await f.request(1);
        request.text('开头<<<[DESKTOP');
        await pause(30);
        assert.equal(f.doc.last().text, '');
        request.text('_PUSH]>>>内容');
        await waitFor(() => f.doc.last().text === '开头<<<[DESKTOP_PUSH]>>>内容');
        request.text('尾<<<[DESKTOP_PUSH_END]>>>');
        request.done();
        await f.idle();
        await waitFor(() => f.doc.last().text.endsWith('尾<<<[DESKTOP_PUSH_END]>>>'));
    } finally { await f.close(); }
});

test('非流式回复：直接给出整条，刷新期间完成的也接得回来', async () => {
    const f = await fixture({ stream: false });
    try {
        let answer;
        f.control.respond = () => new Response(new ReadableStream({ start(controller) { answer = text => { controller.enqueue(encode(JSON.stringify({ choices: [{ message: { content: text } }] }))); controller.close(); }; } }));
        void speak.message(f);
        await f.request(1);
        answer('整条');
        await f.idle();
        await waitFor(() => f.doc.last()?.final === '整条');
        void speak.message(f);
        await f.request(2);
        f.navigate();
        answer('第二条');
        await f.idle();
        f.openDocument();
        await waitFor(() => f.doc.last()?.final === '第二条');
        assert.equal(f.doc.bubbles.size, 1);
    } finally { await f.close(); }
});

for (const [name, stream] of [['流式', true], ['非流式', false]]) test(`${name}：文件只是被占了一下，等一会儿写上正文，后续成员照常发言`, async () => {
    const f = await fixture({ members: ['a', 'b'], stream });
    try {
        Object.assign(f.control, { failWrites: 0, failCode: 'EPERM' });
        if (!stream) f.control.respond = () => { f.control.failWrites = f.requests.length === 1 ? 1 : 0; return Response.json({ choices: [{ message: { content: `第${f.requests.length}条` } }] }); };
        void speak.message(f);
        if (stream) for (const n of [1, 2]) {
            const request = await f.request(n);
            request.text(`第${n}条`);
            await waitFor(() => f.doc.last()?.text === `第${n}条`);
            f.control.failWrites = n === 1 ? 1 : 0;
            request.done();
        }
        await waitFor(() => f.replies().length === 2);
        await f.idle();
        assert.deepEqual(f.replies().map(reply => reply.content), ['第1条', '第2条']);
    } finally { await f.close(); }
});

for (const entry of ['message', 'invite']) test(`${entry}：正文第一次没写上，之后能写了，也不拿报错说明占它的位置`, async () => {
    const f = await fixture({ mode: entry === 'invite' ? 'invite_only' : 'sequential', history: seed });
    try {
        void Promise.resolve(speak[entry](f)).catch(() => {});
        const request = await f.request(1);
        request.text('完整的正文');
        await waitFor(() => f.doc.last()?.text === '完整的正文');
        f.control.failWrites = 1;
        request.done();
        await f.idle();
        await waitFor(() => f.doc.last().state === 'done');
        assert.deepEqual(f.replies().map(reply => reply.content), ['旧回复']);
        assert.deepEqual([f.doc.last().final, f.doc.last().mark], ['完整的正文', 'unsaved']);
    } finally { await f.close(); }
});

test('终稿写不进去：正文原样留在气泡里，标明没保存，不写成中断，也不另报错；话题不会一直占用', async () => {
    const f = await fixture();
    try {
        void speak.message(f);
        const request = await f.request(1);
        request.text('要保住');
        await waitFor(() => f.doc.last()?.text === '要保住');
        f.control.failWrites = 10;
        request.done();
        await waitFor(() => f.doc.last().state === 'done', 'explicit failure');
        await waitFor(() => f.doc.last().mark === 'unsaved', '标明没保存');
        assert.deepEqual([f.doc.last().reason, f.doc.last().final], ['completed', '要保住']);
        assert.deepEqual(f.doc.shownErrors, []);
        assert.equal(f.replies().length, 0);
        await waitFor(() => f.admission.leases.size === 0, 'lease settled');
        assert.equal(f.requests.length, 1, '后续成员不再发言');
    } finally { await f.close(); }
});

test('JEV：手动成员与插队走邀请入口，插话不打断；裁决期间刷新能接回运行状态', async () => {
    let release;
    const decided = new Promise(resolve => { release = resolve; });
    const f = await fixture({ mode: 'jev', members: ['a', 'b'], history: seed, entries: { invite: true },
        decide: async () => { await decided; throw new Error('裁判不可用'); } });
    try {
        await f.doc.api.enqueueJevGroupAgent('g1', 't1', 'a');
        const first = await f.request(1);
        first.text('甲');
        await waitFor(() => f.doc.last()?.text === '甲');
        await f.doc.api.enqueueJevGroupAgent('g1', 't1', 'b');
        void speak.message(f);
        await pause(50);
        assert.equal(f.requests.length, 1);
        first.done();
        const second = await f.request(2);
        assert.ok(f.doc.raw.filter(packet => packet.type === 'start').every(packet => packet.hosted));
        second.text('乙');
        second.done();
        await waitFor(() => f.doc.queue.some(event => event.type === 'jev_arbitration_started'), 'arbitration');
        f.reload();
        await waitFor(() => f.doc.queue.some(event => event.type === 'group_queue_state' && event.reason === 'started'), 'queue state');
        await f.doc.api.interruptGroupChatQueue('g1', 't1');
        release();
        await waitFor(() => !f.groupChat.hasActiveGroupWork());
        f.reload();
        await f.doc.attached;
        await pause(20);
        assert.equal(f.doc.queue.length, 0, '已停的会话不再补发');
        assert.deepEqual(f.replies().map(item => item.content), ['旧回复', '甲', '乙']);
    } finally { await f.close(); }
});

test('设置里没有写开关时，发言、邀请、重做都默认打开；写 false 全部走原通道', async () => {
    for (const [entries, hosted] of [['unset', true], [null, false]]) {
        for (const entry of Object.keys(speak)) {
            const f = await fixture({ entries, history: seed });
            try {
                void speak[entry](f);
                const request = await f.request(1);
                request.text('新'); request.done();
                await f.idle();
                assert.equal(f.doc.raw.some(packet => packet.channel === 'group-stream:packet'), hosted, `${entry} ${entries}`);
                assert.ok(f.replies().some(item => item.content === '新'));
            } finally { await f.close(); }
        }
    }
});

test('代际：旧生产者、迟到终态和旧确认都不得复活', () => {
    const sentPackets = [];
    const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: (channel, packet) => sentPackets.push({ channel, ...packet }) });
    const host = createGroupStreamHost({ entries: ALL, getWindow: () => ({ webContents }) });
    const context = { groupId: 'g1', topicId: 't1', agentId: 'a', agentName: '甲', isGroupMessage: true };
    const event = (type, extra) => ({ type, messageId: 'm', context, ...extra });
    assert.equal(host.attach({}), false, '只认主窗口');
    host.attach(webContents);
    const old = host.open('redo', () => assert.fail('不走原通道'));
    old.send(event('agent_thinking')); old.send(event('start')); old.push('旧');
    const watched = host.subscribe(webContents, 'm');
    assert.equal(watched.text, '旧');
    const next = host.open('redo', () => assert.fail('不走原通道'));
    next.send(event('agent_thinking')); next.send(event('start')); next.push('新');
    old.push('迟到'); old.saved({ id: 'm', content: '旧' }); old.send(event('end', { fullResponse: '旧' })); old.close();
    host.acknowledge(webContents, { subscriptionId: watched.subscriptionId, operationId: watched.operationId, generation: watched.generation, revision: 99, control: 1 });
    assert.equal(host.subscribe(webContents, 'm').text, '新');
    assert.equal(sentPackets.filter(packet => packet.type === 'end').length, 0);
    next.saved({ id: 'm', role: 'assistant', agentId: 'a', topicId: 't1', content: '新' });
    next.send(event('end', { fullResponse: '新' }));
    next.send(event('end', { fullResponse: '新' })); next.send(event('start')); next.push('尾'); next.close();
    assert.deepEqual(sentPackets.filter(packet => packet.type === 'end').map(packet => packet.terminalMessage.content), ['新']);
    assert.equal(new Set(sentPackets.filter(packet => packet.type === 'start').map(packet => packet.streamOperationId)).size, 2);
    assert.equal(host.subscribe(webContents, 'm'), null);
    assert.deepEqual(host.stats(), { live: 0, unseen: 0, watchers: 2 });
    host.unsubscribe({}, watched.subscriptionId);
    assert.equal(host.stats().watchers, 2, '别的窗口不能退订');
    webContents.emit('did-navigate', {}, '');
    assert.equal(host.stats().watchers, 0);
});

const jevPicksFirst = async () => ({ answers: {
    speaker_routing: { choice: 'agent_0', probabilities: { agent_0: 0.9, end_conversation: 0.1 }, confidence: 0.9 }, continue_discussion: { noul: 0.95 },
} });
/** 退出前：正在发言的一位停在“说到一半”，另有一条消息排队。 */
async function speaking(options) {
    const f = await fixture({ members: ['a', 'b'], ...options });
    void speak.message(f);
    (await f.request(1)).text('说到一半');
    await pause(60);
    await f.admission.submit({ scope, message: { id: 'later', role: 'user', content: '排着的' }, triggerPolicy: 'reply' });
    return f;
}
const quitGroup = f => saveRepliesForQuit({ admission: f.admission, historyQueue: f.queue, sources: [f.groupChat], timeoutMs: 3000 });

for (const entries of [ALL, null]) {
    test(`退出（${entries ? '开关开' : '开关关'}）：正在发言的存成已中止，后面的不再发言，排队留着`, async () => {
        for (const mode of ['sequential', 'jev']) {
            const f = await speaking({ entries, mode, decide: jevPicksFirst });
            try {
                assert.deepEqual(await quitGroup(f), { complete: true });
                assert.deepEqual(f.replies().map(reply => [reply.content, reply.interrupted, reply.finishReason]), [['说到一半', true, 'interrupted']], mode);
                await pause(80);
                assert.equal(f.requests.length, 1);
                assert.equal(f.history().some(message => message.id === 'later'), false);
                assert.deepEqual(f.admission.snapshot(scope).map(entry => entry.message.id), ['later']);
            } finally { await f.close(); }
        }
    });
}

test('关机：群聊已生成的部分当场写入，随后的收尾不重复写', async () => {
    const f = await speaking();
    try {
        saveRepliesSync({ admission: f.admission, historyQueue: f.queue, sources: [f.groupChat] });
        assert.deepEqual(f.replies().map(reply => [reply.content, reply.interrupted]), [['说到一半', true]]);
        await quitGroup(f);
        assert.equal(f.replies().length, 1);
    } finally { await f.close(); }
});

test('退出时第一次没写上的群聊发言会补写，窗口用旧历史整份保存盖不掉', async () => {
    const f = await speaking();
    try {
        const stale = f.history();
        f.control.failWrites = 1;
        await quitGroup(f);
        assert.deepEqual(f.replies().map(reply => reply.content), ['说到一半']);
        await f.queue.replace(scope, stale, { requireExisting: true });
        assert.deepEqual(f.replies().map(reply => reply.content), ['说到一半']);
    } finally { await f.close(); }
});

test('话题或整个群被删：停掉正在说的，后面的不再说，占用放开，目录不建回来', async () => {
    for (const whole of [false, true]) for (const entries of [ALL, false]) {
        const f = await fixture({ entries, members: ['a', 'b'] });
        try {
            void speak.message(f);
            const request = await f.request(1);
            request.text('一半');
            await pause(30);
            const topic = path.dirname(f.queue.getHistoryPath(scope.itemId, scope.topicId));
            const deleted = whole ? await f.groupChat.deleteAgentGroup(scope.itemId) : await f.groupChat.deleteGroupTopic(scope.itemId, scope.topicId);
            assert.equal(deleted.success, true);
            await waitFor(() => request.aborted, '请求没有停');
            await f.idle();
            await pause(50);
            assert.equal(f.requests.length, 1, '第二位没有开口');
            assert.equal(f.admission.hasActiveWork(), false);
            assert.equal(fs.existsSync(topic), false);
            assert.equal(f.queue.pending.items.size, 0);
        } finally { await f.close(); }
    }
});
