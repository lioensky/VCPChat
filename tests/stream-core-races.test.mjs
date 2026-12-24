import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const bootstrap = new JSDOM('<!doctype html>');
globalThis.window ??= bootstrap.window;
const { createMainChatSurfaceAdapter } = await import('../modules/renderer/mainChatSurfaceAdapter.js');
const { createStreamProjection } = await import('../modules/renderer/streamManager.js');
const { createStreamTransientHistory } = await import('../modules/chat/streamTransientHistory.js');
const { createDataLane } = require('../modules/services/chatStreamLane.js');
const { estimateTextTokens } = require('../modules/chat/contextCompactionService.js');

const context = { agentId: 'a', topicId: 't', agentName: 'A' };
const gate = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check, label) {
    for (let i = 0; i < 400; i++) {
        if (check()) return;
        await tick();
    }
    assert.fail(`timed out: ${label}`);
}

// 真实 adapter、bridge、consumer 与 StreamProjection；只替换绘制、保存和 Electron 接口。
function surface({ html = '<article class="message-item" data-message-id="m"><div class="md-content"></div></article>',
    commit = async model => model, api = {}, paint = async () => {}, render = null } = {}) {
    const dom = new JSDOM(`<main><div id="root">${html}</div><textarea></textarea></main>`);
    const root = dom.window.document.getElementById('root');
    dom.window.chatAPI = api;
    globalThis.CustomEvent = dom.window.CustomEvent;
    let history = [];
    const currentHistory = { get: () => history, replace: next => { history = next; } };
    const repository = { getHistory: async () => history, saveHistory() {} };
    const selection = { id: 'a', type: 'agent' };
    const renderMessage = async message => (render ? render(root, message) : null);
    const projection = createStreamProjection();
    projection.attachStreamProjection({
        chatRepository: repository,
        currentSelectedItemRef: { get: () => selection },
        currentTopicIdRef: { get: () => 't' },
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        viewAuthority: { isCurrent: () => true },
        globalSettingsRef: { get: () => ({ enableSmoothStreaming: false }) },
        chatMessagesDiv: root,
        renderMessage,
        renderPostProcessedHtml: paint,
        uiHelper: { scrollToBottom() {} },
        electronAPI: { onDesktopStatus: () => () => {} },
        transientStreamHistory: createStreamTransientHistory({ repository, currentHistory }),
    });
    const started = [], saved = [], reports = [];
    const streamProjection = { ...projection, startStreamingMessage(message, ...rest) {
        started.push(message.streamOperationId);
        return projection.startStreamingMessage(message, ...rest);
    } };
    const renderer = { initializeMessageRenderer() {}, renderHistory() {}, renderMessage() {} };
    const adapter = createMainChatSurfaceAdapter({
        root, renderer, repository,
        focusTarget: dom.window.document.querySelector('textarea'),
        operations: { dispose: async () => {} },
        renderDependencies: {},
        streamServices: {
            streamProjection,
            historyPersistence: { async commit(model) {
                const value = await commit(model);
                saved.push(model.history.find(message => message.id === 'm'));
                return value;
            } },
            messageRenderer: renderer,
            getSelection: () => selection,
            getTopicId: () => 't',
            reportError: (...args) => reports.push(args),
        },
        disposeRenderer: async () => {},
    });
    const event = (operation, type, rest = {}) => adapter.acceptStreamEvent({
        type, messageId: 'm', streamOperationId: operation, context, ...rest });
    return {
        adapter, root, projection, started, saved, reports, event,
        data: (operation, content, rest) => event(operation, 'data', { chunk: { content }, ...rest }),
        item: () => root.querySelector('.message-item[data-message-id="m"]'),
        async close() { await adapter.dispose(); await projection.dispose(); dom.window.close(); },
    };
}
const terminalMessage = (content, finishReason = 'cancelled') => ({
    id: 'm', role: 'assistant', agentId: 'a', topicId: 't', content, finishReason, timestamp: 1, isThinking: false });
const quiet = async (t, run) => {
    for (const name of ['error', 'warn', 'debug']) t.mock.method(console, name, () => {});
    await run();
};

