import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import http from 'node:http';
import test from 'node:test';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL('../modules/ipc/chatHandlers.js', import.meta.url), 'utf8');
const encode = text => new TextEncoder().encode(text);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'controlled route did not settle');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

// Execute the real module and public IPC route, with isolated dependencies.
// No source rewriting or test-only access to its private stream function.
function route(fetchResponse, { settings = null, abortSignal = AbortSignal, admission = null, token = null, managed = false } = {}) {
    const handlers = new Map(), module = { exports: {} }, sent = [], warnings = [];
    const dependencies = new Map([
        ['../services/chatStreamLane', require('../modules/services/chatStreamLane.js')],
        ['../services/chatStreamCore', require('../modules/services/chatStreamCore/index.js')],
        ['../services/chatStreamCore/lane', require('../modules/services/chatStreamCore/lane.js')],
        ['electron', { ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} }, dialog: {}, BrowserWindow: {} }],
        ['fs-extra', { pathExists: async () => settings !== null, readJson: async () => settings }],
        ['../utils/startupSettings', { readStartupSettings: () => ({ mainChatStreamHost: false, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false }) }], // 这里验的是由窗口接收的通道
        ['path', require('node:path')], ['crypto', require('node:crypto')],
        ['../services/senderTaskRegistry', require('../modules/services/senderTaskRegistry.js')],
        ['../services/quitReplies', require('../modules/services/quitReplies.js')],
        ['../../Groupmodules/groupHostedHistory', require('../Groupmodules/groupHostedHistory.js')],
        ['../services/toolLoopHandoff', require('../modules/services/toolLoopHandoff.js')],
        ['../contextSanitizer', require('../modules/contextSanitizer.js')],
        // 真实的调用轨迹模块：没有配置记录目录时只返回空操作，不写盘
        ['../modelTrajectory', require('../modules/modelTrajectory.js')],
        ['../chat/sleepStreamIdle', require('../modules/chat/sleepStreamIdle.js')],
        ['../chat/sleepStreamRequests', require('../modules/chat/sleepStreamRequests.js')],
        ['../chat/hostedNativeFc', require('../modules/chat/hostedNativeFc.js')],
        ['../services/topicMarkerStore', require('../modules/services/topicMarkerStore.js')],
        ['../shared/topicUnread', require('../modules/shared/topicUnread.js')],
        ['../shared/topicTitleInput', require('../modules/shared/topicTitleInput.js')],
        // 真实的心情模块：没有配置时 observe 是空操作
        ['../agentMood', require('../modules/agentMood.js')],
        ['../services/attachmentDialogState', {}], ['../../Groupmodules/topicTitleManager', {}],
        ['../services/historyMutationQueue', {}], ['./workspaceHandlers', {}], ['./sideChatHandlers', {}],
        // 桌宠没打开时这些钩子全是空操作，用真实模块。
        ['../hostHooks', require('../modules/hostHooks.js')],
        ['../chatRequestError', require('../modules/chatRequestError.js')],
        ['../utils/vcpServerRoutes', require('../modules/utils/vcpServerRoutes.js')],
    ]);
    const load = name => { assert.ok(dependencies.has(name), 'unreviewed fixture dependency: ' + name); return dependencies.get(name); };
    // ProjectForge is not running in this isolated CJS host.
    load.cache = Object.create(null);
    vm.runInNewContext('(function(require,module,exports){' + source + '\n})', {
        console: { log() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} },
        __dirname: require('node:path').dirname(require.resolve('../modules/ipc/chatHandlers.js')),
        setTimeout, clearTimeout, TextDecoder, URL, fetch: fetchResponse, AbortSignal: abortSignal,
    })(load, module, module.exports);
    const host = {};
    module.exports.initialize(managed ? host : null, { USER_DATA_DIR: 'unused-isolated-fixture', APP_DATA_ROOT_IN_PROJECT: 'unused-isolated-fixture',
        historyMutationQueue: { readCached: async () => [{id:'u',role:'user',content:'abc'}] },
        agentConfigManager: { readAgentConfig: async () => ({contextTokenLimit:10}) }, topicAdmission: admission });
    const sender = Object.assign(new EventEmitter(), { id: 501, isDestroyed: () => false, send: (channel, event) => sent.push({ channel, event }) });
    host.webContents = sender;
    const context = { agentId: 'fixture-agent', topicId: 'fixture-topic', admissionToken: token };
    return { sent, warnings, sender, context,
        control: data => handlers.get('interrupt-vcp-request')({sender}, {messageId:'same-message', ...data}, true),
        stop: streamOperationId => handlers.get('interrupt-vcp-request')({sender},{messageId:'same-message',streamOperationId,stopSnapshot:true}), tasks: () => module.exports.getVcpStreamTaskSnapshot(),
        start: (url = 'http://controlled.invalid/v1/chat/completions', messages = []) => handlers.get('send-to-vcp')({ sender }, url, '', messages, { stream: true }, 'same-message', false, context),
        interrupt: (caller = sender) => handlers.get('interrupt-vcp-request')({ sender: caller }, { messageId: 'same-message' }),
        compression: (needed, caller = sender) => handlers.get('tool-loop:compression-ready')({ sender: caller }, 'same-message', needed),
        close: () => sender.emit('destroyed'),
    };
}

