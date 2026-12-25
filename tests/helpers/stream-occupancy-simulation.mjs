// 占用生命周期的随机时序模拟：真实的准入服务、准入宿主、应用级宿主、chatHandlers、preload 接口和流桥；
// Electron、磁盘、网络、时钟换成内存里的闸门，由一个带种子的调度器决定每一步先后和成败。
// 状态表见 docs/VChat-Stream-Core-P2-States.md。单独重放：node tests/helpers/stream-occupancy-simulation.mjs <种子> <on|off> [late]
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const turn = setImmediate;
const settled = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => turn(resolve)); };

// 虚拟时钟：先于被测模块装好，计时器只在调度器拨钟时触发。
const clock = { now: 0, timers: new Map(), next: 1 };
globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const timer = { id: clock.next++, at: clock.now + Number(ms || 0), fn: () => fn(...args), unref() { return timer; }, ref() { return timer; }, hasRef: () => false };
    clock.timers.set(timer.id, timer);
    return timer;
};
globalThis.clearTimeout = timer => { if (timer) clock.timers.delete(timer.id); };
const dueTimer = () => [...clock.timers.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
function fireTimer() {
    const timer = dueTimer();
    clock.timers.delete(timer.id);
    clock.now = Math.max(clock.now, timer.at);
    timer.fn();
}

// 这些模块只碰磁盘，换成内存实现，否则真实 I/O 会让先后不可重放。
const replace = (name, exports) => {
    const file = require.resolve(name);
    require.cache[file] = { id: file, filename: file, loaded: true, children: [], paths: [], exports };
};
let world = null;
const realFs = require('fs-extra');
replace('fs-extra', new Proxy(realFs, { get(target, key) {
    if (key === 'pathExists') return async () => true;
    if (key === 'readJson') return async () => ({});
    if (key === 'readJsonSync') return () => ({ mainChatStreamHost: world.enabled, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false });
    return target[key];
} }));
replace('../../modules/services/topicMessageAdmissionStore.js', { createTopicMessageAdmissionStore: () => world.store });
replace('../../modules/modelUsageTracker.js', { recordModelUsage: async () => {} });

const handlersPath = require.resolve('../../modules/ipc/chatHandlers.js');
const loadHandlers = vm.compileFunction(fs.readFileSync(handlersPath, 'utf8'),
    ['require', 'module', 'exports', '__dirname', 'fetch', 'console'], { filename: handlersPath });
const { createTopicMessageAdmissionHost } = require('../../modules/services/topicMessageAdmissionHost.js');
const preload = require('../../preloads/api/chat.js').api;
const { createVcpStreamBridge } = await import('../../modules/chat/vcpStreamBridge.js');
const { createReturnedMessageReceiver } = await import('../../modules/renderer/returnedMessages.js');
const { createHostedStreamFeed } = await import('../../modules/renderer/hostedStreamFeed.js');
const { prepareTopicAdmissionSingleChat } = await import('../../modules/chat/topicAdmissionSingleChat.js');
await require('../../modules/chat/sleepStreamRequests.js').createSleepStreamRequests({ resume() {} });

const TOPICS = ['topic-a', 'topic-b'].map(topicId => Object.freeze({ itemType: 'agent', itemId: 'agent-a', topicId }));
const topicNamed = id => TOPICS.find(target => target.topicId === id);
const TOOL_RETURN = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
const HISTORY_FAULT = '历史写入失败', JOURNAL_FAULT = '准入日志写入失败';
const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

function random(seed) { // mulberry32
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export async function simulate({ seed, enabled, late = false, trace = false }) {
    const next = random(seed), chance = p => next() < p, pick = list => list[Math.floor(next() * list.length)];
    const violations = [], log = [];
    const note = text => { log.push(text); if (trace) console.log(String(log.length).padStart(3), text); };
    const violate = (kind, text) => { if (!violations.some(v => v.kind === kind)) { violations.push({ kind, text }); note(`!! ${kind}：${text}`); } };
    const gates = []; // 等待放行的磁盘写入、模型请求
    let faults = Math.floor(next() * 4), healthy = false;
    let leaves = 1 + Math.floor(next() * 4); // 最多刷新、关窗几次
    const topics = chance(0.5) ? TOPICS : TOPICS.slice(0, 1);
    const topicOf = new Map(); // 回复 ID → 话题
    let step = 0;
    const slow = most => step + Math.floor(next() ** 2 * most); // 多数很快，少数拖很久
    clock.now = 0;
    clock.timers.clear();

    /* 磁盘 */
    const diskWrite = (label, message, apply) => new Promise((resolve, reject) => {
        gates.push({ label, at: slow(12), open() {
            if (!healthy && faults > 0 && chance(0.35)) {
                faults--;
                note(`${label} 失败`);
                reject(new Error(message));
            } else { note(`${label} 完成`); apply(); resolve(); }
        } });
    });
    const histories = new Map(TOPICS.map(({ topicId }) => [topicId, []])), tails = new Map();
    const all = () => [...histories.values()].flat();
    const changes = new Map(); // 回复 ID → 写入次数
    const read = async ({ topicId }) => structuredClone(histories.get(topicId));
    const run = ({ topicId }, operation) => {
        const task = (tails.get(topicId) ?? Promise.resolve()).catch(() => {}).then(operation);
        tails.set(topicId, task);
        return task;
    };
    const queue = {
        getHistoryPath: () => path.resolve('history.json'), read, readCached: read, run,
        mutate: (target, operation) => run(target, async () => {
            const history = histories.get(target.topicId);
            const value = structuredClone(await operation(structuredClone(history)));
            await diskWrite(`写历史 ${target.topicId} [${value.map(m => m.id.replace(/^admission_/, '').slice(0, 9)).join(' ')}]`, HISTORY_FAULT, () => {
                for (const message of value) {
                    if (message.role !== 'assistant') continue;
                    const old = history.find(m => m.id === message.id);
                    if (old && JSON.stringify(old) === JSON.stringify(message)) continue;
                    changes.set(message.id, (changes.get(message.id) ?? 0) + 1);
                    if (changes.get(message.id) > 1) violate('重复写入', `回复 ${message.id} 写了 ${changes.get(message.id)} 次`);
                }
                histories.set(target.topicId, value);
            });
            return { success: true, history: structuredClone(value) };
        }),
    };

    /* 主进程 */
    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) };
    let window = null, page = null, contentsCount = 0, booting = false;
    let journal = { entries: [], standaloneLeases: [] };
    world = { enabled, store: { snapshotsBeforeAwait: true, load: async () => [], loadState: async () => structuredClone(journal),
        save(entries, standaloneLeases = [], dispatchReceipts = []) {
            const value = structuredClone({ entries, standaloneLeases, dispatchReceipts });
            return diskWrite('写准入日志', JOURNAL_FAULT, () => { journal = value; });
        } } };
    const admission = await createTopicMessageAdmissionHost({ appDataRoot: path.resolve('.'), historyQueue: queue, validate: async () => {},
        getMainWindow: () => window, ipcMain, logger: quiet });
    const { service } = admission;
    const dispatched = new Set(), stoppedEarly = new Set(); // 主进程已受理派发的；派发前就收到停止的
    const claimDispatch = service.claimDispatch;
    service.claimDispatch = (token, ...rest) => {
        const claim = claimDispatch(token, ...rest);
        if (claim) dispatched.add(/^(regen|manual)_/.test(token) ? token.replace('_', 'reply_') : `admission_${token}`);
        return claim;
    };

    /* 模型 */
    const requests = [], answered = new Set();
    const network = async (url, options) => {
        const body = JSON.parse(options.body);
        if (url.endsWith('/interrupt')) return Response.json({ success: true });
        const request = { id: body.requestId, live: true, end() { request.live = false; } };
        note(`发出请求 ${request.id}`);
        request.topic = topicOf.get(request.id);
        const rival = requests.find(r => r.live && r.topic === request.topic);
        if (rival) violate('并发请求', `${request.id} 与 ${rival.id} 同时在途`);
        if (requests.some(r => r.id === request.id)) violate('重复派发', `${request.id} 发了两次`);
        if (stoppedEarly.has(request.id)) violate('停止后又发出', request.id);
        requests.push(request);
        const gate = (label, value) => new Promise((resolve, reject) => {
            const entry = { label, at: slow(40), open() { note(label); resolve(value()); } };
            gates.push(entry);
            const abort = () => {
                request.end();
                const index = gates.indexOf(entry);
                if (index >= 0) gates.splice(index, 1);
                reject(new DOMException('stop', 'AbortError'));
            };
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener('abort', abort, { once: true });
        });
        const reply = `答${requests.length}`;
        if (!body.stream) {
            return { ok: true, headers: new Map(), json: () => gate(`非流式返回 ${request.id}`, () => {
                request.end();
                return { choices: [{ message: { content: reply } }] };
            }) };
        }
        const say = content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
        // 停在工具返回处的回复会接续（中继）；返回后又接着写的不会
        const parts = [...(chance(0.4) ? [say(TOOL_RETURN), ...(chance(0.4) ? [say(reply)] : [])] : [say(reply)]), 'data: [DONE]\n\n'];
        const total = parts.length;
        return { ok: true, headers: new Map(), body: { getReader: () => ({
            read: () => gate(`流 ${request.id} ${parts.length === 1 ? '结束' : parts.length === total ? '首包' : '续包'}`, () => {
                const value = parts.shift();
                if (!parts.length) request.end();
                return { done: false, value: new TextEncoder().encode(value) };
            }),
            cancel: async () => request.end(), releaseLock() {},
        }) } };
    };
    const loaded = { exports: {} };
    const load = createRequire(handlersPath);
    const mocked = Object.assign(name => (name === 'electron' ? { ipcMain, dialog: {}, BrowserWindow: {} } : load(name)), { cache: Object.create(null) });
    loadHandlers(mocked, loaded, loaded.exports, path.dirname(handlersPath), network, quiet);

    /* 用户眼里发生过的事 */
    const messages = new Map(); // 提问 ID → { accepted, stopped, restored }
    const restore = (messageIds, topicId, name) => messageIds.forEach(id => {
        note(`${name} 放回输入框 ${id}（${topicId}）`);
        messages.get(id).restored = true;
    });
    const withdrawals = new Map(); // 点过 × 的排队条目 → 消息
    const retracts = []; // { questionId, replyId, hosted, outcome, page }
    const questions = new Map(); // 回复 ID → 提问 ID
    const strays = []; // 拿已结束的回复配上别的提问去撤回：什么都不该删
    let count = 0;

    /* 窗口：一份文档一个 Page，消息按序进出 */
    const pages = [];
    class Page {
        constructor(contents) {
            Object.assign(this, { contents, alive: true, outbox: [], inbox: [], runs: new Map(), stoppedBeforeStart: new Set(), unsaved: new Map(), relays: new Set(), scope: pick(topics), number: pages.length + 1, name: `文档${pages.length + 1}` });
            pages.push(this);
            const ipc = new EventEmitter();
            this.ipc = Object.assign(ipc, {
                invoke: (name, ...args) => new Promise((resolve, reject) => {
                    this.outbox.push({ name, args: structuredClone(args), resolve, reject });
                }),
                send: (name, ...args) => { this.outbox.push({ name, args: structuredClone(args) }); },
            });
            contents.send = (channel, payload) => { if (this.alive) this.inbox.push({ channel, payload: structuredClone(payload) }); };
            this.api = Object.fromEntries(Object.entries(preload).filter(([, entry]) => entry.build).map(([name, entry]) => [name, entry.build({ ipcRenderer: ipc })]));
            this.api.getAgentConfig = () => ipc.invoke('test:agent-config');
            this.api.getChatHistory = (_agentId, topicId) => ipc.invoke('test:history', { topicId });
            this.bridge = createVcpStreamBridge({ createConsumer: event => this.consumer(event), reportError() {} });
            const feed = createHostedStreamFeed({ chatAPI: this.api, isHidden: () => false, reportError() {} });
            feed.onVCPStreamEvent(packet => this.accept(packet), () => true);
            this.api.onTopicAdmissionAdvance(request => { void this.advance(request).catch(() => {}); });
            // 只有窗口还在、真的放回了才算交还；刷新时草稿由 beforeunload 送出（mainChatDraftOwner）
            this.returned = createReturnedMessageReceiver({ api: this.api, flush() {}, reportError() {},
                restore: (list, target) => { if (this.alive) restore(list.map(message => message.id), target.topicId, this.name); } });
            void this.returned.refresh().catch(() => {});
        }
        accept(packet) {
            const removing = retracts.find(r => r.replyId === packet.messageId && r.received < this.number && r.outcome?.code !== 'STALE_REQUEST');
            if (removing && packet.hosted) violate('撤回后重放', `${packet.type} ${packet.messageId}`);
            if (packet.type === 'stream-saved') return void this.unsaved.delete(packet.messageId);
            const accepted = this.bridge.accept(packet);
            if (accepted && !this.runs.has(packet.messageId)) {
                this.runs.set(packet.messageId, { id: packet.messageId, token: packet.context.admissionToken, scope: topicNamed(packet.context.topicId), streaming: true });
            }
            if (!accepted && packet.mainLane && this.stoppedBeforeStart.delete(packet.messageId)) {
                void this.api.interruptVcpRequest({ messageId: packet.messageId, streamOperationId: packet.streamOperationId, closeLocal: true });
            }
        }
        // mainChatStreamConsumer + mainChatSurfaceAdapter 的保存与收尾
        consumer({ messageId, context }) {
            let final = null;
            const scope = topicNamed(context.topicId);
            return {
                acceptDecision: () => { this.relays.add(messageId); },
                prepare: async event => { if (event.terminalMessage) final = event.terminalMessage; },
                persist: async ({ terminal }) => {
                    const message = final ?? { id: messageId, role: 'assistant', agentId: scope.itemId, content: '（中止）', timestamp: 1, admissionToken: context.admissionToken };
                    const saved = await this.api.topicAdmissionPersistAssistant(scope, message);
                    this.runs.delete(messageId);
                    if (!saved?.success) {
                        this.unsaved.set(messageId, message);
                        await this.api.topicAdmissionUncertain(scope, context.admissionToken, saved?.error ?? '保存失败');
                        throw new Error('unsaved');
                    }
                    if (terminal.kind === 'failed') await this.api.topicAdmissionUncertain(scope, context.admissionToken, '流式生成失败');
                    else if (this.relays.has(messageId) && terminal.kind === 'completed') { // chatManager.finishStreamAdmissionRelay
                        const receipt = await this.api.topicAdmissionRelay(scope, context.admissionToken, { saved: true }).catch(error => ({ error: error.message }));
                        if (!receipt?.success) await this.api.topicAdmissionUncertain(scope, context.admissionToken, receipt?.error ?? receipt?.code);
                    } else await this.api.topicAdmissionRelease(scope, context.admissionToken, { saved: true });
                    return message;
                },
            };
        }
        // renderer.js 的 onTopicAdmissionAdvance
        async advance(request) {
            let acknowledged = false, run = null;
            const scope = topicNamed(request.scope.topicId);
            topicOf.set(`admission_${request.token}`, scope.topicId);
            if (!request.automatic) questions.set(`admission_${request.token}`, request.messageId);
            try {
                const operation = await prepareTopicAdmissionSingleChat({
                    request, api: this.api, settings: { vcpServerUrl: 'http://model.invalid', vcpApiKey: '' },
                    persistAssistant: async (target, message) => {
                        const result = await this.api.topicAdmissionPersistAssistant(target, message);
                        if (!result?.success) throw new Error(result?.error || '终稿保存失败');
                    },
                    onStarting: async ({ message, streaming }) => {
                        run = { id: message.id, token: request.token, streaming, scope, questionId: message.replyToMessageId };
                        this.runs.set(run.id, run);
                        if (chance(0.5)) await this.api.getChatHistory(scope.itemId, scope.topicId); // 占位先出现，界面同步历史后才发
                    },
                    isStopped: id => this.stoppedBeforeStart.delete(id),
                    onCommitted: async () => { this.runs.delete(run.id); },
                });
                const receipt = await this.api.topicAdmissionAck(request.token);
                if (!receipt?.success) return;
                acknowledged = true;
                await operation.start();
            } catch (error) {
                if (run) this.runs.delete(run.id);
                if (acknowledged) await this.api.topicAdmissionUncertain(request.scope, request.token, error.message);
                else await this.api.topicAdmissionAck(request.token, error.message);
            }
        }
        async ask() {
            const { scope } = this;
            const id = `问${++count}`, entry = { accepted: false, topic: scope.topicId };
            messages.set(id, entry);
            note(`${this.name} 提问 ${id}（${scope.topicId}）`);
            const receipt = await this.api.topicAdmissionSubmit({ scope, message: { id, role: 'user', content: id }, triggerPolicy: 'reply' });
            entry.accepted = receipt?.success === true;
        }
        // 重新生成、续写：先取得占用，再准备，再发（messageContextMenu.js、event-listeners.js）
        async again(kind) {
            const { scope } = this;
            const token = `${kind}_${++count}`, id = `${kind}reply_${count}`;
            topicOf.set(id, scope.topicId);
            note(`${this.name} ${kind === 'regen' ? '重新生成' : '续写'} ${id}`);
            const acquired = await this.api.topicAdmissionAcquire(scope, token);
            if (!acquired?.success) return;
            const run = { id, token, scope, streaming: chance(0.6) };
            let dispatched = false, owned = false, done = false;
            try {
                await this.api.getAgentConfig();
                this.runs.set(id, run);
                dispatched = true;
                owned = run.streaming;
                const context = { agentId: scope.itemId, topicId: scope.topicId, agentName: '甲', admissionToken: token };
                const result = await this.api.sendToVCP('http://model.invalid', '', [], { stream: run.streaming }, id, false, context);
                if (run.streaming) {
                    if (result.streamingStarted) return;
                    owned = this.bridge.accept({ type: 'error', messageId: id, error: result.error, context });
                    if (!owned && result.aborted) done = true;
                    return;
                }
                const response = result.response ?? result;
                if (!response.choices) return;
                const saved = await this.api.topicAdmissionPersistAssistant(scope, { id, role: 'assistant', timestamp: 1,
                    content: response.choices[0].message.content, admissionToken: token });
                if (!saved?.success) throw new Error(saved?.error);
                done = true;
            } finally {
                if (!owned) this.runs.delete(id);
                if (!dispatched || done) await this.api.topicAdmissionRelease(scope, token, { saved: true });
                else if (!owned) await this.api.topicAdmissionUncertain(scope, token, HISTORY_FAULT);
            }
        }
        // mainChatSendOwner.stopSingleNow
        async stop(run, retract) {
            const { id, token, questionId, scope } = run;
            run.stopped = true;
            if (questionId) messages.get(questionId).stopped = true;
            retract &&= Boolean(questionId);
            note(`${this.name} ${retract ? '撤回' : '停止'} ${id}`);
            for (const [message, entry] of messages) if (entry.topic === scope.topicId && !present(message)) entry.stopped = true;
            void this.api.topicAdmissionCancelPending(scope);
            const record = retract ? { questionId, replyId: id, streaming: run.streaming, page: this, outcome: null, done: false } : null;
            if (record) retracts.push(record);
            const hosted = retract ? this.api.retractStreamReply(scope, token, { messageId: id, userMessageId: questionId }) : null;
            const pending = !retract && run.streaming ? { agentId: scope.itemId, topicId: scope.topicId, admissionToken: token } : null;
            let local;
            if (this.bridge.hasMainLane(id)) {
                local = this.bridge.cancelOperation(id, 'user-stop', pending, streamOperationId => this.api.interruptVcpRequest({ messageId: id, streamOperationId, stopSnapshot: true }));
            } else {
                this.stoppedBeforeStart.add(id);
                local = this.bridge.cancelOperation(id, 'user-stop', pending);
                void this.api.interruptVcpRequest({ messageId: id, closeLocal: true }).then(result => { if (result?.matched) this.stoppedBeforeStart.delete(id); });
            }
            const outcome = await local, answer = await hosted;
            if (!outcome && !answer && run.streaming) void this.api.topicAdmissionRelease(scope, token, { saved: true });
            this.runs.delete(id);
            if (!record || answer || this.scope !== scope) return; // 切走后窗口自己的撤回不再执行，问答照样保留
            if (!this.alive) return;
            restore([questionId], scope.topicId, this.name);
            const removed = await this.ipc.invoke('test:remove', scope, [id, questionId]);
            record.outcome = removed;
            record.done = true;
        }
        // messageContextMenu.js 的“中止回复”：不撤回，后台没认领时在本地收尾
        async menuStop(run) {
            const { id, questionId, scope } = run;
            run.stopped = true;
            if (questionId) messages.get(questionId).stopped = true;
            note(`${this.name} 右键中止 ${id}`);
            void this.api.topicAdmissionCancelPending(scope);
            const result = await this.api.interruptVcpRequest({ messageId: id });
            if (result?.success) return;
            if (!await this.bridge.cancelOperation(id, 'agent-interrupt-failed')) this.runs.delete(id);
        }
        switchTopic() {
            this.scope = topics.find(target => target !== this.scope);
            note(`${this.name} 切到 ${this.scope.topicId}`);
        }
        stray(id) {
            const scope = topicNamed(topicOf.get(id));
            const other = [...messages.keys()].findLast(question => question !== questions.get(id) && histories.get(scope.topicId).some(m => m.id === question));
            if (!other) return;
            note(`${this.name} 错配撤回 ${id} + ${other}`);
            strays.push(other);
            void this.api.retractStreamReply(scope, id.slice('admission_'.length), { messageId: id, userMessageId: other });
        }
        retry([id, message]) {
            note(`${this.name} 重试保存 ${id}`);
            for (const record of retracts) if (record.replyId === id) record.resaved = true; // 用户撤回后又点了重试保存
            this.unsaved.delete(id);
            const scope = topicNamed(topicOf.get(id));
            return this.api.topicAdmissionPersistAssistant(scope, message).then(saved => { if (!saved?.success) this.unsaved.set(id, message); });
        }
    }
    handlers.set('test:agent-config', async () => ({ name: '甲', model: 'm', systemPrompt: '', streamOutput: chance(0.7) }));
    handlers.set('test:history', (_event, target) => read(target));
    handlers.set('test:remove', (_event, target, ids) => queue.mutate(target, value => value.filter(m => !ids.includes(m.id)))
        .then(() => ({ success: true }), error => ({ success: false, error: error.message })));

    const newContents = () => Object.assign(new EventEmitter(), { id: ++contentsCount, dead: false, isDestroyed() { return this.dead; }, send() {} });
    const openWindow = () => {
        const contents = newContents();
        window = { webContents: contents, isDestroyed: () => contents.dead };
        booting = true;
        return contents;
    };
    const boot = () => { booting = false; page = new Page(window.webContents); note(`${page.name} 就绪`); };
    const deliver = target => {
        const { name, args, resolve, reject } = target.outbox.shift();
        note(`${target.name}${target.alive ? '' : '（已离开）'} → ${name}`);
        if (name === 'topic-admission:cancel-pending') { // 停止连带取消此刻的排队：交还，或已进历史就留在那里
            const mine = entry => entry.scope.topicId === args[0].topicId;
            for (const entry of [...service.entries, ...(service.savingEntries ?? [])].filter(mine)) messages.get(entry.message.id) && (messages.get(entry.message.id).stopped = true);
        }
        if (name === 'interrupt-vcp-request' && target.alive && !dispatched.has(args[0].messageId)) stoppedEarly.add(args[0].messageId);
        let result;
        try { result = handlers.get(name)({ sender: target.contents }, ...args); }
        catch (error) { result = Promise.reject(error); }
        if (!resolve) return;
        // 主进程对撤回、取消排队的答复，不管窗口还在不在都算数
        const record = name === 'chat-stream-host:retract' && target.alive ? retracts.find(r => r.page === target && r.replyId === args[2].messageId && !r.received) : null;
        if (record) {
            record.received = pages.length;
            record.expired = ![...service.leases.values()].includes(args[1]); // 占用已归还：不归主进程管，由窗口自己删
        }
        Promise.resolve(result).then(value => {
            if (record) record.outcome = value;
            if (name === 'topic-admission:withdraw' && value?.success) messages.get(withdrawals.get(args[1])).withdrawn = true;
            if (target.alive) target.inbox.push({ resolve, value: structuredClone(value) });
        }, error => { if (target.alive) target.inbox.push({ resolve: reject, value: error }); });
    };
    const receive = target => {
        const { resolve, channel, value, payload } = target.inbox.shift();
        if (resolve) resolve(value);
        else target.ipc.emit(channel, {}, payload);
    };
    // 换文档前已在路上的调用：到得了、丢掉，或（late）换文档之后才到
    const leave = () => {
        if (!page) return;
        const policy = late && chance(0.5) ? 'late' : chance(0.5) ? 'flush' : 'drop';
        if (policy === 'flush') while (page.outbox.length) deliver(page);
        page.alive = false;
        page.inbox.length = 0;
        // 报到只能凭到达顺序，不参与迟到（真实 Electron 里旧文档的调用不会晚于换文档，见状态表）
        page.outbox = policy === 'late' ? page.outbox.filter(call => !/:(ready|attach)$/.test(call.name)) : [];
        page = null;
    };
    const reload = () => {
        const { webContents } = window;
        webContents.emit('did-start-navigation', {}, 'file:///main.html', false, true);
        leave();
        webContents.send = () => {};
        note('刷新');
        webContents.emit('did-navigate', {}, 'file:///main.html');
        booting = true;
    };
    const close = () => {
        const { webContents } = window;
        leave();
        booting = false;
        note('关窗');
        webContents.dead = true;
        window = null;
        webContents.emit('destroyed');
    };

    openWindow();
    loaded.exports.initialize(window, { USER_DATA_DIR: path.resolve('.'), APP_DATA_ROOT_IN_PROJECT: path.resolve('.'), historyMutationQueue: queue,
        topicAdmission: service, agentConfigManager: { readAgentConfig: async () => ({}) }, getMainWindow: () => window });
    boot();

    const present = id => all().some(m => m.id === id);
    const busy = target => [...service.leases.keys()].some(key => key.includes(target.topicId));
    const queued = target => service.entries.filter(entry => entry.scope.topicId === target.topicId);
    // 界面上的按钮（topicAdmissionQueueView.js）：“继续”只在停下的条目上，没入场的才有“×”
    const paused = target => queued(target).some(entry => ['recovered', 'failed'].includes(entry.state)) && !busy(target);
    const moves = () => {
        const list = [];
        for (const target of pages) {
            if (target.outbox.length) list.push(() => deliver(target));
            if (target.inbox.length) list.push(() => receive(target));
        }
        const ready = gates.filter(gate => gate.at <= step);
        (ready.length || list.length || booting ? ready : gates).forEach(gate => list.push(() => { gates.splice(gates.indexOf(gate), 1); gate.open(); }));
        if (booting) list.push(boot);
        return list;
    };
    const mail = () => pages.some(target => target.outbox.length || target.inbox.length);
    const actions = () => {
        const list = [];
        const active = page && [...page.runs.values()].filter(r => !r.stopped && r.scope === page.scope);
        if (page && topics.length > 1) list.push(() => page.switchTopic());
        if (page && paused(page.scope)) list.push(() => { note('点继续'); void page.api.topicAdmissionResume(page.scope); });
        const waiting = page && queued(page.scope).find(entry => !entry.committed && !entry.commitStarted && !entry.kind);
        if (waiting && chance(0.3)) list.push(() => {
            note(`点 × ${waiting.message.id}`);
            withdrawals.set(waiting.entryId, waiting.message.id);
            void page.api.topicAdmissionWithdraw(page.scope, waiting.entryId);
        });
        if (page && count < 7) {
            list.push(() => page.ask(), () => page.ask());
            if (!busy(page.scope) && !queued(page.scope).length) list.push(() => page.again('regen'), () => page.again('manual'));
        }
        if (active?.length) list.push(() => page.stop(active.at(-1), true), () => page.stop(active.at(-1), true), () => page.stop(active.at(-1), false));
        const shown = active?.filter(r => page.bridge.hasMainLane(r.id)).at(-1);
        if (shown) list.push(() => page.menuStop(shown));
        const finished = page && [...questions.keys()].filter(id => present(id) && !page.runs.has(id));
        if (finished?.length && !strays.length) list.push(() => page.stray(pick(finished)));
        if (page?.unsaved.size) list.push(() => page.retry([...page.unsaved][0]));
        if (!window) list.push(openWindow);
        else if (leaves > 0) list.push(...[reload, reload, close].map(move => () => { leaves--; move(); }));
        if (dueTimer() && !mail()) list.push(() => { note(`拨钟 ${Math.round((dueTimer().at - clock.now) / 1000)} 秒`); fireTimer(); });
        return list;
    };

    const act = move => { const result = move?.(); result?.catch?.(() => {}); };
    try {
        await settled();
        const steps = 40 + Math.floor(next() * 80);
        for (; step < steps; step++) {
            const pending = moves();
            act(!pending.length || chance(0.16) ? pick(actions()) : pick(pending));
            await settled();
        }
        // 收尾：磁盘恢复、窗口在场，用户只在有“继续”按钮时点它；其余必须自己走完
        healthy = true;
        note('—— 磁盘恢复，窗口在场 ——');
        let idle = 0;
        for (; step < 3000 && idle < 12; step++) {
            if (!window) openWindow();
            const pending = moves();
            if (pending.length) act(pick(pending));
            else if (dueTimer() && (service.leases.size || service.entries.length)) { idle++; fireTimer(); }
            else if (topics.some(paused)) { idle++; note('点继续'); void page.api.topicAdmissionResume(topics.find(paused)); }
            else if (service.entries.some(e => e.kind === 'lease-diagnostic')) { // 取得占用时写日志失败，原有规则要重启应用才解开
                note('重启应用');
                service.ready = false;
                await Promise.all([service.save(service.entries), settled().then(() => { while (gates.length) gates.shift().open(); })]);
                await Promise.all([service.initialize(), settled().then(() => { while (gates.length) gates.shift().open(); })]);
            } else break;
            await settled();
        }

        if (service.leases.size) {
            const [token] = service.leases.values(), removed = retracts.find(r => r.replyId === `admission_${token}`);
            violate('占用不归零', `${token} 仍占用${!removed ? '' : removed.outcome?.success ? '（已撤回，删除成功）' : removed.outcome ? '（撤回失败）' : requests.some(r => r.id === `admission_${token}`) ? '（撤回未受理）' : '（登记前撤回）'}`);
        } else if (service.entries.length) violate('排队不前进', service.entries.map(e => `${e.message.id}:${e.state}`).join());
        if (service.returned.length) violate('交还没人签收', service.returned.map(e => e.message.id).join());
        const written = all().map(m => m.id);
        for (const id of new Set(written)) if (written.filter(other => other === id).length > 1) violate('重复写入', id);
        for (const [id, entry] of messages) if (present(id) && !histories.get(entry.topic).some(m => m.id === id)) violate('写错话题', id);
        for (const r of retracts) {
            const left = [r.questionId, r.replyId].filter(present);
            if (!left.length) continue;
            // 开关关闭时撤回由窗口自己删，窗口没做完、或非流式回复停不下来，都是原有行为。
            if (enabled ? r.outcome?.success ?? (r.received && !r.done && !r.expired) : r.outcome?.success && r.streaming && !r.resaved) violate('撤回后仍在', `${left.join('、')}（${r.replyId}）`);
        }
        // 每条受理过的消息必须在历史里，或回到输入框，或由用户亲手点 × 撤掉；没有别的去处
        for (const [id, entry] of messages) {
            if (!entry.accepted || entry.restored || entry.withdrawn) continue;
            if (!present(id)) violate(strays.includes(id) ? '误删' : '消息丢失', id);
            else if (!entry.stopped && ![...dispatched].some(reply => questions.get(reply) === id)) violate('提问从未发出', id);
        }
    } finally {
        void admission.dispose().catch(() => {});
        clock.timers.clear();
    }
    return { seed, enabled, late, violations, log, requests: requests.length };
}