for (const outcome of ['saved', 'unsaved']) {
    test(`a late ${outcome} receipt of the replaced attempt never marks the retry`, t => quiet(t, async () => {
        const first = gate(), second = gate();
        let commits = 0;
        const f = surface({ commit: () => (commits++ ? second : first).promise });
        try {
            f.data('op1', 'old'); f.event('op1', 'end');
            await until(() => f.item().dataset.vcpPersistenceState === 'saving', 'first save started');
            f.data('op2', 'new');
            assert.equal(f.item().dataset.vcpPersistenceState, undefined, 'the retry starts unmarked');
            await until(() => f.started.includes('op2'), 'retry projection');
            if (outcome === 'saved') first.resolve(); else first.reject(new Error('disk full'));
            await tick(); await tick();
            assert.equal(f.item().dataset.vcpPersistenceState, undefined);
            assert.equal(f.item().hasAttribute('title'), false);
            assert.equal(f.root.querySelector('[role="status"]'), null, 'old text must not offer a retry-save over the new reply');
            f.event('op2', 'end');
            await until(() => f.item().dataset.vcpPersistenceState === 'saving', 'second save started');
            second.resolve();
            await until(() => f.item().dataset.vcpPersistenceState === 'saved', 'second save settled');
            assert.equal(f.saved.at(-1).content, 'new');
        } finally { first.resolve(); second.resolve(); await f.close(); }
    }));
}

for (const outcome of ['saved', 'unsaved']) {
    test(`a bubble rebuilt around the save carries its state (${outcome})`, t => quiet(t, async () => {
        const drawing = gate(), painting = gate(), saving = gate();
        let stateDuringPaint;
        const f = surface({
            commit: () => saving.promise,
            async render(root, message) {
                if (message.isThinking) {
                    // 首次占位成功后被外部移除，终态时必须补建
                    const node = root.ownerDocument.createElement('article');
                    node.className = 'message-item'; node.dataset.messageId = message.id;
                    node.innerHTML = '<div class="md-content"></div>';
                    root.append(node);
                    return node;
                }
                await drawing.promise;
                const node = root.ownerDocument.createElement('article');
                node.className = 'message-item'; node.dataset.messageId = message.id;
                node.innerHTML = '<div class="md-content"></div>';
                root.append(node);
                return node;
            },
            async paint() { stateDuringPaint = f.item().dataset.vcpPersistenceState; await painting.promise; },
            html: '',
        });
        try {
            f.event('op', 'agent_thinking');
            await until(() => f.item(), 'placeholder');
            f.item().remove();
            f.event('op', 'end', { fullResponse: 'final' });
            await tick(); await tick();
            assert.equal(f.item(), null);
            drawing.resolve();
            await until(() => stateDuringPaint !== undefined, 'rebuilt while saving');
            assert.equal(stateDuringPaint, 'saving', 'decoration must see that history is not committed yet');
            if (outcome === 'saved') saving.resolve(); else saving.reject(new Error('disk full'));
            await until(() => f.item().dataset.vcpPersistenceState === outcome, 'settled');
            painting.resolve();
            await tick();
            assert.equal(f.item().dataset.vcpTerminalPersisting, undefined);
            assert.equal(f.item().dataset.vcpPersistenceState, outcome);
        } finally { drawing.resolve(); painting.resolve(); saving.resolve(); await f.close(); }
    }));
}

for (const outcome of ['saved', 'unsaved']) {
    test(`a save that settles before the bubble is rebuilt still marks it (${outcome})`, t => quiet(t, async () => {
        const drawing = gate();
        const build = (root, id) => {
            const node = root.ownerDocument.createElement('article');
            node.className = 'message-item'; node.dataset.messageId = id;
            node.innerHTML = '<div class="md-content"></div>';
            root.append(node);
            return node;
        };
        const f = surface({ html: '',
            commit: async model => { if (outcome === 'unsaved') throw new Error('disk full'); return model; },
            async render(root, message) {
                if (!message.isThinking) await drawing.promise;
                return build(root, message.id);
            } });
        try {
            f.event('op', 'agent_thinking');
            await until(() => f.item(), 'placeholder');
            f.item().remove();
            f.event('op', 'end', { fullResponse: 'final' });
            await until(() => (outcome === 'saved' ? f.saved.length : f.reports.length || f.root.querySelector('[role="status"]')), 'save settled');
            await tick();
            drawing.resolve();
            await until(() => f.projection.getDiagnostics().pendingFinalizations === 0, 'paint finished');
            await tick();
            const items = [...f.root.querySelectorAll('.message-item')];
            assert.equal(items.length, 1);
            assert.equal(items[0].dataset.vcpPersistenceState, outcome);
            assert.equal(items[0].dataset.vcpTerminalPersisting, undefined);
            assert.equal(items[0].title, outcome === 'saved' ? '' : '消息尚未保存：disk full');
        } finally { drawing.resolve(); await f.close(); }
    }));
}

