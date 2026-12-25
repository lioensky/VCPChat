// 应用级宿主的测试夹具：真实的 chatHandlers、历史队列、准入服务和 preload 接口，只替换 Electron 与网络。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createHostedStreamFeed } from '../../modules/renderer/hostedStreamFeed.js';
const require = createRequire(import.meta.url);
const handlersPath = require.resolve('../../modules/ipc/chatHandlers.js');
const source = fs.readFileSync(handlersPath, 'utf8');
const { HistoryMutationQueue } = require('../../modules/services/historyMutationQueue.js');
const { createTopicMessageAdmissionHost } = require('../../modules/services/topicMessageAdmissionHost.js');
const preload = require('../../preloads/api/chat.js').api;
const streamCore = require('../../modules/services/chatStreamCore/index.js');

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

// 各入口默认打开；测试只打开自己要看的，其余明确关闭。
const ALL_OFF = { sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false, mainChatStreamFacts: false, chatWindowStreamFacts: false };

// defaults：不写设置文件，完全按默认值走。prepare(root)：初始化之前自己放设置文件。
async function fixture({ defaults = false, prepare = null, enabled = true, needsBody = () => true, settings = {}, runtime = null } = {}) {
    const core = streamCore.resolveMode(settings) === 'js' ? null : streamCore.streamCore();
    // Rust 数据面就绪后再开始，测试才走得到它；没有二进制时按 JS 跑。
    await waitFor(() => { core?.ensure(); return !core || core.ready || core.disabled; }, '数据面没有就绪');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-host-'));
    if (!defaults) fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ ...ALL_OFF, mainChatStreamHost: enabled, ...settings }));
    prepare?.(root);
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
        let own; // 几条同时在生成时，停一条不影响别的
        const body = new ReadableStream({ start(controller) { own = network.stream = controller; } });
        options.signal?.addEventListener('abort', () => { network.aborted = true; try { own.error(new DOMException('stop', 'AbortError')); } catch {} }, { once: true });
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
        streamRuntime: runtime?.({ root, userData, stopReply: run => module.exports.stopHostedReply(run) }),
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
        root, network, handlers, requests, calls, writes, control, queue, admission: admission.service, webContents, openDocument, doc: openDocument(),
        history: () => JSON.parse(fs.readFileSync(historyFile, 'utf8')),
        tasks: () => module.exports.getVcpStreamTaskSnapshot(),
        activeSide: () => module.exports.hasActiveSideChatWork(),
        chat: module.exports,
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

export { fixture, sse, text, scope, RECEIPT, waitFor };
