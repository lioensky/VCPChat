// 回复中、排队时刷新主窗口：走真实的 preload、send-to-vcp 与准入宿主，网络受控。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const handlersPath = require.resolve('../modules/ipc/chatHandlers.js');
const source = fs.readFileSync(handlersPath, 'utf8');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost.js');
const preload = require('../preloads/api/chat.js').api;
const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
const until = async (predicate, message) => {
    const deadline = Date.now() + 20000;
    while (!predicate()) { assert.ok(Date.now() < deadline, message); await new Promise(resolve => setTimeout(resolve, 5)); }
};

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-chat-reload-'));
    const userDataDir = path.join(root, 'UserData');
    const queue = new HistoryMutationQueue({ userDataDir, logger: { warn() {} } });
    const file = queue.getHistoryPath(scope.itemId, scope.topicId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[]');
    // 这里验的是退回旧路径时的刷新；应用统一接收时见 chat-stream-host.test.mjs。
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ mainChatStreamHost: false, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false }));
    const handlers = new Map(), requests = [];
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler() {}, on() {} };
    const webContents = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false });
    const window = { webContents, isDestroyed: () => false };
    const admission = await createTopicMessageAdmissionHost({
        appDataRoot: root, historyQueue: queue, validate: async () => {}, getMainWindow: () => window, ipcMain,
        logger: { warn() {}, error() {} },
    });
    t.after(async () => { await admission.dispose(); await queue.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
    const network = async (_url, { signal }) => {
        const request = { aborted: false };
        requests.push(request);
        return new Response(new ReadableStream({ start(controller) {
            request.send = content => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
            signal.addEventListener('abort', () => {
                request.aborted = true;
                try { controller.error(new DOMException('stop', 'AbortError')); } catch { /* 已结束 */ }
            }, { once: true });
        } }));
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
        USER_DATA_DIR: userDataDir, APP_DATA_ROOT_IN_PROJECT: root, historyMutationQueue: queue,
        topicAdmission: admission.service, agentConfigManager: { readAgentConfig: async () => ({}) },
    });
    // 每次刷新都是同一个 webContents 里的一份新文档
    const open = () => {
        const ipcRenderer = Object.assign(new EventEmitter(), {
            invoke: async (name, ...args) => structuredClone(await handlers.get(name)({ sender: webContents }, ...structuredClone(args))),
        });
        webContents.send = (channel, payload) => ipcRenderer.emit(channel, {}, structuredClone(payload));
        const page = { advances: [], alive: true };
        page.api = Object.fromEntries(Object.entries(preload).filter(([, entry]) => entry.build)
            .map(([name, entry]) => [name, entry.build({ ipcRenderer })]));
        page.api.onTopicAdmissionAdvance(async request => {
            page.advances.push(request.messageId);
            await page.api.topicAdmissionAck(request.token);
            page.result = page.api.sendToVCP('http://controlled.invalid', '', [], { stream: true }, `admission_${request.token}`, false,
                { agentId: scope.itemId, topicId: scope.topicId, admissionToken: request.token });
        });
        return page;
    };
    return { open, requests, service: admission.service,
        reload() {
            webContents.emit('did-start-navigation', {}, 'file:///main.html', false, true);
            webContents.emit('did-navigate', {}, 'file:///main.html');
            return open();
        },
        ask: (page, id) => page.api.topicAdmissionSubmit({ scope, message: { id, role: 'user', content: id }, triggerPolicy: 'reply' }),
        history: () => JSON.parse(fs.readFileSync(file, 'utf8')).map(message => message.id) };
}

test('回复中刷新：旧请求中止、话题放开，排队的和之后发的都照常推进', async t => {
    const f = await fixture(t);
    const before = f.open();
    await f.ask(before, 'q1');
    await until(() => f.requests.length === 1, '第一问没有发出');
    f.requests[0].send('一半');
    await f.ask(before, 'q2');
    const after = f.reload();
    await until(() => f.requests.length === 2, '刷新后排队的消息没有推进');
    assert.equal(f.requests[0].aborted, true);
    assert.deepEqual(after.advances, ['q2']);
    const last = f.reload();
    await f.ask(last, 'q3');
    await until(() => f.requests.length === 3, '刷新后再发的消息没有推进');
    assert.deepEqual(last.advances, ['q3']);
    assert.deepEqual(f.history(), ['q1', 'q2', 'q3']);
});

test('已推进、请求还没发出就刷新：由新窗口原样推进，只发一次', async t => {
    const f = await fixture(t);
    const before = f.open();
    let late;
    before.api.sendToVCP = (...args) => { late = args; };
    await f.ask(before, 'q1');
    await until(() => late, '没有推进');
    const after = f.reload();
    await until(() => f.requests.length === 1, '新窗口没有推进');
    assert.deepEqual(after.advances, ['q1']);
    assert.equal(f.service.leases.size, 1);
    assert.deepEqual(f.history(), ['q1']);
});