for (const pending of [{ ...context, admissionToken: 'lease' }, null]) {
    test(`Stop before the first packet cannot be undone by that packet (${pending ? 'kept' : 'retracted'})`, t => quiet(t, async () => {
        const requests = [];
        const f = surface({ api: {
            interruptVcpRequest: async request => { requests.push(request); return { success: true }; },
            topicAdmissionRelease: async () => ({ success: true }),
        } });
        try {
            await f.adapter.startStream({ id: 'm', role: 'assistant', ...context, content: '', isThinking: true, streamOperationId: 'm' });
            f.started.length = 0;
            assert.equal(f.adapter.stopMainLane('m', pending), null, 'no producer generation is known yet');
            const stopped = f.adapter.cancelStream('m', 'user-stop', pending);
            // 请求已发出：首包与停止交错到达
            assert.equal(f.data('m:late', 'late', { mainLane: true }), false);
            assert.equal(f.data('m:late', 'later', { mainLane: true }), false);
            const outcome = await stopped;
            assert.equal(f.data('m:late', 'after', { mainLane: true }), false);
            await tick();
            assert.deepEqual(f.started.filter(id => id === 'm:late'), []);
            assert.equal(outcome?.kind, pending ? 'cancelled' : undefined);
            assert.deepEqual(f.saved.map(message => message.content), pending ? ['用户已中止消息'] : []);
            assert.deepEqual(requests, [{ messageId: 'm', streamOperationId: 'm:late', closeLocal: true }]);
        } finally { await f.close(); }
    }));
}

test('Stop in the same turn as the first packet commits the Main snapshot, including its unsent tail', t => quiet(t, async () => {
    const f = surface({ api: { interruptVcpRequest: async ({ streamOperationId }) => ({ success: true,
        snapshot: { type: 'end', mainLane: true, messageId: 'm', streamOperationId, context, terminalMessage: terminalMessage('first and tail') } }) } });
    try {
        assert.equal(f.data('op', 'first', { mainLane: true }), true);
        const outcome = await f.adapter.stopMainLane('m', null);
        assert.equal(outcome.kind, 'cancelled');
        assert.deepEqual(f.saved.map(message => message.content), ['first and tail']);
    } finally { await f.close(); }
}));

test('a snapshot later than the deadline is ignored: received text is committed once', t => quiet(t, async () => {
    const late = gate();
    const f = surface({ api: { interruptVcpRequest: () => late.promise } });
    try {
        f.data('op', 'received', { mainLane: true });
        const startedAt = Date.now();
        const stopped = f.adapter.stopMainLane('m', null);
        assert.equal(f.data('op', 'not shown', { mainLane: true }), false);
        assert.equal((await stopped).kind, 'cancelled');
        assert.ok(Date.now() - startedAt < 2500, 'Stop is bounded');
        late.resolve({ success: true, snapshot: { type: 'end', mainLane: true, messageId: 'm', streamOperationId: 'op',
            context, terminalMessage: terminalMessage('late snapshot') } });
        await tick();
        assert.equal(f.event('op', 'end', { mainLane: true, terminalMessage: terminalMessage('late end') }), false);
        await tick();
        assert.deepEqual(f.saved.map(message => message.content), ['received']);
    } finally { late.resolve(); await f.close(); }
}));

test('Stop crossing an already sent terminal keeps the complete text', t => quiet(t, async () => {
    const f = surface({ api: { interruptVcpRequest: async () => {
        // Main 已收尾：终稿包先于回绝到达
        f.data('op', ' last batch', { mainLane: true });
        f.event('op', 'end', { mainLane: true, terminalMessage: terminalMessage('first last batch', 'completed') });
        return { success: false, code: 'STALE_REQUEST' };
    } } });
    try {
        f.data('op', 'first', { mainLane: true });
        assert.equal((await f.adapter.stopMainLane('m', null)).kind, 'cancelled');
        assert.deepEqual(f.saved.map(message => message.content), ['first last batch']);
    } finally { await f.close(); }
}));

test('an unusable stop receipt falls back to received text and still closes the request', t => quiet(t, async () => {
    for (const mode of ['rejected', 'malformed']) {
        const requests = [];
        const f = surface({ api: { async interruptVcpRequest(request) {
            requests.push(request);
            if (mode === 'rejected' && request.stopSnapshot) throw new Error('snapshot failed');
            return { success: true, snapshot: { type: 'end', mainLane: true, messageId: 'm', streamOperationId: 'op',
                context, terminalMessage: { ...terminalMessage('foreign'), topicId: 'other' } } };
        } } });
        try {
            f.data('op', 'received', { mainLane: true });
            assert.equal((await f.adapter.stopMainLane('m', null)).kind, 'cancelled', mode);
            assert.deepEqual(f.saved.map(message => message.content), ['received'], mode);
            await tick();
            assert.equal(requests.some(request => request.closeLocal), mode === 'rejected', mode);
        } finally { await f.close(); }
    }
}));