const limitError = JSON.stringify({ error: { message: '模拟限流', status: 429 } });

test('root server configuration reaches the correct main-chat route with and without tool injection', async () => {
    const root = 'http://controlled.invalid';
    for (const [settings, expectedPath] of [[null, '/v1/chat/completions'], [{ enableVcpToolInjection: true }, '/v1/chatvcp/completions']]) {
        const urls = [];
        const f = route(async url => {
            urls.push(url);
            return new Response(limitError, { status: 429 });
        }, { settings });
        try {
            await f.start(root);
            assert.deepEqual(urls, [root + expectedPath]);
        } finally {
            f.close();
        }
    }
});

test('main chat only advertises hosted native FC when the agent request opts in', async () => {
    for (const enabled of [true, false]) {
        const bodies = [];
        const f = route(async (_url, options) => {
            bodies.push(JSON.parse(options.body));
            return new Response(limitError, { status: 429 });
        });
        if (enabled) f.context.hostedNativeFc = 'Use native VCP calls in parallel when independent.';
        try {
            await f.start();
            assert.equal(bodies.length, 1);
            const [body] = bodies;
            assert.equal(body.vcpchatExtensions.requestContext.agentId, 'fixture-agent');
            assert.equal(Object.hasOwn(body.vcpchatExtensions.requestContext, 'hostedNativeFc'), false);
            if (enabled) {
                assert.equal(body.vcpchatExtensions.hostedNativeFc, 'vcptools-v1');
                assert.equal(body.tool_choice, 'auto');
                assert.equal(body.tools[0].function.name, 'vcptools');
                assert.equal(body.tools[0].function.description, f.context.hostedNativeFc);
                assert.deepEqual(body.tools[0].function.parameters, { type: 'object', additionalProperties: true });
            } else {
                assert.equal(Object.hasOwn(body, 'tools'), false);
                assert.equal(Object.hasOwn(body, 'tool_choice'), false);
                assert.equal(Object.hasOwn(body.vcpchatExtensions, 'hostedNativeFc'), false);
            }
        } finally {
            f.close();
        }
    }
});
test('object HTTP rejection has one readable error at the IPC and stream exits', async () => {
    const f = route(async () => new Response(limitError, { status: 429 }));
    try {
        const result = await f.start();
        assert.equal(result.error, 'HTTP 429：模拟限流');
        assert.equal(result.status, 429);
        const event = f.sent.find(entry => entry.event.type === 'error')?.event;
        assert.equal(event?.error, result.error);
        assert.equal(event?.status, 429);
    } finally {
        f.close();
    }
});

