// 用真实的 chatHandlers.js（SSE 循环）和 chatStreamLane.js 生成标准结果。
// 只替换网络、历史来源和时钟，不改写源码。依赖替身的做法同 tests/main-chat-response-body.test.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const root = new URL('../../', import.meta.url);
const require = createRequire(new URL('modules/ipc/chatHandlers.js', root));
const settle = () => new Promise(resolve => setImmediate(resolve));

/** 手动时钟：只替换计时，不影响 Promise。 */
export function manualClock() {
    let now = 0, seq = 0;
    const timers = new Map();
    return {
        performance: { now: () => now },
        setTimeout(fn, ms) { timers.set(++seq, { at: now + ms, fn }); return seq; },
        clearTimeout(id) { timers.delete(id); },
        async advance(to) {
            for (;;) {
                const [due] = [...timers].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
                if (!due) break;
                timers.delete(due[0]);
                now = due[1].at;
                due[1].fn();
                await settle();
            }
            now = to;
        },
    };
}
export const liveClock = () => ({ performance, setTimeout, clearTimeout, advance: async () => {} });

export const SINCE = 1700000000000;
export const operationId = messageId => `${messageId}:${SINCE.toString(36)}:i`;

/** @param emit (stream, event, dataJson) */
export function createOracle(clock, emit) {
    const streams = new Map();
    const byMessage = id => [...streams.values()].find(s => s.start.messageId === id);
    const byTopic = scope => [...streams.values()].find(s => s.start.context.topicId === scope.topicId);
    let enabled = false;

    const laneModule = { exports: {} };
    const lanePath = new URL('modules/services/chatStreamLane.js', root);
    vm.runInThisContext(`(function(require,module,performance,setTimeout,clearTimeout,Date){${fs.readFileSync(lanePath, 'utf8')}\n})`)(
        createRequire(lanePath), laneModule, clock.performance, clock.setTimeout, clock.clearTimeout, { now: () => SINCE });

    const realHandoff = require('../services/toolLoopHandoff');
    const createToolLoopHandoff = options => {
        const inner = realHandoff.createToolLoopHandoff(options);
        return { ...inner, register(request) {
            const handle = inner.register(request);
            const stream = byMessage(request.requestId);
            return { ...handle, setCompression(needed) { emit(stream.id, 'compression', String(needed)); return handle.setCompression(needed); } };
        } };
    };
    const handlers = new Map(), module = { exports: {} };
    const passthrough = ['path', 'crypto', '../services/senderTaskRegistry', '../contextSanitizer', '../modelTrajectory',
        '../chat/sleepStreamIdle', '../chat/sleepStreamRequests', '../chat/hostedNativeFc', '../services/topicMarkerStore',
        '../shared/topicUnread', '../shared/topicTitleInput', '../agentMood', '../hostHooks', '../chatRequestError', '../utils/vcpServerRoutes'];
    const dependencies = new Map([
        ...passthrough.map(name => [name, require(name)]),
        ['../services/chatStreamLane', laneModule.exports],
        ['../services/toolLoopHandoff', { ...realHandoff, createToolLoopHandoff }],
        ['electron', { ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} }, dialog: {}, BrowserWindow: {} }],
        ['fs-extra', { pathExists: async () => true, readJson: async () => ({ enableContextCompaction: enabled }) }],
        ['../services/attachmentDialogState', {}], ['../../Groupmodules/topicTitleManager', {}],
        ['../services/historyMutationQueue', {}], ['./workspaceHandlers', {}], ['./sideChatHandlers', {}],
    ]);
    const load = name => { assert.ok(dependencies.has(name), `未核对的依赖：${name}`); return dependencies.get(name); };
    load.cache = Object.create(null);

    async function fetch(url, options) {
        const stream = byMessage(JSON.parse(options.body).requestId);
        if (url.endsWith('/interrupt')) return new Promise(resolve => { stream.rejectInterrupt = () => resolve(Response.json({ error: 'rejected' }, { status: 409 })); });
        const queue = [];
        let waiting = null;
        const next = () => { if (waiting && queue.length) { const w = waiting; waiting = null; queue.shift()(w); } };
        stream.push = action => { queue.push(action); next(); };
        options.signal.addEventListener('abort', () => stream.push(w => w.reject(new Error('closed'))), { once: true });
        const reader = {
            read: () => new Promise((resolve, reject) => { waiting = { resolve, reject }; next(); }),
            cancel: async () => {}, releaseLock() {},
        };
        return new Promise((resolve, reject) => {
            stream.respond = { resolve, reject };
            stream.accept = () => { stream.respond = null; resolve({ ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader } }); };
            stream.requested();
        });
    }

    const source = fs.readFileSync(new URL('modules/ipc/chatHandlers.js', root), 'utf8');
    const quiet = {
        log() {}, error() {},
        warn(text) {
            const id = /^\[Main - sendToVCP\] Dropped stream event for (.+):$/.exec(text)?.[1];
            if (id) emit(byMessage(id).id, 'dropped', 'null');
            assert.ok(!text.startsWith('[MainLane]'), text);
        },
    };
    const laterRelay = (fn, ms) => {
        if (ms === 3000) emit(current.id, 'relay', 'null');
        return clock.setTimeout(fn, ms);
    };
    vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {
        console: quiet, __dirname: 'unused', URL, TextDecoder, fetch,
        setTimeout: laterRelay, clearTimeout: clock.clearTimeout,
        AbortSignal: { any: list => AbortSignal.any(list), timeout: () => new AbortController().signal },
        Date: { now: () => SINCE }, Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    })(load, module, module.exports);

    let current = null; // 正在写入的流；relay 定时器在同一次同步调用里创建
    const host = {};
    module.exports.initialize(host, {
        USER_DATA_DIR: 'unused', APP_DATA_ROOT_IN_PROJECT: 'unused',
        historyMutationQueue: { readCached: async scope => byTopic(scope).start.history },
        agentConfigManager: { readAgentConfig: async agentId => configs.get(agentId) },
        topicAdmission: { queuePreview: scope => (byTopic(scope).queued ? [{ scope, state: 'queued' }] : []) },
    });
    const configs = new Map();
    const sender = Object.assign(new EventEmitter(), {
        id: 1, isDestroyed: () => false,
        send: (_channel, packet) => emit(byMessage(packet.messageId).id, 'packet', JSON.stringify(packet)),
    });
    sender.setMaxListeners(0);
    host.webContents = sender;

    async function ensureAccepted(stream) {
        if (stream.respond) { stream.accept(); await settle(); }
    }
    return {
        /** start: { messageId, operationId, context, history, config, enabled, since } */
        async start(id, start) {
            const stream = { id, start, queued: false };
            assert.ok(!byMessage(start.messageId) && !byTopic(start.context), '消息和话题在一次回放里必须唯一');
            streams.set(id, stream);
            configs.set(start.context.agentId, start.config);
            enabled = start.enabled;
            const requested = new Promise(resolve => { stream.requested = resolve; });
            stream.finished = handlers.get('send-to-vcp')({ sender }, 'http://controlled.invalid', '', [], { stream: true }, start.messageId, false, start.context);
            stream.finished.catch(() => {});
            await Promise.race([requested, stream.finished.then(result => assert.fail(`请求提前返回：${JSON.stringify(result)}`))]);
        },
        async op(id, kind, value) {
            const stream = current = streams.get(id);
            if (kind === 'bytes' || kind === 'eof' || kind === 'readError') {
                await ensureAccepted(stream);
                stream.push(w => kind === 'bytes' ? w.resolve({ done: false, value })
                    : kind === 'eof' ? w.resolve({ done: true, value: undefined }) : w.reject(new Error(value)));
            } else if (kind === 'requestError') stream.respond?.reject(new Error(value));
            else if (kind === 'httpError') stream.respond?.resolve(new Response(value.body, { status: value.status }));
            else if (kind === 'queue') stream.queued = value;
            else if (kind === 'settle') stream.rejectInterrupt?.();
            else if (kind === 'cancel') {
                const result = await handlers.get('interrupt-vcp-request')({ sender }, { messageId: stream.start.messageId, streamOperationId: stream.start.operationId, stopSnapshot: true });
                if (result.success) emit(id, 'snapshot', JSON.stringify(result.snapshot));
            }
            await settle();
        },
        advance: to => clock.advance(to),
        release(id) { streams.delete(id); },
        close() { sender.emit('destroyed'); },
    };
}