// 供群聊模拟复用
export { settled, clock, dueTimer, fireTimer, replace, random, quiet, HISTORY_FAULT, JOURNAL_FAULT };
export const setWorld = value => { world = value; };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [seed, mode = 'on', kind] = process.argv.slice(2);
    const range = /^(\d+)-(\d+)$/.exec(seed); // 种子写成 1-2000 时只汇总
    if (range) {
        const found = new Map();
        for (let s = Number(range[1]); s <= Number(range[2]); s++) {
            const { violations } = await simulate({ seed: s, enabled: mode === 'on', late: kind === 'late' });
            for (const v of violations) {
                const name = `${v.kind}　${v.text.replace(/(admission|regen|manual)(reply)?_[\w-]+/g, '$1').replace(/^[\w-]{36}/, 'admission').replace(/问\d+/g, '问')}`;
                found.set(name, [...(found.get(name) ?? []), s]);
            }
        }
        for (const [name, seeds] of [...found].sort((a, b) => b[1].length - a[1].length)) console.log(`${seeds.length} 次　${name}　种子 ${seeds.slice(0, 8).join(' ')}`);
        if (!found.size) console.log('无违例');
    } else {
        const { violations } = await simulate({ seed: Number(seed), enabled: mode === 'on', late: kind === 'late', trace: true });
        console.log(violations.length ? violations : '无违例');
    }
    process.exit(0);
}