test('interrupt rejection reads the nested message and keeps its HTTP status', async () => {
    const f = route(async () => new Response(limitError, { status: 429 }),
        { settings: { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' } });
    try {
        const result = await f.interrupt();
        assert.equal(result.success, false);
        assert.equal(result.error, 'HTTP 429：模拟限流');
        assert.equal(result.status, 429);
    } finally {
        f.close();
    }
});

// 夹具换掉全局 AbortSignal 只是为了把中止请求的超时压到 20ms；其余静态方法必须沿用真实实现：
// 非群聊流式请求会用 AbortSignal.any 合并用户中止和流看门狗信号，缺了它请求在 fetch 之前就抛错，
// 这类用例就只证明了 TypeError，证明不了中断后的收尾。子信号仍是真实的，交给真实 any 处理。
function stubAbortSignal() {
    return {
        any: signals => AbortSignal.any(signals),
        timeout: () => { const timeout = new AbortController(); setTimeout(() => timeout.abort(new Error('timeout')), 20); return timeout.signal; }
    };
}

// hung：服务卡住不回中止请求，超时后照样走本地收尾，停止按钮不跟着卡
for (const failure of ['rejected', 'transport-error', 'missing-settings', 'hung']) {
    test(`failed interruption (${failure}) releases the caller's HTTP reader without a duplicate terminal`, async () => {
        let controller, aborted = false;
        const body = new ReadableStream({ start(value) { controller = value; } });
        const f = route(async (url, options) => {
            if (url.endsWith('/v1/interrupt')) {
                if (failure === 'transport-error') throw new Error('interrupt disconnected');
                if (failure === 'hung') {
                    // 只有请求自己的超时能让它结束；没有超时就要等满 2 秒
                    await new Promise((_resolve, reject) => {
                        setTimeout(() => reject(new Error('interrupt never answered')), 2000);
                        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                    });
                }
                return { ok: false, status: 404, json: async () => ({ message: 'request not found' }) };
            }
            options.signal.addEventListener('abort', () => {
                aborted = true; controller.error(new DOMException('locally interrupted', 'AbortError'));
            }, { once: true });
            return { ok: true, body };
        }, { settings: failure === 'missing-settings' ? null : { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' },
            abortSignal: stubAbortSignal() });
        try {
            controller.enqueue(encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
            await f.start(); await waitFor(() => f.sent.length === 1);
            const startedAt = Date.now();
            assert.equal((await f.interrupt()).success, false);
            assert.ok(Date.now() - startedAt < 1000, 'stopping must not wait for an unresponsive server');
            await waitFor(() => !f.tasks().length);
            assert.equal(aborted, true); assert.equal(body.locked, false);
            assert.deepEqual(f.sent.map(item => item.event.type), ['data']);
            assert.equal(f.sent[0].event.chunk.choices[0].delta.content, 'partial');
            assert.equal(f.sender.eventNames().length, 0);
        } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
    });
}

test('accepted interruption retains producer terminal delivery and its received content', async () => {
    let controller, aborted = false;
    const body = new ReadableStream({ start(value) { controller = value; } });
    const f = route(async (url, options) => {
        if (url.endsWith('/v1/interrupt')) return { ok: true, json: async () => ({ message: 'accepted' }) };
        options.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        return { ok: true, body };
    }, { settings: { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' } });
    try {
        controller.enqueue(encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        await f.start(); await waitFor(() => f.sent.length === 1);
        assert.equal((await f.interrupt()).success, true);
        assert.equal(aborted, false); assert.equal(f.tasks().length, 1);
        controller.enqueue(encode('data: [DONE]\n\n'));
        await waitFor(() => !f.tasks().length);
        assert.deepEqual(f.sent.map(item => item.event.type), ['data', 'end']);
        assert.equal(body.locked, false); assert.equal(f.sender.eventNames().length, 0);
    } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
});

test('failed interruption from another IPC window cannot abort the original HTTP reader', async () => {
    let controller, aborted = false;
    const body = new ReadableStream({ start(value) { controller = value; } });
    const f = route(async (url, options) => {
        if (url.endsWith('/v1/interrupt')) return { ok: false, status: 404, json: async () => ({ message: 'not found' }) };
        options.signal.addEventListener('abort', () => { aborted = true; controller.error(new DOMException('local stop', 'AbortError')); }, { once: true });
        return { ok: true, body };
    }, { settings: { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' } });
    try {
        await f.start();
        const foreignSender = Object.assign(new EventEmitter(), { id: 502, isDestroyed: () => false });
        assert.equal((await f.interrupt(foreignSender)).success, false);
        assert.equal(aborted, false); assert.equal(f.tasks().length, 1);
        await f.interrupt(); await waitFor(() => !f.tasks().length);
        assert.equal(aborted, true); assert.equal(body.locked, false);
    } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
});

test('DONE before EOF cancels the actual response body and retains a single end event', async () => {
    let controller, cancelled = 0;
    const body = new ReadableStream({ start(value) { controller = value; }, cancel() { cancelled++; } });
    const f = route(async () => ({ ok: true, body }));
    try {
        controller.enqueue(encode('data: [DONE]\n\n'));
        assert.equal((await f.start()).streamingStarted, true);
        await waitFor(() => f.sent.length === 1 && f.tasks().length === 0); await tick();
        assert.equal(cancelled, 1, 'releaseLock alone leaves the response open');
        assert.equal(body.locked, false);
        assert.throws(() => controller.enqueue(encode('late bytes')), /closed/);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end']);
        assert.equal(f.sent[0].event.context, f.context);
        assert.equal(f.sender.eventNames().length, 0, 'terminal task releases sender listeners');
        assert.deepEqual(f.warnings, []);
    } finally { if (!body.locked) await body.cancel().catch(() => {}); f.close(); }
});

test('normal EOF preserves a final partial SSE line and does not cancel a completed body', async () => {
    let cancelled = 0;
    const body = new ReadableStream({ start(controller) {
        controller.enqueue(encode('data: {"choices":[{"delta":{"content":"last"}}]}')); controller.close();
    }, cancel() { cancelled++; } });
    const f = route(async () => ({ ok: true, body }));
    try {
        await f.start(); await waitFor(() => f.sent.length === 2 && !f.tasks().length);
        assert.deepEqual(f.sent.map(item => item.event.type), ['data', 'end']);
        assert.equal(f.sent[0].event.chunk.choices[0].delta.content, 'last');
        assert.equal(cancelled, 0); assert.equal(body.locked, false);
        assert.deepEqual(f.warnings, []);
    } finally { f.close(); }
});

test('read failure remains the primary terminal error when cancellation also rejects', async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new Error('controlled read failure')); } });
    const f = route(async () => ({ ok: true, body }));
    try {
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length); await tick();
        assert.deepEqual(f.sent.map(item => item.event.type), ['error']);
        assert.match(f.sent[0].event.error, /controlled read failure/);
        assert.equal(f.sent[0].event.context, f.context);
        assert.equal(body.locked, false); assert.equal(f.sender.eventNames().length, 0);
    } finally { f.close(); }
});

test('rejected cancellation is reported without duplicating the successful terminal event', async () => {
    let cancelled = 0;
    const body = new ReadableStream({ start(controller) { controller.enqueue(encode('data: [DONE]\n\n')); },
        cancel() { cancelled++; return Promise.reject(new Error('controlled cancel failure')); } });
    const f = route(async () => ({ ok: true, body }));
    try {
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length); await tick();
        assert.equal(cancelled, 1); assert.equal(body.locked, false);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end']);
        assert.equal(f.warnings.filter(message => message.includes('controlled cancel failure')).length, 1);
    } finally { if (!body.locked) await body.cancel().catch(() => {}); f.close(); }
});

test('pending old cancellation does not retain its reader or finish a reused message task', async () => {
    let oldController, newController, rejectCancel, cancelStarted = false;
    const oldBody = new ReadableStream({ start(value) { oldController = value; }, cancel() {
        cancelStarted = true; return new Promise((_resolve, reject) => { rejectCancel = reject; });
    } });
    const newBody = new ReadableStream({ start(value) { newController = value; } });
    let request = 0;
    const f = route(async () => ({ ok: true, body: ++request === 1 ? oldBody : newBody }));
    try {
        oldController.enqueue(encode('data: [DONE]\n\n'));
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length); await tick();
        assert.equal(cancelStarted, true); assert.equal(oldBody.locked, false, 'local detach does not await remote cleanup');
        await f.start(); assert.equal(f.tasks().length, 1);
        rejectCancel(new Error('old cancellation rejected')); await tick();
        assert.equal(f.tasks().length, 1, 'late old cleanup cannot finish the replacement task');
        newController.enqueue(encode('data: {"value":"new"}\n\n')); newController.close();
        await waitFor(() => f.sent.length === 3 && !f.tasks().length);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end', 'data', 'end']);
        assert.notEqual(f.sent[0].event.streamOperationId, f.sent[1].event.streamOperationId);
        assert.equal(f.sent[1].event.chunk.value, 'new');
        assert.equal(newBody.locked, false);
    } finally {
        rejectCancel?.(new Error('fixture cleanup'));
        if (!newBody.locked) await newBody.cancel();
        if (!oldBody.locked) {
            const cleanup = oldBody.cancel(); rejectCancel?.(new Error('fixture cleanup'));
            await cleanup.catch(() => {});
        }
        f.close();
    }
});

test('a synchronous reader cancellation failure still releases ownership and the lock', async () => {
    let released = 0;
    const reader = { read: async () => ({ done: false, value: encode('data: [DONE]\n\n') }),
        cancel() { throw new Error('synchronous cancel failure'); }, releaseLock() { released++; } };
    const f = route(async () => ({ ok: true, body: { getReader: () => reader } }));
    try {
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length); await tick();
        assert.equal(released, 1);
        assert.equal(f.warnings.filter(message => message.includes('synchronous cancel failure')).length, 1);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end']);
    } finally { f.close(); }
});

test('a non-Error cancellation rejection cannot throw from the cleanup reporter', async () => {
    const body = new ReadableStream({ start(controller) { controller.enqueue(encode('data: [DONE]\n\n')); }, cancel() { return Promise.reject(null); } });
    const f = route(async () => ({ ok: true, body }));
    try {
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length); await tick();
        assert.equal(body.locked, false);
        assert.equal(f.warnings.filter(message => message.includes('Failed to cancel') && message.endsWith('null')).length, 1);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end']);
    } finally { if (!body.locked) await body.cancel().catch(() => {}); f.close(); }
});

async function serverFixture(writeResponse) {
    let responseClosed = false, currentResponse;
    const server = http.createServer((_request, response) => {
        currentResponse = response;
        response.on('close', () => { responseClosed = true; });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        writeResponse(response);
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions', closed: () => responseClosed,
        disconnect: () => currentResponse.destroy(),
        async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

test('DONE closes a real local HTTP response which the server deliberately leaves open', { timeout: 10000 }, async () => {
    const server = await serverFixture(response => response.write('data: [DONE]\n\n'));
    const f = route(fetch);
    try {
        await f.start(server.url); await waitFor(() => f.sent.length === 1 && !f.tasks().length);
        await waitFor(server.closed);
        assert.deepEqual(f.sent.map(item => item.event.type), ['end']);
    } finally { f.close(); await server.close(); }
});

test('a real HTTP disconnect after a data chunk emits one read error and releases the task', { timeout: 10000 }, async () => {
    const server = await serverFixture(response => response.write('data: {"value":"partial"}\n\n'));
    const f = route(fetch);
    try {
        await f.start(server.url); await waitFor(() => f.sent.some(item => item.event.type === 'data'));
        server.disconnect();
        await waitFor(() => f.sent.some(item => item.event.type === 'error') && !f.tasks().length);
        assert.deepEqual(f.sent.map(item => item.event.type), ['data', 'error']);
        assert.equal(f.sent[0].event.chunk.value, 'partial');
        assert.equal(f.sender.eventNames().length, 0);
    } finally { f.close(); await server.close(); }
});

test('sender navigation aborts the real HTTP stream without delivering into the next document', { timeout: 10000 }, async () => {
    const server = await serverFixture(response => response.write('data: {"value":"before navigation"}\n\n'));
    const f = route(fetch);
    try {
        await f.start(server.url); await waitFor(() => f.sent.length === 1 && f.tasks().length === 1);
        // 主框架、非页内跳转才算宿主文档被替换（event, url, isInPlace, isMainFrame）。
        f.sender.emit('did-start-navigation', {}, 'file:///next.html', false, true);
        await waitFor(() => !f.tasks().length && server.closed()); await tick();
        assert.deepEqual(f.sent.map(item => item.event.type), ['data'], 'aborted sender receives no later terminal/error event');
        assert.equal(f.sender.eventNames().length, 0);
    } finally { f.close(); await server.close(); }
});

test('checkpoint text survives sanitizers and its private protection flag stays local', async () => {
    let requestBody;
    const text = '<context_checkpoint>src/core/kbm.rs</context_checkpoint>\n'
        + '\n<think>\n日记原文\n</think>\n'
        + '[[VCP调用结果信息汇总:[HIDDEN]\n日记里的示例\nVCP调用结果结束]]';
    const f = route(async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return { ok: true, body: new ReadableStream({ start(controller) {
            controller.enqueue(encode('data: [DONE]\n\n')); controller.close();
        } }) };
    }, { settings: { enableContextSanitizer: true, contextSanitizerDepth: 0 } });
    try {
        await f.start(undefined, [
            { role: 'user', content: text, __vcpContextCheckpoint: true },
            { role: 'assistant', content: 'ordinary response' },
        ]);
        await waitFor(() => f.sent.length === 1 && !f.tasks().length);
        assert.equal(requestBody.messages[0].content, text);
        assert.equal('__vcpContextCheckpoint' in requestBody.messages[0], false);
    } finally { f.close(); }
});

// VCP 服务端把请求体原样转给后端；不认识的字段（如 stream_options）会让部分后端直接 400，主聊天就发不出去了
test('the streamed request body does not ask the server for stream usage', async () => {
    let requestBody = null;
    const f = route(async (url, options) => {
        requestBody = JSON.parse(options.body);
        return { ok: true, body: new ReadableStream({ start(controller) { controller.enqueue(encode('data: [DONE]\n\n')); controller.close(); } }) };
    });
    try {
        await f.start(); await waitFor(() => f.sent.length === 1 && !f.tasks().length);
        assert.equal(requestBody.stream, true);
        assert.equal(requestBody.requestId, 'same-message');
        assert.equal('stream_options' in requestBody, false);
    } finally { f.close(); }
});
for (const supported of [false, true]) {
    test(`real IPC handoff demand uses capability and actual request ID: ${supported}`, async () => {
        let publish, controller;
        const calls = [];
        const body = new ReadableStream({ start(value) { controller = value; } });
        const f = route(async (url, options) => {
            if (url.endsWith('/v1/interrupt')) {
                calls.push(JSON.parse(options.body));
                return { ok: true, json: async () => ({ success: true }) };
            }
            return { ok: true, body, headers: { get: () => supported ? '1' : null } };
        }, {
            token: 'lease-not-request-id',
            admission: { subscribe(fn) { publish = fn; fn([]); } },
        });
        const scope = { itemType: 'agent', itemId: 'fixture-agent', topicId: 'fixture-topic' };
        const pending = id => ({ scope, entryId: id, state: 'queued' });
        try {
            await f.start();
            publish([pending('a')]); await tick(); await tick();
            if (!supported) {
                assert.equal(calls.length, 0);
            } else {
                await waitFor(() => calls.length === 1);
                publish([pending('a'), pending('b')]);
                publish([pending('b')]); await tick();
                assert.equal(calls.length, 1);
                assert.equal(f.compression(true, {}).code, 'STALE_REQUEST');
                assert.equal(f.compression(true).success, true);
                publish([]); await tick(); await tick();
                assert.equal(calls.length, 1);
                assert.equal(f.compression(false).success, true);
                await waitFor(() => calls.length === 2);
                assert.deepEqual(calls.map(x => x.action), ['prepare_handoff', 'cancel_handoff']);
                assert.ok(calls.every(x => x.requestId === 'same-message'));
                assert.equal(f.tasks().length, 1);
            }
            controller.enqueue(encode('data: [DONE]\n\n'));
            await waitFor(() => !f.tasks().length);
            assert.equal(f.compression(true).code, 'STALE_REQUEST');
        } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
    });
}
test('failed ready control never invokes local stream cancellation', async () => {
    let publish, controller, controls = 0;
    const body = new ReadableStream({ start(value) { controller = value; } });
    const f = route(async (url) => {
        if (url.endsWith('/v1/interrupt')) { controls++; throw new Error('control offline'); }
        return { ok: true, body, headers: { get: () => '1' } };
    }, { token: 'lease', admission: { subscribe(fn) { publish = fn; fn([]); } } });
    try {
        await f.start();
        publish([{ scope: { itemType: 'agent', itemId: 'fixture-agent', topicId: 'fixture-topic' }, state: 'queued' }]);
        await waitFor(() => controls === 1); await tick();
        assert.equal(f.tasks().length, 1);
        controller.enqueue(encode('data: [DONE]\n\n'));
        await waitFor(() => !f.tasks().length);
    } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
});

test('the stream end event carries the first upstream usage of a tool loop', async () => {
    let controller;
    const body = new ReadableStream({ start(value) { controller = value; } });
    const f = route(async () => ({ ok: true, body }), { settings: { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' } });
    try {
        controller.enqueue(encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
        controller.enqueue(encode('data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":5}}\n\n'));
        controller.enqueue(encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'));
        controller.enqueue(encode('data: {"choices":[],"usage":{"prompt_tokens":4000,"completion_tokens":7}}\n\n'));
        controller.enqueue(encode('data: [DONE]\n\n'));
        await f.start();
        await waitFor(() => f.sent.some(item => item.event.type === 'end'));
        const end = f.sent.find(item => item.event.type === 'end').event;
        assert.equal(end.usage.inputTokens, 1000);
        assert.equal(end.usage.outputTokens, 5);
    } finally { f.close(); if (!body.locked) await body.cancel().catch(() => {}); }
});

const managedOptions = () => ({ managed: true, token: 'lease', settings: { chatStreamCore: 'js', enableContextCompaction: true, vcpServerUrl: 'http://controlled.invalid' }, admission: { queuePreview: () => [] } });
test('Main lane batches real IPC route and preload delivers ordered facts, budget decision and authoritative terminal', async () => {
    const controls = [];
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    const f = route(async (url, opts) => {
        if (url.endsWith('/interrupt')) { controls.push(JSON.parse(opts.body)); return Response.json({success:true}); }
        return new Response(body,{headers:{'x-vcp-tool-loop-handoff':'1'}});
    }, managedOptions());
    const emit = chunk => controller.enqueue(encode(`data: ${JSON.stringify(chunk)}\n\n`));
    try {
        assert.equal((await f.start()).streamingStarted, true);
        assert.equal((await f.interrupt({id:999})).code,'STALE_REQUEST');
        for (let i=0;i<70;i++) emit({choices:[{delta:{content:'x'}}]});
        const receipt = '\n[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
        emit({content:receipt});
        await waitFor(()=>controls.some(c=>c.action==='prepare_handoff') && controls.some(c=>!c.action));
        assert.equal(controls.filter(c=>!c.action).length, 1);
        emit({choices:[],usage:{prompt_tokens:42}});
        controller.enqueue(encode('data: [DONE]\n\n'));
        await waitFor(()=>!f.tasks().length);
        const end=f.sent.at(-1).event;
        assert.equal(end.terminalMessage.content,'x'.repeat(70)+receipt);
        assert.equal(end.terminalMessage.contextUsage.inputTokens,42);
        assert.ok(f.sent.length<10);
        const ipcRenderer = new EventEmitter();
        const events=[];
        const unsubscribe=require('../preloads/api/chat').api.onVCPStreamEvent.build({ipcRenderer})(e=>events.push(e));
        for(const {channel,event} of f.sent) ipcRenderer.emit(channel,{},event);
        unsubscribe();
        assert.equal(events.length,73);
        assert.equal(events.filter(e=>e.decision?.needsCompression).length,1);
        const {createVcpStreamBridge}=await import('../modules/chat/vcpStreamBridge.js');
        const {createMainChatStreamConsumer}=await import('../modules/renderer/mainChatStreamConsumer.js');
        const saved=[], decisions=[];
        const bridge=createVcpStreamBridge({createConsumer:e=>createMainChatStreamConsumer(e,{
            start(){},append(){},onToolReturnBoundary:v=>decisions.push(v.decision),
            projectTerminal:(_id,_reason,_context,p)=>p.terminalMessage,
            persistTerminal:m=>saved.push(m),
        })});
        for(const event of events) bridge.accept(event);
        await tick(); await bridge.dispose();
        assert.deepEqual(saved,[end.terminalMessage]); assert.equal(decisions.length,1);
    } finally { f.close(); }
});

test('Main lane revokes pending delivery on navigation and releases observer',async()=>{
    const f=route(async(_,opts)=>new Response(new ReadableStream({start(c){
        c.enqueue(encode('data: {"content":"first"}\n\ndata: {"content":"late"}\n\n'));
        opts.signal.addEventListener('abort',()=>c.error(new Error('closed')),{once:true});
    }})),managedOptions());
    try {
        await f.start(); await tick();
        f.sender.emit('did-start-navigation',{},'file:///other',false,true);
        await waitFor(()=>!f.tasks().length);
        assert.equal(f.sent.length,1); assert.equal(f.sent[0].event.chunks[0].content,'first');
        assert.equal(f.sender.listenerCount('destroyed'),0);
    } finally {f.close();}
});

test('Main lane Stop rejects stale generation and includes buffered suffix and FC draft exactly once',async()=>{
    const f=route(async(_,opts)=>new Response(new ReadableStream({start(c){
        c.enqueue(encode('data: {"content":"first"}\n\ndata: {"content":"suffix"}\n\ndata: {"vcp_fc_preview":{"parts":[{"index":0,"name":"demo"}]}}\n\n'));
        opts.signal.addEventListener('abort',()=>c.error(new Error('closed')),{once:true});
    }})),managedOptions());
    try {
        await f.start(); await tick();
        assert.equal((await f.stop('stale')).code,'STALE_REQUEST');
        const op=f.sent[0].event.streamOperationId;
        const {snapshot}=await f.stop(op);
        assert.equal(snapshot.terminalMessage.content,'firstsuffix');
        assert.equal(snapshot.terminalMessage.assistantSegments.at(-1).tool_call_draft[0].name,'demo');
        assert.equal(snapshot.terminalMessage.finishReason,'cancelled');
        await waitFor(()=>!f.tasks().length);
        assert.equal((await f.stop(op)).success,false);
        assert.equal(f.sent.filter(p=>p.event.type==='end').length,0);
    } finally { f.close(); }
});

for (const mode of ['stop','forged-relay','handoff']) test(`managed original endpoint and single close: ${mode}`, async () => {
    const requests=[];
    const opts=managedOptions();
    opts.settings.vcpServerUrl='http://changed.invalid';
    opts.settings.enableContextCompaction=false;
    opts.admission.queuePreview=scope=>[{scope,state:'queued'}];
    const f=route(async (url, options)=>{
        if (url.endsWith('/interrupt')) {
            requests.push(url);
            return Response.json({error:'rejected'}, {status:409});
        }
        return new Response(new ReadableStream({start(c){
            const content=mode==='handoff'?'[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]':'prefix';
            c.enqueue(encode(`data: ${JSON.stringify({content})}\n\n`));
            options.signal.addEventListener('abort',()=>c.error(new Error('closed')),{once:true});
        }}));
    },opts);
    try {
        await f.start(); await waitFor(()=>f.sent.length>0);
        const streamOperationId=f.sent[0].event.streamOperationId;
        if (mode==='stop') assert.equal((await f.stop(streamOperationId)).success,true);
        if (mode==='forged-relay') assert.equal((await f.control({streamOperationId,relay:true})).success,false);
        await waitFor(()=>!f.tasks().length); await tick();
        assert.equal((await f.control({streamOperationId})).code,'STALE_REQUEST');
        assert.deepEqual(requests,['http://controlled.invalid/v1/interrupt']);
        assert.equal(f.sent.filter(({event})=>['end','error'].includes(event.type)).length,mode==='handoff'?1:0);
    } finally {f.close();}
});