// ---- Main 数据面负载 ----
function lane({ limit = 1e9, queuePreview = () => [] } = {}) {
    const sent = [], compression = [], decisions = [];
    const task = { id: 'm', operationId: 'op', key: 'agent:a/topic:t', since: 1, controller: new AbortController(),
        scope: { itemType: 'agent', itemId: 'a', topicId: 't' } };
    const data = createDataLane(task, { send: packet => sent.push(packet), history: [{ id: 'u', role: 'user', content: 'hi' }],
        config: { contextTokenLimit: limit }, enabled: true, admission: { queuePreview }, context,
        handoff: { setCompression: value => compression.push([value, sent.length]) }, onDecision: () => decisions.push(sent.length) });
    return { sent, compression, decisions, data,
        write: chunk => data.write(chunk, JSON.stringify(chunk).length * 3),
        chunks: () => sent.flatMap(packet => packet.chunks || []) };
}
const call = (args, rest = {}) => ({ choices: [{ delta: { tool_calls: [{ index: 0, ...rest, function: { ...rest.function, arguments: args } }] } }] });

test('long tool arguments arrive intact without re-serializing the whole call on every batch', () => {
    const f = lane();
    const parts = Array.from({ length: 20000 }, (_, i) => `参数${i}\\n`);
    const args = `{"text":"${parts.join('')}"}`;
    const stringify = JSON.stringify;
    let serialized = 0;
    JSON.stringify = (value, ...rest) => {
        const text = stringify(value, ...rest);
        if (Array.isArray(value)) serialized += text.length;
        return text;
    };
    let end;
    try {
        f.write(call('{"text":"', { id: 'c', type: 'function', function: { name: 'vcptools' } }));
        for (const part of parts) f.write(call(part));
        f.write({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: 'tool_calls' }] });
        end = f.data.finish({ type: 'end' });
    } finally { JSON.stringify = stringify; }
    assert.equal(end.terminalMessage.assistantSegments[0].tool_calls[0].function.arguments, args);
    assert.equal(f.chunks().length, parts.length + 2);
    assert.ok(serialized < args.length * 3, `serialized ${serialized} characters for ${args.length}`);
});

test('the compression demand still flips on the exact batch that crosses the limit', () => {
    const limit = 5000;
    const f = lane({ limit });
    let raw = '{"text":"', expected = null;
    f.write(call(raw, { id: 'c', type: 'function', function: { name: 'vcptools' } }));
    const base = estimateTextTokens('hi');
    for (let i = 0; i < 6000; i++) {
        const before = f.sent.length;
        f.write(call('汉"字ab'.replace('"', '\\"')));
        raw += '汉\\"字ab';
        const total = base + estimateTextTokens(JSON.stringify([{ id: 'c', type: 'function', function: { name: 'vcptools', arguments: raw } }]));
        if (expected === null && f.sent.length > before && total >= limit) { expected = before; break; }
    }
    assert.notEqual(expected, null);
    assert.deepEqual(f.compression, [[true, expected]]);
    f.data.close();
});

for (const inner of ['', '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]\n']) {
    test(`a large receipt stays batched and yields one boundary (${inner ? 'nested end marker' : 'plain'})`, () => {
        const f = lane({ queuePreview: scope => [{ scope, state: 'queued' }] });
        const receipt = `<<<[VCP_TOOL_BATCH_START:7]>>>\n${inner}[[VCP调用结果信息汇总:\n${'结果行 line `x`\n'.repeat(16000)}VCP调用结果结束]]\n<<<[VCP_TOOL_BATCH_END:7]>>>`;
        for (let i = 0; i < receipt.length; i += 64) f.write({ content: receipt.slice(i, i + 64) });
        const pieces = Math.ceil(receipt.length / 64);
        const { terminalMessage: message } = f.data.finish({ type: 'end' });
        assert.equal(message.content, receipt);
        assert.equal(f.chunks().map(chunk => chunk.content).join(''), receipt);
        assert.ok(f.sent.length < pieces / 8, `${f.sent.length} packets for ${pieces} pieces`);
        const decided = f.sent.filter(packet => packet.decision);
        assert.equal(decided.length, 1);
        assert.equal(decided[0].decision.boundary, receipt.length);
    });
}

test('a marker split across pieces is still recognised at the same offset', () => {
    const receipt = '<<<[VCP_TOOL_BATCH_START:7]>>>\n[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]\n<<<[VCP_TOOL_BATCH_END:7]>>>';
    for (const size of [1, 3, 7, 22, 40]) {
        const f = lane({ queuePreview: scope => [{ scope, state: 'queued' }] });
        for (let i = 0; i < receipt.length; i += size) f.write({ content: receipt.slice(i, i + size) });
        f.data.finish({ type: 'end' });
        assert.deepEqual(f.sent.filter(packet => packet.decision).map(packet => packet.decision.boundary), [receipt.length], `size ${size}`);
    }
});
