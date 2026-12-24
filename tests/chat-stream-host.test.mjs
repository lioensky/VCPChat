// 应用级宿主：真实的 chatHandlers、历史队列、准入服务和 preload 接口，只替换 Electron 与网络。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createHostedStreamFeed } from '../modules/renderer/hostedStreamFeed.js';
import { observeChatRun } from '../modules/renderer/chatRunObserver.js';
import { createWindowStreamRuntime } from '../modules/renderer/windowStreamRuntime.js';

const require = createRequire(import.meta.url);
const handlersPath = require.resolve('../modules/ipc/chatHandlers.js');
const source = fs.readFileSync(handlersPath, 'utf8');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');
const { createChatStreamHost, STREAM_ENTRIES } = require('../modules/services/chatStreamHost.js');
const preload = require('../preloads/api/chat.js').api;

const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
const RECEIPT = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
const encode = text => new TextEncoder().encode(text);
const sse = chunk => encode(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`);
const text = content => ({ choices: [{ delta: { content } }] });
async function waitFor(predicate, message = 'condition not reached') {
    const deadline = Date.now() + 10000;
    while (!await predicate()) {
        assert.ok(Date.now() < deadline, message);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

async function fixture({ enabled = true, needsBody = () => true, settings = {} } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-host-'));
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ mainChatStreamHost: enabled, ...settings }));
    const userData = path.join(root, 'UserData');
    const historyFile = path.join(userData, scope.itemId, 'topics', scope.topicId, 'history.json');
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.writeFileSync(historyFile, '[]');

    const writes = [];
    const control = { failWrites: 0 };
    const queue = new HistoryMutationQueue({ userDataDir: userData, logger: { warn() {} }, onHistoryWritten: ({ history }) => writes.push(history) });
    const write = queue.write.bind(queue);
    queue.write = async (...args) => {
        if (control.failWrites > 0) { control.failWrites--; throw new Error('磁盘已满'); }
        return write(...args);
    };

    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name), on: (name, fn) => handlers.set(name, fn) };
    let window = null;
    const admission = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {}, getMainWindow: () => window, ipcMain,
        logger: { warn() {}, error() {} },
    });
    const calls = [];
    for (const name of ['release', 'relay', 'reportUncertain', 'retain']) {
        const original = admission.service[name].bind(admission.service);
        admission.service[name] = (...args) => { calls.push(name); return original(...args); };
    }

    // 同一个 webContents，刷新时换一个新的 preload 文档。
    const webContents = Object.assign(new EventEmitter(), { id: 7, dead: false, isDestroyed() { return this.dead; } });
    window = { webContents, isDestroyed: () => webContents.dead };
    const requests = [];
    const network = async (url, options) => {
        if (url.endsWith('/interrupt')) { requests.push(JSON.parse(options.body)); return Response.json({ success: true }); }
        const body = new ReadableStream({ start(controller) { network.stream = controller; } });
        options.signal.addEventListener('abort', () => { network.aborted = true; try { network.stream.error(new DOMException('stop', 'AbortError')); } catch {} }, { once: true });
        return network.respond?.() ?? new Response(body);
    };
    const module = { exports: {} };
    const load = createRequire(handlersPath);
    const mocked = name => (name === 'electron' ? { ipcMain, dialog: {}, BrowserWindow: {} } : load(name));
    mocked.cache = Object.create(null);
    vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {
        console: { log() {}, warn() {}, error() {} }, __dirname: path.dirname(handlersPath),
        setTimeout, clearTimeout, TextDecoder, URL, AbortSignal, fetch: network,
    })(mocked, module, module.exports);
    module.exports.initialize(window, {
        USER_DATA_DIR: userData, APP_DATA_ROOT_IN_PROJECT: root, historyMutationQueue: queue, topicAdmission: admission.service,
        agentConfigManager: { readAgentConfig: async () => ({}) }, getMainWindow: () => window,
    });

    const openDocument = (webContents = window.webContents) => {
        const ipcRenderer = Object.assign(new EventEmitter(), {
            invoke: async (name, ...args) => structuredClone(await handlers.get(name)({ sender: webContents }, ...structuredClone(args))),
            send: (name, ...args) => { handlers.get(name)({ sender: webContents }, ...structuredClone(args)); },
        });
        const doc = { packets: [], raw: [], advances: [], needsBody };
        const listener = (channel, payload) => ipcRenderer.emit(channel, {}, structuredClone(payload));
        webContents.send = listener;
        doc.api = Object.fromEntries(Object.entries(preload).filter(([, entry]) => entry.build).map(([name, entry]) => [name, entry.build({ ipcRenderer })]));
        for (const name of ['vcp-stream-event', 'chat-stream:packet']) ipcRenderer.on(name, (_event, packet) => doc.raw.push({ channel: name, ...packet }));
        doc.feed = createHostedStreamFeed({ chatAPI: doc.api, isHidden: () => false, reportError: (...args) => { throw new Error(args.join(' ')); } });
        doc.feed.onVCPStreamEvent(packet => doc.packets.push(packet), context => doc.needsBody(context));
        doc.body = () => doc.raw.filter(p => p.type === 'stream-batch' || ['snapshot', 'delta'].includes(p.type) || /"content":/.test(JSON.stringify(p.chunk ?? null)));
        doc.api.onTopicAdmissionAdvance(async request => { doc.advances.push(request); await doc.api.topicAdmissionAck(request.token); });
        doc.text = () => doc.packets.filter(p => p.type === 'data').map(p => p.chunk.choices?.[0]?.delta?.content ?? '').join('');
        return doc;
    };
    const f = {
        network, handlers, requests, calls, writes, control, queue, admission: admission.service, webContents, openDocument, doc: openDocument(),
        history: () => JSON.parse(fs.readFileSync(historyFile, 'utf8')),
        tasks: () => module.exports.getVcpStreamTaskSnapshot(),
        activeSide: () => module.exports.hasActiveSideChatWork(),
        busy: () => admission.service.leases.size > 0,
        // 走真实入场：用户消息落盘并取得租约，再由窗口发出请求。
        async send(content = '问题') {
            const doc = f.doc, count = doc.advances.length;
            await doc.api.topicAdmissionSubmit({ scope, message: { id: `u${count}_${Date.now()}`, role: 'user', content }, triggerPolicy: 'reply' });
            await waitFor(() => doc.advances.length > count, 'no advance');
            const { token } = doc.advances.at(-1);
            const id = `admission_${token}`;
            const result = doc.api.sendToVCP('http://controlled.invalid', '', [], { stream: true }, id, false,
                { agentId: scope.itemId, topicId: scope.topicId, agentName: '甲', admissionToken: token });
            return { id, token, result, operationId: () => doc.packets.find(p => p.messageId === id)?.streamOperationId };
        },
        // 主窗消费端收到终态后的既有动作：保存 → 释放/中继/待核实。
        async consume(doc, run, action = 'release') {
            await waitFor(() => doc.packets.some(p => p.messageId === run.id && ['end', 'error'].includes(p.type)), 'no terminal');
            const { terminalMessage } = doc.packets.findLast(p => p.messageId === run.id && ['end', 'error'].includes(p.type));
            const saved = await doc.api.topicAdmissionPersistAssistant(scope, terminalMessage);
            const name = { release: 'topicAdmissionRelease', relay: 'topicAdmissionRelay', uncertain: 'topicAdmissionUncertain' }[action];
            return { saved, settled: await doc.api[name](scope, run.token, action === 'uncertain' ? '失败' : { saved: true }) };
        },
        reload() { webContents.emit('did-navigate', {}, 'file:///main.html'); webContents.send = () => {}; },
        closeWindow() { webContents.dead = true; webContents.emit('destroyed'); },
        // 辅助窗口：自己的 webContents 和文档。
        auxiliary(id = 20) {
            const contents = Object.assign(new EventEmitter(), { id, isDestroyed: () => false });
            return Object.assign(openDocument(contents), { contents });
        },
        topicHistory: (topicId, initial) => {
            const file = path.join(userData, scope.itemId, 'topics', topicId, 'history.json');
            if (initial) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(initial)); }
            return { write: history => fs.writeFileSync(file, JSON.stringify(history)), read: () => JSON.parse(fs.readFileSync(file, 'utf8')), exists: () => fs.existsSync(file),
                remove: () => fs.rmSync(path.dirname(file), { recursive: true }) };
        },
        // 不经准入的入口：直接发请求。
        request: (doc, topicId, id) => doc.api.sendToVCP('http://controlled.invalid', '', [], { stream: true }, id, false,
            { agentId: scope.itemId, topicId, agentName: '甲' }),
        rebuildWindow() {
            const next = Object.assign(new EventEmitter(), { id: 9, isDestroyed: () => false });
            window = { webContents: next, isDestroyed: () => false };
            f.doc = openDocument(next);
        },
        async close() {
            await admission.dispose();
            await queue.dispose();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        },
    };
    return f;
}
const replies = f => f.history().filter(m => m.role === 'assistant');
const assistantWrites = f => f.writes.filter(h => h.some(m => m.role === 'assistant')).length;

test('窗口销毁后宿主收完流，终稿只写一次并释放准入', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        assert.equal((await run.result).streamingStarted, true);
        f.network.stream.enqueue(sse(text('关窗前')));
        await waitFor(() => f.doc.text() === '关窗前');
        f.closeWindow();
        assert.equal(f.tasks().length, 1);
        assert.equal(f.network.aborted, undefined);
        f.network.stream.enqueue(sse(text(`${RECEIPT}关窗后`)));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => !f.busy());
        assert.equal(replies(f).length, 1);
        const [reply] = replies(f);
        assert.equal(reply.id, run.id);
        assert.equal(reply.content, `关窗前${RECEIPT}关窗后`);
        assert.equal(reply.finishReason, 'completed');
        assert.equal(reply.admissionTerminal, true);
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
        assert.equal(f.tasks().length, 0);
    } finally { await f.close(); }
});

test('刷新后接回：先补全已收内容再续传，不缺片不重复，提交后动作只归新窗口', async () => {
    const f = await fixture();
    try {
        const run = await f.send(), first = f.doc;
        await run.result;
        for (const part of ['一', '二', '三']) f.network.stream.enqueue(sse(text(part)));
        await waitFor(() => first.text() === '一二三');
        f.reload();
        f.network.stream.enqueue(sse(text('四')));
        await new Promise(resolve => setTimeout(resolve, 30));
        f.doc = f.openDocument();
        await waitFor(() => f.doc.text() === '一二三四');
        assert.equal(f.doc.packets[0].type, 'start');
        f.network.stream.enqueue(sse(text('五')));
        f.network.stream.enqueue(sse('[DONE]'));
        const { saved, settled } = await f.consume(f.doc, run);
        assert.equal(saved.success, true);
        assert.equal(settled.success, true);
        assert.equal(f.doc.text(), '一二三四五');
        assert.equal(first.text(), '一二三');
        assert.equal(replies(f)[0].content, '一二三四五');
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
        // 已认领的运行不再重放
        f.reload();
        f.doc = f.openDocument();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.deepEqual(f.doc.packets, []);
    } finally { await f.close(); }
});

test('无窗口期间完成的回复，重开后交给新窗口做一次提交后动作，不再写历史', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.reload();
        f.network.stream.enqueue(sse(text('后台完成')));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => !f.busy());
        f.doc = f.openDocument();
        const { saved, settled } = await f.consume(f.doc, run);
        assert.equal(saved.success, true);
        assert.equal(settled.success, true);
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
    } finally { await f.close(); }
});

test('重复终态和重复保存请求只写一次、只释放一次，迟到的旧生成被拒绝', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('答')));
        f.network.stream.enqueue(sse('[DONE]'));
        const first = await f.consume(f.doc, run);
        const again = await f.consume(f.doc, run);
        assert.equal(first.saved.success, true);
        assert.equal(again.saved.success, true);
        assert.equal(again.settled.success, true);
        const late = await f.doc.api.topicAdmissionPersistAssistant(scope,
            { id: run.id, role: 'assistant', content: '迟到', admissionToken: 'older' }).catch(error => error);
        assert.equal(late.code, 'STALE_REQUEST');
        assert.equal(replies(f)[0].content, '答');
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
    } finally { await f.close(); }
});

test('显式停止：保存已收内容一次，关闭请求；别的窗口不能取消', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('部分')));
        await waitFor(() => f.doc.text() === '部分');
        const foreign = await f.handlers.get('interrupt-vcp-request')({ sender: { id: 8 } }, { messageId: run.id, closeLocal: true });
        assert.equal(foreign.code, 'STALE_REQUEST');
        assert.equal(f.network.aborted, undefined);
        const { snapshot } = await f.doc.api.interruptVcpRequest({ messageId: run.id, streamOperationId: run.operationId(), stopSnapshot: true });
        assert.equal(snapshot.terminalMessage.content, '部分');
        const saved = await f.doc.api.topicAdmissionPersistAssistant(scope, snapshot.terminalMessage);
        const settled = await f.doc.api.topicAdmissionRelease(scope, run.token, { saved: true });
        assert.equal(saved.success, true);
        assert.equal(settled.success, true);
        assert.equal(f.network.aborted, true);
        assert.equal(replies(f)[0].finishReason, 'cancelled');
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
        assert.equal(f.doc.packets.filter(p => ['end', 'error'].includes(p.type)).length, 0);
    } finally { await f.close(); }
});

test('刷新后仍可从新窗口停止接回的回复', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.reload();
        f.doc = f.openDocument();
        await waitFor(() => f.doc.packets.some(p => p.type === 'start'));
        const receipt = await f.doc.api.interruptVcpRequest({ messageId: run.id, closeLocal: true });
        assert.equal(receipt.success, true);
        await waitFor(() => replies(f).length === 1);
        assert.equal(replies(f)[0].finishReason, 'cancelled');
        assert.equal(f.network.aborted, true);
    } finally { await f.close(); }
});

test('任何内容送达前停止并撤回提问：不写终稿，只释放', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        await f.doc.api.interruptVcpRequest({ messageId: run.id, closeLocal: true });
        const settled = await f.doc.api.topicAdmissionRelease(scope, run.token, { saved: true });
        assert.equal(settled.success, true);
        assert.equal(replies(f).length, 0);
        assert.deepEqual(f.calls, ['release']);
    } finally { await f.close(); }
});

test('保存失败：不释放、标记待核实、内容留在宿主，重开后重试成功', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.control.failWrites = 1;
        f.reload();
        f.network.stream.enqueue(sse(text('要保住的内容')));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.calls.length === 1);
        assert.deepEqual(f.calls, ['retain']);
        assert.equal(f.busy(), true);
        assert.equal(replies(f).length, 0);
        f.doc = f.openDocument();
        const { saved } = await f.consume(f.doc, run, 'uncertain');
        assert.equal(saved.success, true);
        assert.equal(replies(f)[0].content, '要保住的内容');
        await waitFor(() => !f.busy());
        assert.deepEqual(f.calls, ['retain', 'release']);
    } finally { await f.close(); }
});

test('窗口在场时保存失败：窗口收到失败回执，重试由宿主再写', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.control.failWrites = 1;
        f.network.stream.enqueue(sse(text('内容')));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.calls.length === 1);
        await f.doc.api.topicAdmissionSubmit({ scope, message: { id: 'waiting', role: 'user', content: '排队中' }, triggerPolicy: 'reply' });
        const [active, waiting] = f.admission.snapshot(scope);
        assert.deepEqual([active.state, waiting.state, f.busy()], ['uncertain', 'queued', true], '排队和占用都保留');
        const { saved } = await f.consume(f.doc, run, 'uncertain');
        assert.equal(saved.success, true);
        assert.equal(assistantWrites(f), 1);
        await waitFor(() => f.doc.advances.length === 2);
        assert.equal(f.doc.advances[1].messageId, 'waiting');
        assert.deepEqual(f.calls, ['retain', 'release']);
    } finally { await f.close(); }
});

test('保存失败后点“核对终稿”：宿主立即补存，存上就继续，存不上给出中文原因', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.control.failWrites = 2;
        f.network.stream.enqueue(sse(text('内容')));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.calls.length === 1);
        await waitFor(() => f.admission.snapshot(scope)[0].state === 'uncertain');
        const reconcile = () => f.doc.api.topicAdmissionReconcile(scope, f.admission.snapshot(scope)[0].entryId);
        const refused = await reconcile();
        assert.equal(refused.success, false);
        assert.match(refused.error, /回复仍未保存：磁盘已满/);
        assert.equal(f.busy(), true);
        assert.deepEqual(await reconcile(), { success: true, reconciled: true, messageId: run.id });
        assert.equal(assistantWrites(f), 1);
        await waitFor(() => !f.busy(), '存上后话题应当放开');
    } finally { await f.close(); }
});

test('上游拒绝请求：保存一条错误终稿，准入按失败收尾一次', async () => {
    const f = await fixture();
    try {
        f.network.respond = () => Response.json({ error: { message: '模拟限流' } }, { status: 429 });
        const run = await f.send();
        assert.equal((await run.result).streamError, true);
        const { settled } = await f.consume(f.doc, run, 'uncertain');
        assert.equal(settled.success, true);
        assert.match(replies(f)[0].content, /模拟限流/);
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['reportUncertain']);
    } finally { await f.close(); }
});

test('没有窗口但还有排队消息：照常归还，下一条入场后等窗口回来才推进', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        await f.doc.api.topicAdmissionSubmit({ scope, message: { id: 'queued', role: 'user', content: '下一条' }, triggerPolicy: 'reply' });
        f.reload();
        f.network.stream.enqueue(sse(text('答')));
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => replies(f).length === 1);
        await new Promise(resolve => setTimeout(resolve, 30));
        await waitFor(() => f.admission.snapshot(scope).map(e => `${e.message.id}:${e.state}`).join() === 'queued:advancing');
        assert.deepEqual([f.busy(), f.calls, f.admission.snapshot(scope).map(e => e.message.id)], [true, ['release'], ['queued']]);
        f.doc = f.openDocument();
        await f.consume(f.doc, run);
        await waitFor(() => f.doc.advances.length === 1);
        assert.equal(f.doc.advances[0].messageId, 'queued');
        assert.deepEqual(f.calls, ['release']);
    } finally { await f.close(); }
});

test('开关关闭时窗口销毁仍取消请求，保存走原通道', async () => {
    const f = await fixture({ enabled: false });
    try {
        const run = await f.send();
        await run.result;
        assert.equal(f.tasks()[0].cancelOnNavigation, true);
        f.network.stream.enqueue(sse(text('甲')));
        await waitFor(() => f.doc.text() === '甲');
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.doc.packets.some(p => p.type === 'end'));
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(replies(f).length, 0, '旧路径由窗口提交');
        const { saved } = await f.consume(f.doc, run);
        assert.equal(saved.success, true);
        assert.ok(Array.isArray(saved.history), '回执来自原通道');
        const next = await f.send();
        await next.result;
        f.closeWindow();
        await waitFor(() => !f.tasks().length);
        assert.equal(f.network.aborted, true);
        assert.equal(replies(f).length, 1);
    } finally { await f.close(); }
});

// 以下直接驱动宿主，覆盖计时与中继规则。
function unit(options = {}) {
    const calls = [], state = { history: [], queued: [], mutate: null, returned: [] };
    const mutate = (_scope, transform) => (state.mutate ? state.mutate(transform)
        : Promise.resolve().then(() => { state.history = transform(state.history); state.writes = (state.writes || 0) + 1; }));
    const host = createChatStreamHost({
        historyQueue: { mutate },
        admission: {
            validate: async () => {}, queuePreview: () => state.queued,
            release: async () => { calls.push('release'); return { success: true }; },
            relay: async () => { calls.push('relay'); return { success: true }; },
            reportUncertain: async () => { calls.push('uncertain'); return { success: true }; },
            retain: async () => { calls.push('retain'); return { success: true }; },
            // 与准入宿主的 removeRetracted 同义；真实实现由下面走真实存盘的测试覆盖
            removeRetracted: async (_scope, questionId, replyId) => {
                try { await mutate(_scope, history => history.filter(item => ![questionId, replyId].includes(item.id))); }
                catch (error) { return { success: false, error: error.message }; }
                state.returned.push(questionId);
                return { success: true };
            },
        },
        logger: { warn() {}, error() {} }, settleTimeoutMs: 30, commitTimeoutMs: 30, ...options,
    });
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, sent: [], send(_c, p) { this.sent.push(p); } });
    const op = host.begin(sender, 'm', 'op', { agentId: scope.itemId, topicId: scope.topicId, admissionToken: 't' });
    const finish = (content, finishReason = 'completed') => {
        host.finish(op, { type: 'end', messageId: 'm', terminalMessage: { id: 'm', role: 'assistant', content, finishReason } });
        op.finish();
    };
    return { host, sender, op, calls, state, finish };
}

test('窗口在场却没有收尾：超时后宿主自己释放一次', async () => {
    const u = unit();
    u.finish('答');
    await waitFor(() => u.calls.length === 1);
    assert.deepEqual(u.calls, ['release']);
    assert.equal(u.state.writes, 1);
    assert.deepEqual(await u.host.receipt(u.sender, 'release', scope, 't'), { success: true });
    assert.deepEqual(u.calls, ['release']);
});

test('保存超时：标记待核实，重试等待原写入而不是再写一次', async () => {
    const u = unit();
    let land, attempts = 0;
    u.state.mutate = () => { attempts++; return new Promise(resolve => { land = resolve; }); };
    u.finish('答');
    await waitFor(() => u.calls.length === 1);
    assert.deepEqual(u.calls, ['retain']);
    const retry = u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: 't' });
    land();
    assert.equal((await retry).success, true);
    assert.equal(attempts, 1);
    await waitFor(() => u.calls.length === 2);
    assert.deepEqual(u.calls, ['retain', 'release']);
});

test('停在工具返回处时窗口消失：保存后就中继，窗口回来的收尾不重复', async () => {
    const u = unit();
    u.host.emit(u.op, { type: 'stream-batch', chunks: [text(RECEIPT)], decision: { boundary: RECEIPT.length, hasPending: true, needsCompression: false } });
    u.sender.emit('render-process-gone');
    assert.equal(u.op.sender, null);
    u.finish(RECEIPT);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(u.state.writes, 1);
    assert.deepEqual(u.calls, ['relay']);
    u.host.attach(u.sender);
    await u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: 't' });
    await u.host.receipt(u.sender, 'release', scope, 't');
    assert.deepEqual(u.calls, ['relay']);
});

function subscriber({ fail = false } = {}) {
    const seen = [];
    const source = Object.fromEntries(['preview', 'control', 'commit', 'close'].map(name => [name, value => {
        seen.push(name === 'control' ? value.type : name);
        if (fail) throw new Error('subscriber');
    }]));
    return { seen, open(value) { assert.deepEqual([value.messageId, value.operationId], ['m', 'op']); return source; } };
}
const { createStreamSession } = require('../modules/chat/streamSession.js');
const session = () => createStreamSession({ sessionId: 'op', conversationKey: 'k' });

test('订阅层：落盘后 commit，保存失败发 persist_failed 并保留运行；抛错不影响提交', async () => {
    for (const fail of [false, true]) {
        const subscriptions = subscriber({ fail }), u = unit({ subscriptions });
        u.host.connect(u.op, session());
        u.state.mutate = () => Promise.reject(new Error('磁盘已满'));
        u.finish('答');
        await waitFor(() => u.calls.length === 1);
        assert.deepEqual(subscriptions.seen, ['persist_failed']);
        u.state.mutate = null;
        assert.equal((await u.host.receipt({}, 'persist', scope, { id: 'm', admissionToken: 't' })).code, 'STALE_REQUEST', '旁观窗口不能代为保存，也不能回落');
        await waitFor(() => u.calls.length === 2, '宿主自动重试');
        assert.deepEqual(subscriptions.seen, ['persist_failed', 'commit']);
        assert.deepEqual(u.calls, ['retain', 'release']);
        assert.equal(u.state.writes, 1);
    }
});

test('订阅层：撤回的生成只关闭，不 commit', async () => {
    const subscriptions = subscriber(), u = unit({ subscriptions });
    u.host.connect(u.op, session());
    u.host.finish(u.op, { terminalMessage: { id: 'm', role: 'assistant', content: '', finishReason: 'cancelled' } }, { defer: true, silent: true });
    await u.host.receipt(u.sender, 'release', scope, 't');
    assert.deepEqual(subscriptions.seen, ['withdrawn', 'close']);
    assert.equal(u.state.writes, undefined);
});

const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

test('没有人要正文时正文 IPC 为 0，状态、用量和终态照常；切回后快照补齐不重复', async () => {
    const f = await fixture({ needsBody: () => false });
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('后台一')));
        f.network.stream.enqueue(sse({ choices: [], usage: { prompt_tokens: 9 } }));
        await waitFor(() => f.doc.packets.some(p => p.chunk?.usage));
        assert.equal(f.doc.packets[0].type, 'start');
        assert.deepEqual(f.doc.body(), []);
        f.doc.needsBody = () => true;
        f.doc.feed.refresh();
        await waitFor(() => f.doc.text() === '后台一');
        f.network.stream.enqueue(sse(text('前台')));
        await waitFor(() => f.doc.text() === '后台一前台');
        f.doc.needsBody = () => false;
        f.doc.feed.refresh();
        await tick();
        const sent = f.doc.body().length;
        f.network.stream.enqueue(sse(text('后台二')));
        await tick();
        assert.equal(f.doc.body().length, sent, '退订后不再发正文');
        f.doc.needsBody = () => true;
        f.doc.feed.refresh();
        await waitFor(() => f.doc.text() === '后台一前台后台二');
        f.doc.needsBody = () => false;
        f.doc.feed.refresh();
        f.network.stream.enqueue(sse(text('结尾')));
        f.network.stream.enqueue(sse('[DONE]'));
        await f.consume(f.doc, run);
        assert.equal(replies(f)[0].content, '后台一前台后台二结尾');
        assert.equal(f.doc.text(), '后台一前台后台二');
    } finally { await f.close(); }
});

test('桌面推送跨片出现后，后台话题也订阅全文；终态先到时补齐尾部', async () => {
    const f = await fixture({ needsBody: () => false });
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('前言<<<[DESKTOP')));
        await waitFor(() => f.doc.packets.length === 1);
        await tick();
        assert.equal(f.doc.text(), '');
        f.network.stream.enqueue(sse(text('_PUSH]>>>')));
        await waitFor(() => f.doc.text() === '前言<<<[DESKTOP_PUSH]>>>');
        f.network.stream.enqueue(sse(text('<div>甲</div><<<[DESKTOP_PUSH_END]>>>')));
        f.network.stream.enqueue(sse('[DONE]'));
        await f.consume(f.doc, run);
        assert.equal(f.doc.text(), '前言<<<[DESKTOP_PUSH]>>><div>甲</div><<<[DESKTOP_PUSH_END]>>>');
    } finally { await f.close(); }
});

test('工具调用和草稿经订阅还原；重新订阅不重复调用', async () => {
    const f = await fixture();
    const kinds = () => f.doc.packets.filter(p => p.type === 'data').map(({ chunk }) => (chunk.vcpHostedToolCalls ? 'calls'
        : 'vcp_fc_preview' in chunk ? 'preview' : chunk.choices ? 'text' : 'meta'));
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('先说')));
        await waitFor(() => f.doc.text() === '先说');
        f.network.stream.enqueue(sse({ vcp_fc_preview: { parts: [{ index: 0, name: 'Tool', arguments: '{' }] } }));
        await waitFor(() => kinds().includes('preview'));
        f.network.stream.enqueue(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Tool', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
        await waitFor(() => kinds().includes('calls'));
        f.doc.needsBody = () => false; f.doc.feed.refresh();
        f.network.stream.enqueue(sse(text(`${RECEIPT}后说`)));
        await tick();
        f.doc.needsBody = () => true; f.doc.feed.refresh();
        await waitFor(() => f.doc.text() === `先说${RECEIPT}后说`);
        assert.deepEqual(kinds(), ['text', 'preview', 'calls', 'text']);
        f.network.stream.enqueue(sse('[DONE]'));
        await f.consume(f.doc, run);
    } finally { await f.close(); }
});

test('关窗后重建的主窗口接回正在进行的回复，并能发起受管的新请求', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('旧窗')));
        await waitFor(() => f.doc.text() === '旧窗');
        f.closeWindow();
        f.network.stream.enqueue(sse(text('无窗')));
        f.rebuildWindow();
        await waitFor(() => f.doc.text() === '旧窗无窗');
        f.network.stream.enqueue(sse('[DONE]'));
        const { settled } = await f.consume(f.doc, run);
        assert.equal(settled.success, true);
        const next = await f.send();
        await next.result;
        assert.equal(f.tasks()[0].cancelOnNavigation, false);
    } finally { await f.close(); }
});

test('没有窗口时放过的工具返回点不算接手：窗口回来后，下一次工具返回仍会打断接续', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        await f.doc.api.topicAdmissionSubmit({ scope, message: { id: 'queued', role: 'user', content: '插话' }, triggerPolicy: 'reply' });
        f.reload();
        f.network.stream.enqueue(sse(text(RECEIPT)));
        await tick();
        assert.deepEqual(f.requests, []);
        f.network.stream.enqueue(sse(text('接着说')));
        f.doc = f.openDocument();
        await waitFor(() => f.doc.text() === `${RECEIPT}接着说`);
        assert.equal(f.doc.packets.some(p => p.decision), false, '旧决定不重放');
        f.network.stream.enqueue(sse(text(RECEIPT)));
        await waitFor(() => f.requests.length === 1);
        assert.equal(f.doc.packets.find(p => p.decision).decision.hasPending, true);
        f.network.stream.enqueue(sse('[DONE]'));
        await f.consume(f.doc, run, 'relay');
        await waitFor(() => f.doc.advances.length === 1);
        assert.deepEqual(f.calls, ['relay']);
    } finally { await f.close(); }
});

// ── P4：侧聊、助手窗、语音窗 ─────────────────────────────────────────

const SIDE = 'sidechat_1700000000000_ab12';
const sideOn = { enabled: false, settings: { sideChatStreamHost: true } };
const question = { id: 'q', role: 'user', content: '问' };
const ended = (doc, id) => doc.packets.find(p => p.messageId === id && ['end', 'error'].includes(p.type));
const sideScope = { ...scope, topicId: SIDE };

async function side(options = sideOn) {
    const f = await fixture(options);
    const file = f.topicHistory(SIDE, [question]);
    await f.request(f.doc, SIDE, 's1');
    return { f, file, answers: () => file.read().filter(m => m.role === 'assistant') };
}

test('侧聊：成功由宿主写一次，窗口重复保存只取回执，不碰准入', async () => {
    const { f, file, answers } = await side();
    try {
        f.network.stream.enqueue(sse(text('侧聊回答')));
        await waitFor(() => f.doc.text() === '侧聊回答');
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => ended(f.doc, 's1'));
        const { terminalMessage } = ended(f.doc, 's1');
        for (let i = 0; i < 2; i++) assert.equal((await f.doc.api.topicAdmissionPersistAssistant(sideScope, terminalMessage)).success, true);
        assert.deepEqual(file.read().map(m => m.content), ['问', '侧聊回答']);
        assert.equal(answers()[0].admissionTerminal, undefined);
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, []);
        assert.equal(f.tasks().length, 0);
    } finally { await f.close(); }
});

test('侧聊：用户停止后上游按正常结束断流，仍记为已停止', async () => {
    const { f, answers } = await side();
    try {
        assert.deepEqual(await f.doc.api.getChatStreamHosts(), { main: false, side: true, assistant: false, voice: false });
        f.network.stream.enqueue(sse(text('半截')));
        await waitFor(() => f.doc.text() === '半截');
        assert.equal((await f.handlers.get('interrupt-vcp-request')({ sender: f.webContents }, { messageId: 's1' })).success, true);
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => ended(f.doc, 's1'));
        const packet = ended(f.doc, 's1');
        assert.equal(packet.finish_reason, 'cancelled');
        await f.doc.api.topicAdmissionPersistAssistant(sideScope, packet.terminalMessage);
        assert.deepEqual(answers().map(m => [m.content, m.finishReason]), [['半截', 'cancelled']]);
    } finally { await f.close(); }
});

test('侧聊：刷新后宿主收完并写一次；新文档不收重放，按话题只看状态', async () => {
    const { f, answers } = await side();
    try {
        f.network.stream.enqueue(sse(text('刷新前')));
        await waitFor(() => f.doc.text() === '刷新前');
        f.reload();
        f.network.stream.enqueue(sse(text('刷新中')));
        f.doc = f.openDocument();
        const seen = [];
        const run = await observeChatRun({ chatAPI: f.doc.api, target: sideScope, level: 1, onEvent: event => seen.push(event.type) });
        assert.equal(run.messageId, 's1');
        f.network.stream.enqueue(sse(text('刷新后')));
        f.network.stream.enqueue(sse('[DONE]'));
        await run.done;
        assert.deepEqual(seen, ['completed', 'committed']);
        assert.deepEqual(answers().map(m => m.content), ['刷新前刷新中刷新后']);
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.doc.packets, [], '不重放');
        assert.equal(JSON.stringify(f.doc.raw).includes('刷新'), false, 'L1 不含正文');
        assert.equal(await observeChatRun({ chatAPI: f.doc.api, target: sideScope, level: 1 }), null);
    } finally { await f.close(); }
});

test('侧聊：保存失败交回窗口，宿主不再过后写回；窗口不在时由宿主保住', async () => {
    const { f, answers } = await side();
    try {
        f.network.stream.enqueue(sse(text('内容')));
        f.control.failWrites = 2;
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => ended(f.doc, 's1'));
        const receipt = await f.doc.api.topicAdmissionPersistAssistant(sideScope, ended(f.doc, 's1').terminalMessage);
        assert.equal(receipt.success, false);
        f.reload();
        f.doc = f.openDocument();
        await tick();
        assert.equal(answers().length, 0, '已交回窗口的不再写');

        await f.request(f.doc, SIDE, 's2');
        f.network.stream.enqueue(sse(text('要保住')));
        await waitFor(() => f.doc.text() === '要保住');
        f.reload();
        f.control.failWrites = 1;
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.control.failWrites === 0);
        await tick();
        assert.equal(answers().length, 0);
        f.doc = f.openDocument();
        await waitFor(() => answers().length === 1);
        assert.equal(answers()[0].content, '要保住');
    } finally { await f.close(); }
});

test('侧聊：界面本地停下后保存已收内容并断开上游；一个字没收到时以窗口那句为准', async () => {
    const { f, answers } = await side();
    try {
        f.network.stream.enqueue(sse(text('部分')));
        await waitFor(() => f.doc.text() === '部分');
        const saved = await f.doc.api.topicAdmissionPersistAssistant(sideScope, { id: 's1', role: 'assistant', content: '部', finishReason: 'cancelled' });
        assert.equal(saved.success, true);
        assert.equal(f.network.aborted, true);
        assert.deepEqual([answers()[0].content, answers()[0].finishReason], ['部分', 'cancelled']);
        await f.request(f.doc, SIDE, 's2');
        await f.doc.api.topicAdmissionPersistAssistant(sideScope, { id: 's2', role: 'assistant', content: '', finishReason: 'cancelled' });
        assert.deepEqual([answers()[1].content, answers()[1].finishReason], ['', 'cancelled']);
        assert.equal(f.doc.packets.some(p => ended(f.doc, p.messageId)), false);
    } finally { await f.close(); }
});

test('侧聊：服务拒绝请求且一个字没收到时，宿主不替窗口写错误；会话已删时不建回目录', async () => {
    const { f, file, answers } = await side();
    try {
        f.network.stream.enqueue(sse(text('将被删除')));
        await waitFor(() => f.doc.text() === '将被删除');
        file.remove();
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => ended(f.doc, 's1'));
        await tick();
        assert.equal(file.exists(), false);
        assert.equal(f.tasks().length, 0);
        f.topicHistory(SIDE, [question]);
        f.network.respond = () => new Response('坏了', { status: 500 });
        assert.equal((await f.request(f.doc, SIDE, 's2')).streamError, true);
        await tick();
        assert.equal(answers().length, 0);
    } finally { await f.close(); }
});

test('侧聊：旧文档迟到的发送被拒绝；没有窗口时一直补存到成功', async () => {
    const { f, answers } = await side();
    try {
        const late = f.doc;
        f.network.stream.enqueue(sse(text('要保住')));
        await waitFor(() => late.text() === '要保住');
        f.reload();
        f.doc = f.openDocument();
        assert.equal((await f.request(late, SIDE, 's9')).aborted, true);
        assert.equal(f.tasks().map(task => task.messageId).join(), 's1');
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => answers().length === 1);
        assert.equal(answers()[0].content, '要保住');
    } finally { await f.close(); }

    const mutations = [];
    const host = createChatStreamHost({ settleTimeoutMs: 2, admission: {}, logger: { warn() {} }, historyQueue: {
        mutate: async () => { mutations.push(1); if (mutations.length < 6) throw new Error('磁盘已满'); } } });
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send() {} });
    const op = host.begin(sender, 'm', 'op', { agentId: scope.itemId, topicId: SIDE }, STREAM_ENTRIES.side);
    op.session = { snapshot: { text: '内容' } };
    sender.emit('did-navigate', {}, 'file:///x.html');
    host.finish(op, { type: 'end', terminalMessage: { id: 'm', role: 'assistant', content: '内容', finishReason: 'completed' }, messageId: 'm' });
    await waitFor(() => op.retired);
    assert.deepEqual([op.saved, mutations.length], [true, 6]);
});

test('侧聊：刷新后一个字没收到就结束、停止或出错，观察者立即得到结论', async () => {
    const endings = {
        done: f => f.network.stream.enqueue(sse('[DONE]')),
        stop: f => f.doc.api.interruptVcpRequest({ messageId: 's1', closeLocal: true }),
        error: f => f.network.stream.error(new Error('断线')),
    };
    for (const [name, end] of Object.entries(endings)) {
        const { f, answers } = await side();
        try {
            f.reload();
            f.doc = f.openDocument();
            const run = await observeChatRun({ chatAPI: f.doc.api, target: sideScope });
            await end(f);
            const event = await Promise.race([run.done, new Promise(resolve => { setTimeout(resolve, 1000, null).unref(); })]);
            assert.equal(event?.type, 'withdrawn', name + ' 应在 1 秒内有结论');
            if (name === 'error') assert.match(event.error, /断线/);
            else assert.equal(event.error, undefined);
            assert.equal(answers().length, 0);
        } finally { await f.close(); }
    }
});

for (const [name, key, topicId] of [['助手窗', 'assistantStreamHost', 'assistant_chat'], ['语音窗', 'voiceStreamHost', `voicechat_${scope.itemId}`]]) {
    const on = { enabled: false, settings: { [key]: true } };
    const start = async (options = on) => {
        const f = await fixture(options), doc = f.auxiliary();
        await f.request(doc, topicId, 'v1');
        return { f, doc, file: f.topicHistory(topicId) };
    };

    test(`${name}：成功、重复终态和失败都不落盘，终态沿用原事件形状`, async () => {
        const { f, doc, file } = await start();
        try {
            f.network.stream.enqueue(sse(text('一二')));
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => ended(doc, 'v1'));
            const end = ended(doc, 'v1');
            assert.equal(doc.text(), '一二');
            assert.deepEqual([end.mainLane, end.terminalMessage, end.body], [undefined, undefined, '一二']);
            assert.equal(await f.handlers.get('chat-stream-host:receipt')({ sender: doc.contents }, 'persist', { ...scope, topicId }, { id: 'v1' }), null);
            await f.request(doc, topicId, 'v2');
            f.network.stream.enqueue(sse(text('半句')));
            await waitFor(() => doc.text() === '一二半句');
            f.network.stream.error(new Error('断线'));
            await waitFor(() => ended(doc, 'v2'));
            assert.equal(ended(doc, 'v2').type, 'error');
            assert.equal(doc.packets.filter(p => ['end', 'error'].includes(p.type)).length, 2);
            assert.deepEqual([file.exists(), f.writes.length, f.calls.length, f.tasks().length], [false, 0, 0, 0]);
        } finally { await f.close(); }
    });

    test(`${name}：窗口消失即取消，别的窗口看不到也停不了`, async () => {
        const { f, doc, file } = await start();
        try {
            f.network.stream.enqueue(sse(text('私密')));
            await waitFor(() => doc.text() === '私密');
            assert.equal(await f.doc.api.subscribeChatStream('v1', 1), null);
            assert.equal(await f.doc.api.subscribeChatStream({ ...scope, topicId }, 3), null);
            assert.equal((await f.doc.api.interruptVcpRequest({ messageId: 'v1', closeLocal: true })).code, 'STALE_REQUEST');
            assert.equal(f.tasks()[0].cancelOnNavigation, true);
            doc.contents.emit('did-navigate', {}, 'file:///x.html');
            await waitFor(() => f.network.aborted && f.tasks().length === 0);
            assert.equal(file.exists(), false);
        } finally { await f.close(); }
    });
}

test('助手窗、语音窗：终态先于最后的正文包到达时，工具调用和草稿不丢、位置不变', async () => {
    const call = finish => ({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":1}' } }] }, ...finish }] });
    const done = call({ finish_reason: 'tool_calls' });
    const cases = [[done], [call({})], [done, text('后说')], [{ vcp_fc_preview: { parts: [{ index: 0, name: 'search', arguments: '{"q"' }] } }]];
    for (const tail of cases) {
        const results = [];
        for (const on of [false, true]) {
            const f = await fixture({ enabled: false, settings: { assistantStreamHost: on } }), doc = f.auxiliary();
            let payload = null;
            const runtime = createWindowStreamRuntime({ root: { querySelector: () => null }, contextFilter: Boolean, reportError() {},
                streamProjection: { startStreamingMessage: async () => true, appendStreamChunk: () => true,
                    projectStreamTerminal: (messageId, _reason, context, value) => { payload = value; return { messageId, context, history: [], content: '' }; } },
                historyPersistence: { commit: async value => value } });
            doc.feed.onVCPStreamEvent(event => runtime.accept(event), () => true);
            try {
                await f.request(doc, 'assistant_chat', 'v1');
                f.network.stream.enqueue(sse(text('先说')));
                await waitFor(() => doc.text() === '先说');
                await new Promise(resolve => setTimeout(resolve, 40));
                for (const chunk of [text('甲'), ...tail, '[DONE]']) f.network.stream.enqueue(sse(chunk));
                await waitFor(() => payload);
                results.push([payload.fullResponse, payload.assistantSegments]);
            } finally { await f.close(); }
        }
        assert.ok(results[0][1]?.some(segment => segment.tool_calls || segment.tool_call_draft));
        assert.deepEqual(results[1], results[0]);
    }
});

test('侧聊：上游接受了中止却不断流时，三秒后由主进程断开，迟到的内容不写进历史', async () => {
    const { f, answers } = await side({ enabled: false, settings: { sideChatStreamHost: true, vcpServerUrl: 'http://controlled.invalid', vcpApiKey: '' } });
    try {
        assert.equal((await f.doc.api.interruptVcpRequest({ messageId: 's1' })).success, true);
        assert.equal(f.network.aborted, undefined, '先给上游时间自己收尾');
        await waitFor(() => f.network.aborted === true);
        await waitFor(() => f.tasks().length === 0);
        assert.equal(answers().length, 0);

        await f.request(f.doc, SIDE, 's2');
        f.network.stream.enqueue(sse(text('已收到')));
        await waitFor(() => f.doc.text() === '已收到');
        await f.doc.api.interruptVcpRequest({ messageId: 's2' });
        await waitFor(() => answers().length === 1);
        assert.deepEqual([answers()[0].content, answers()[0].finishReason], ['已收到', 'cancelled']);
    } finally { await f.close(); }
});

test('侧聊：请求刚登记、会话还没就绪就刷新，新界面仍能等到这条回复', async () => {
    const f = await fixture(sideOn);
    try {
        const file = f.topicHistory(SIDE, [question]);
        const sending = f.request(f.doc, SIDE, 's1');
        assert.equal(f.tasks().length, 1);
        f.reload();
        f.doc = f.openDocument();
        const watching = observeChatRun({ chatAPI: f.doc.api, target: sideScope });
        await sending;
        const run = await watching;
        assert.equal(run?.messageId, 's1');
        f.network.stream.enqueue(sse(text('回答')));
        f.network.stream.enqueue(sse('[DONE]'));
        assert.equal((await run.done).type, 'committed');
        assert.deepEqual(file.read().map(m => m.content), ['问', '回答']);
    } finally { await f.close(); }
});

test('侧聊：保存失败过的回复不算结束，补存成功后观察者得到 committed，并排在后来的提问之前', async () => {
    const { f, file } = await side();
    try {
        f.network.stream.enqueue(sse(text('回答')));
        await waitFor(() => f.doc.text() === '回答');
        f.reload();
        f.control.failWrites = 1;
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.control.failWrites === 0);
        await tick();
        file.write([question, { id: 'q2', role: 'user', content: '再问', timestamp: Date.now() + 1000 }]);
        f.doc = f.openDocument();
        const run = await observeChatRun({ chatAPI: f.doc.api, target: sideScope });
        assert.equal(run.failed, true);
        assert.equal((await run.done).type, 'committed');
        assert.deepEqual(file.read().map(m => m.content), ['问', '回答', '再问']);
    } finally { await f.close(); }
});

test('侧聊：连续两条都没存上时，按话题订阅会列出更早那条，两条都能单独等到补存', async () => {
    const { f, file } = await side();
    try {
        for (const [id, body] of [['s1', '一'], ['s2', '二']]) {
            if (id === 's2') await f.request(f.doc, SIDE, id);
            f.network.stream.enqueue(sse(text(body)));
            await waitFor(() => f.doc.text() === body);
            f.reload();
            f.control.failWrites = 9;
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => f.control.failWrites < 9);
            f.doc = f.openDocument();
            await waitFor(() => f.control.failWrites < 8);
        }
        const last = await observeChatRun({ chatAPI: f.doc.api, target: sideScope });
        assert.deepEqual([last.messageId, last.earlier], ['s2', ['s1']]);
        const first = await observeChatRun({ chatAPI: f.doc.api, target: 's1' });
        f.control.failWrites = 0;
        f.reload();
        f.doc = f.openDocument();
        await waitFor(() => file.read().filter(m => m.role === 'assistant').length === 2);
        assert.equal(first.failed, true);
    } finally { await f.close(); }
});

test('退出守卫：侧聊标签没打开时，生成中和没存上的回复仍计入', async () => {
    const { f, answers } = await side();
    try {
        assert.equal(f.activeSide(), true);
        f.network.stream.enqueue(sse(text('回答')));
        await waitFor(() => f.doc.text() === '回答');
        f.reload();
        f.control.failWrites = 1;
        f.network.stream.enqueue(sse('[DONE]'));
        await waitFor(() => f.control.failWrites === 0);
        assert.deepEqual([f.tasks().length, f.activeSide()], [0, true]);
        f.doc = f.openDocument(); // 界面重开时立即补存一次
        await waitFor(() => answers().length === 1);
        await waitFor(() => !f.activeSide());
    } finally { await f.close(); }
    const off = await side({ enabled: false });
    try { assert.equal(off.f.activeSide(), false); } finally { await off.f.close(); }
});

test('开关关闭时各入口仍是原事件：逐片直送、无宿主标记、不落盘', async () => {
    for (const topicId of [SIDE, 'assistant_chat', `voicechat_${scope.itemId}`]) {
        const f = await fixture({ enabled: false });
        try {
            const doc = topicId === SIDE ? f.doc : f.auxiliary();
            await f.request(doc, topicId, 'o1');
            f.network.stream.enqueue(sse(text('一')));
            f.network.stream.enqueue(sse(text('二')));
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => ended(doc, 'o1'));
            assert.deepEqual(doc.packets.map(({ streamOperationId, context, ...packet }) => packet), [
                { type: 'data', chunk: text('一'), messageId: 'o1' }, { type: 'data', chunk: text('二'), messageId: 'o1' }, { type: 'end', messageId: 'o1' }]);
            assert.equal(f.writes.length, 0);
            assert.equal(await doc.api.subscribeChatStream('o1'), null);
        } finally { await f.close(); }
    }
});

test('每个入口只认自己的开关', async () => {
    const f = await fixture(sideOn);
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('主聊')));
        await waitFor(() => f.doc.text() === '主聊');
        assert.equal(f.doc.packets[0].hosted, undefined);
        assert.equal(f.tasks()[0].cancelOnNavigation, true);
        const doc = f.auxiliary();
        await f.request(doc, 'assistant_chat', 'a1');
        f.network.stream.enqueue(sse(text('助手')));
        await waitFor(() => doc.text() === '助手');
        assert.equal(doc.packets[0].hosted, undefined);
    } finally { await f.close(); }
});

test('只开别的入口时，主聊撤回仍走原路径', async () => {
    for (const key of ['sideChatStreamHost', 'voiceStreamHost']) {
        const f = await fixture({ enabled: false, settings: { [key]: true } });
        try {
            const run = await f.send();
            await run.result;
            const userMessageId = f.history().find(m => m.role === 'user').id;
            assert.equal(await f.doc.api.retractStreamReply(scope, run.token, { messageId: run.id, userMessageId }), null);
            assert.equal(f.history().length, 1);
        } finally { await f.close(); }
    }
});

test('授权观察：默认看不到；授到 L2 只有尾部；撤销或换文档后立即停；不能取消；旧文档收不到新内容', async () => {
    const contents = id => Object.assign(new EventEmitter(), { id, sent: [], isDestroyed: () => false, send(_channel, packet) { this.sent.push(packet); } });
    const owner = contents(1), guest = contents(2), slow = contents(3);
    const { createStreamSubscriptions } = require('../modules/services/streamSubscriptions.js');
    const host = createChatStreamHost({ historyQueue: {}, admission: {}, subscriptions: createStreamSubscriptions() });
    const { createStreamSession } = require('../modules/chat/streamSession.js');
    const op = host.begin(owner, 'm', 'op', { agentId: scope.itemId, topicId: scope.topicId, admissionToken: 't' });
    const live = createStreamSession({ sessionId: 'op', conversationKey: op.key });
    host.connect(op, live);
    assert.equal(host.subscribe(guest, 'm', 1), null);
    const revoke = host.grant(guest, scope, 2);
    host.grant(slow, scope, 1);
    host.grant(guest, { ...scope, topicId: 'other' }, 3);
    const seen = host.subscribe(guest, scope, 3);
    assert.equal(seen.level, 2, '不能超过授权');
    assert.equal(host.subscribe(guest, 'm', 9), null);
    host.subscribe(slow, 'm', 1);
    const main = host.subscribe(owner, 'm');
    live.pushChunk('甲'.repeat(300));
    assert.equal(guest.sent.at(-1).type, 'tail');
    assert.equal(guest.sent.at(-1).text.length, 120);
    assert.equal(owner.sent.at(-1).text.length, 300);
    assert.equal(slow.sent.length, 0);
    host.acknowledge(guest, { subscriptionId: main.subscriptionId, operationId: 'op', generation: main.generation, revision: 99 });
    revoke();
    const before = guest.sent.length;
    live.pushChunk('撤销后');
    assert.equal(guest.sent.length, before);
    assert.equal(host.subscribe(guest, 'm', 1), null);
    host.grant(guest, scope, 1);
    guest.emit('did-navigate', {}, 'file:///other.html');
    assert.equal(host.subscribe(guest, 'm', 1), null, '授权不跟到新文档');
    assert.equal(op.sender, owner);
    owner.emit('did-navigate', {}, 'file:///main.html');
    const old = owner.sent.length;
    live.pushChunk('旧文档不应收到');
    assert.equal(owner.sent.length, old);
});

test('没有窗口、先失败后成功的保存：存上就归还一次，窗口回来不重复', async () => {
    for (const late of [false, true]) {
        const u = unit();
        u.sender.emit('did-navigate');
        let land, attempts = 0;
        u.state.mutate = () => (++attempts > 1 ? Promise.resolve()
            : late ? new Promise(resolve => { land = resolve; }) : Promise.reject(new Error('磁盘已满')));
        // 保存失败后自动重试，或超时的写入迟到成功；窗口先回来过一次并触发收尾。
        u.host.attach(u.sender);
        u.finish('答');
        await waitFor(() => u.calls.includes('retain'));
        u.sender.emit('did-navigate');
        land?.();
        await waitFor(() => u.calls.includes('release'));
        u.host.attach(u.sender);
        await tick(60);
        assert.deepEqual(u.calls, ['retain', 'release']);
    }
});

test('已归宿主的请求：过期文档得到明确拒绝，不回落；异步等待期间换了文档也不算认领', async () => {
    const f = await fixture();
    try {
        const run = await f.send(), old = f.doc;
        await run.result;
        f.network.stream.enqueue(sse(text('完整正文')));
        await waitFor(() => old.text() === '完整正文');
        const message = { id: run.id, role: 'assistant', content: '半截', admissionToken: run.token };
        const waiting = old.api.topicAdmissionPersistAssistant(scope, message);
        f.reload();
        for (const reply of [await old.api.topicAdmissionPersistAssistant(scope, message),
            await old.api.topicAdmissionRelease(scope, run.token, { saved: true }),
            await old.api.topicAdmissionUncertain(scope, run.token, '失败')]) assert.equal(reply.code, 'STALE_REQUEST');
        assert.equal(f.busy(), true);
        f.doc = f.openDocument();
        f.network.stream.enqueue(sse('[DONE]'));
        const { saved } = await f.consume(f.doc, run);
        assert.equal((await waiting).code, 'STALE_REQUEST');
        assert.equal(saved.success, true);
        assert.equal(replies(f)[0].content, '完整正文');
        assert.equal(assistantWrites(f), 1);
        assert.deepEqual(f.calls, ['release']);
    } finally { await f.close(); }
});

test('回执淘汰后，迟到的保存和释放仍被拒绝', async () => {
    const u = unit();
    u.finish('答');
    await u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: 't' });
    await u.host.receipt(u.sender, 'release', scope, 't');
    for (let i = 0; i < 260; i++) {
        const op = u.host.begin(u.sender, `m${i}`, `op${i}`, { agentId: scope.itemId, topicId: scope.topicId, admissionToken: `t${i}` });
        u.host.finish(op, { type: 'end', messageId: op.id, terminalMessage: { id: op.id, role: 'assistant', content: '', finishReason: 'completed' } });
        await u.host.receipt(u.sender, 'persist', scope, { id: op.id, admissionToken: op.token });
        await u.host.receipt(u.sender, 'release', scope, op.token);
    }
    assert.equal((await u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: 't' })).code, 'STALE_REQUEST');
    assert.equal((await u.host.receipt(u.sender, 'release', scope, 't')).code, 'STALE_REQUEST');
    assert.equal(await u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: '别处' }), null, '不归宿主的同名消息走原通道');
});

test('宿主自动补存成功后通知窗口', async () => {
    const u = unit();
    u.state.mutate = () => Promise.reject(new Error('磁盘已满'));
    u.finish('答');
    await waitFor(() => u.calls.includes('retain'));
    assert.equal(u.sender.sent.some(p => p.type === 'stream-saved'), false);
    u.state.mutate = null;
    await waitFor(() => u.calls.includes('release'));
    assert.equal(u.sender.sent.filter(p => p.type === 'stream-saved' && p.messageId === 'm').length, 1);
});

const seed = u => { u.op.questionId = 'q'; u.state.history = [{ id: 'q', role: 'user' }, { id: 'other', role: 'user' }]; };
const retract = u => u.host.retract(u.sender, scope, 't', { messageId: 'm', userMessageId: 'q' });

test('撤回：首包已发出也不留孤立回复；等在途写入、取消重试，删除后才释放', async () => {
    // 生成中
    let u = unit();
    seed(u);
    u.host.emit(u.op, { type: 'stream-batch', chunks: [text('abc')], decision: null });
    u.op.stop = () => u.host.finish(u.op, { type: 'end', terminalMessage: { id: 'm', role: 'assistant', content: 'abc', finishReason: 'cancelled' } }, { silent: true });
    assert.equal((await retract(u)).success, true);
    assert.deepEqual(u.state.history.map(m => m.id), ['other']);
    await waitFor(() => u.calls.length);
    assert.deepEqual(u.calls, ['release']);
    assert.equal((await u.host.receipt(u.sender, 'persist', scope, { id: 'm', admissionToken: 't' })).success, true);
    assert.deepEqual(u.state.history.map(m => m.id), ['other'], '迟到的保存不写回');
    // 写入在途
    u = unit();
    seed(u);
    let land;
    u.state.mutate = transform => new Promise(resolve => { land = () => { u.state.history = transform(u.state.history); u.state.mutate = null; resolve(); }; });
    u.finish('abc');
    await waitFor(() => land);
    const pending = retract(u);
    await tick(10);
    assert.deepEqual(u.calls, []);
    land();
    assert.equal((await pending).success, true);
    assert.deepEqual(u.state.history.map(m => m.id), ['other']);
    await waitFor(() => u.calls.length);
    assert.deepEqual(u.calls, ['release']);
    // 保存失败、等待重试
    u = unit();
    seed(u);
    u.state.mutate = () => Promise.reject(new Error('磁盘已满'));
    u.finish('abc');
    await waitFor(() => u.calls.includes('retain'));
    u.state.mutate = null;
    assert.equal((await retract(u)).success, true);
    await tick(80);
    assert.deepEqual(u.state.history.map(m => m.id), ['other']);
    assert.deepEqual(u.calls, ['retain', 'release']);
});

test('撤回等在途写入超时：先回报没删完，写入落定后仍会删掉并交还提问', async () => {
    const u = unit();
    seed(u);
    let land;
    u.state.mutate = transform => new Promise(resolve => { land = () => { u.state.history = transform(u.state.history); u.state.mutate = null; resolve(); }; });
    u.finish('abc');
    await waitFor(() => land);
    assert.equal((await retract(u)).success, false);
    assert.deepEqual(u.state.returned, []);
    land();
    await waitFor(() => u.calls.length);
    assert.deepEqual([u.state.history.map(m => m.id), u.state.returned, u.calls], [['other'], ['q'], ['release']]);
});

for (const hosted of [true, false]) {
    test(`撤回后删除完成前刷新：提问记账，新窗口领到后放回输入框（${hosted ? '回复中' : '请求登记前'}）`, async () => {
        const f = await fixture();
        try {
            let id, token;
            if (hosted) {
                const run = await f.send();
                await run.result;
                ({ id, token } = run);
            } else {
                await f.doc.api.topicAdmissionSubmit({ scope, message: { id: 'q', role: 'user', content: '问题' }, triggerPolicy: 'reply' });
                await waitFor(() => f.doc.advances.length === 1);
                token = f.doc.advances[0].token;
                id = `admission_${token}`;
            }
            const [question] = f.history();
            const mutate = f.queue.mutate.bind(f.queue);
            let open;
            const gate = new Promise(resolve => { open = resolve; });
            f.queue.mutate = async (...args) => { await gate; return mutate(...args); };
            void f.doc.api.retractStreamReply(scope, token, { messageId: id, userMessageId: question.id });
            await tick(20);
            f.reload();
            f.doc = f.openDocument();
            open();
            await waitFor(async () => (await f.doc.api.topicAdmissionListReturned()).messages.length === 1);
            const { messages: [entry] } = await f.doc.api.topicAdmissionListReturned();
            assert.deepEqual([entry.scope, entry.message.content, entry.replyId], [scope, '问题', id]);
            assert.deepEqual(f.history(), []);
            await f.doc.api.topicAdmissionConfirmReturned([entry.entryId]);
            assert.deepEqual((await f.doc.api.topicAdmissionListReturned()).messages, []);
            await waitFor(() => !f.busy());
        } finally { await f.close(); }
    });
}

test('撤回时删除失败：明确报错，占用照样归还', async () => {
    const u = unit();
    seed(u);
    u.finish('abc');
    await waitFor(() => u.state.writes === 1);
    u.state.mutate = () => Promise.reject(new Error('磁盘已满'));
    const result = await retract(u);
    assert.deepEqual([result.success, result.error], [false, '磁盘已满']);
    await waitFor(() => u.calls.length);
    assert.deepEqual(u.calls, ['release']);
    assert.equal((await retract(u)).code, 'STALE_REQUEST', '占用已归还，撤回过期');
});

test('撤回早于请求登记：主进程删掉提问并归还占用，随后到达的请求不发出', async () => {
    const f = await fixture();
    try {
        await f.doc.api.topicAdmissionSubmit({ scope, message: { id: 'q', role: 'user', content: '问' }, triggerPolicy: 'reply' });
        await waitFor(() => f.doc.advances.length === 1);
        const [{ token }] = f.doc.advances, id = `admission_${token}`;
        assert.equal(await f.doc.api.retractStreamReply(scope, token, { messageId: id, userMessageId: '别的提问' }).then(r => r.code), 'STALE_REQUEST');
        assert.deepEqual(await f.doc.api.retractStreamReply(scope, token, { messageId: id, userMessageId: 'q' }), { success: true });
        assert.deepEqual(f.history(), []);
        const result = await f.doc.api.sendToVCP('http://controlled.invalid', '', [], { stream: true }, id, false,
            { agentId: scope.itemId, topicId: scope.topicId, admissionToken: token });
        assert.equal(result.aborted, true);
        assert.equal(f.network.stream, undefined);
        await waitFor(() => !f.busy());
    } finally { await f.close(); }
});

test('提问后立即撤回：真实存盘里不留问答，占用归还，上游关闭', async () => {
    const f = await fixture();
    try {
        const run = await f.send();
        await run.result;
        f.network.stream.enqueue(sse(text('abc')));
        await waitFor(() => f.doc.text() === 'abc');
        const [{ id: userMessageId }] = f.history();
        const [retracted, stopped] = await Promise.all([
            f.doc.api.retractStreamReply(scope, run.token, { messageId: run.id, userMessageId }),
            f.doc.api.interruptVcpRequest({ messageId: run.id, closeLocal: true })]);
        assert.deepEqual([retracted.success, stopped.success, stopped.matched], [true, true, true]);
        assert.deepEqual(f.history(), []);
        await waitFor(() => !f.busy());
        assert.equal(f.network.aborted, true);
    } finally { await f.close(); }
});

function feedHarness(host, sender) {
    let packet = null, answer = null;
    const subscribed = [], seen = [];
    const feed = createHostedStreamFeed({ isHidden: () => false, chatAPI: {
        onVCPStreamEvent: callback => { packet = callback; }, onChatStreamPacket: () => {}, ackChatStream() {}, unsubscribeChatStream() {},
        subscribeChatStream: id => { subscribed.push(id); return new Promise(resolve => { const early = host.subscribe(sender, id); answer = value => resolve(value === undefined ? early : value); }); },
    } });
    sender.send = (_channel, value) => packet(value);
    feed.onVCPStreamEvent(event => seen.push(event.type), () => true);
    return { feed, subscribed, seen, answer: value => answer(value) };
}
const realSubscriptions = () => require('../modules/services/streamSubscriptions.js').createStreamSubscriptions();

test('登记后、接上会话前刷新：会话就绪后窗口重新订阅到正文', async () => {
    for (const slow of [false, true]) {
        const u = unit({ subscriptions: realSubscriptions() }), h = feedHarness(u.host, u.sender);
        u.host.attach(u.sender);
        assert.deepEqual(h.subscribed, ['m']);
        if (!slow) { h.answer(); await tick(5); }
        u.host.connect(u.op, session());
        if (slow) { h.answer(); await tick(5); } // 空回执晚于会话就绪的通知
        assert.deepEqual(h.subscribed, ['m', 'm']);
    }
});

test('显式停止与订阅交错：窗口收到结束通知，不留运行、不反复订阅', async () => {
    const u = unit({ subscriptions: realSubscriptions() }), h = feedHarness(u.host, u.sender);
    u.host.connect(u.op, session());
    u.host.emit(u.op, { type: 'stream-batch', chunks: [text('a')], decision: null });
    assert.deepEqual(h.subscribed, ['m']);
    u.host.finish(u.op, { type: 'end', cancelled: true, terminalMessage: { id: 'm', role: 'assistant', content: 'a', finishReason: 'cancelled' } }, { silent: true });
    h.answer(null);
    await tick(5);
    h.feed.refresh();
    h.feed.refresh();
    assert.deepEqual(h.subscribed, ['m']);
    assert.equal(h.seen.includes('end'), false);
});

test('窗口安全点改用增量事实：助手窗归宿主后，事件上的标记与原路径一致；侧聊由主进程判断，不带标记', async () => {
    for (const on of [false, true]) {
        const f = await fixture({ enabled: false, settings: { chatWindowStreamFacts: true, assistantStreamHost: on, sideChatStreamHost: true } }), doc = f.auxiliary();
        try {
            await f.request(doc, 'assistant_chat', 'v1');
            f.network.stream.enqueue(sse(text('一段')));
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => ended(doc, 'v1'));
            assert.equal(doc.text(), '一段');
            assert.deepEqual([...new Set(doc.packets.map(p => p.streamFacts))], [true], on ? '归宿主' : '原路径');
            f.topicHistory(SIDE, [question]);
            await f.request(f.doc, SIDE, 's1');
            f.network.stream.enqueue(sse(text('侧聊')));
            f.network.stream.enqueue(sse('[DONE]'));
            await waitFor(() => ended(f.doc, 's1'));
            assert.ok(f.doc.packets.every(p => p.streamFacts === undefined && p.mainLane));
        } finally { await f.close(); }
    }
});

test('主进程改用增量事实：归宿主的侧聊、助手窗照常可订阅，终稿与原算法相同', async () => {
    const call = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":1}' } }] }, finish_reason: 'tool_calls' }] };
    const results = [];
    for (const facts of [false, true]) {
        const f = await fixture({ enabled: false, settings: { mainChatStreamFacts: facts, assistantStreamHost: true, sideChatStreamHost: true } });
        const aux = f.auxiliary(), file = f.topicHistory(SIDE, [question]);
        try {
            const seen = [];
            for (const [doc, topic, id] of [[f.doc, SIDE, 's1'], [aux, 'assistant_chat', 'v1']]) {
                await f.request(doc, topic, id);
                f.network.stream.enqueue(sse(text('先说')));
                await waitFor(() => doc.text() === '先说', '订阅不到正文');
                for (const chunk of [call, text(`${RECEIPT}后说`), '[DONE]']) f.network.stream.enqueue(sse(chunk));
                await waitFor(() => ended(doc, id));
                const { terminalMessage, body, segments } = ended(doc, id);
                seen.push(doc.text(), terminalMessage?.content ?? body, terminalMessage?.assistantSegments ?? segments);
            }
            await waitFor(() => file.read().length === 2);
            seen.push(file.read()[1].content, file.read()[1].assistantSegments);
            results.push(JSON.parse(JSON.stringify(seen)));
        } finally { await f.close(); }
    }
    assert.ok(results[0][2]?.length);
    assert.deepEqual(results[1], results[0]);
});
