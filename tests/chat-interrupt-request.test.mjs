// interrupt-vcp-request：窗口自己直接发给 VCP 的请求（上下文压缩）的中止。
// 聊天回复的发送、收流与停止在聊天核心（Rust），chatHandlers 里不再有 send-to-vcp。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL('../modules/ipc/chatHandlers.js', import.meta.url), 'utf8');

// Execute the real module and public IPC route, with isolated dependencies.
function route(fetchResponse, { settings = null, abortSignal = AbortSignal } = {}) {
    const handlers = new Map(), module = { exports: {} };
    const dependencies = new Map([
        ['electron', { ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} }, dialog: {}, BrowserWindow: {} }],
        ['fs-extra', { pathExists: async () => settings !== null, readJson: async () => settings }],
        ['path', require('node:path')], ['crypto', require('node:crypto')],
        // 真实的调用轨迹模块：没有配置记录目录时只返回空操作，不写盘
        ['../modelTrajectory', require('../modules/modelTrajectory.js')],
        ['../services/turnBookmarks', require('../modules/services/turnBookmarks.js')],
        ['../services/topicMarkerStore', require('../modules/services/topicMarkerStore.js')],
        ['../shared/topicUnread', require('../modules/shared/topicUnread.js')],
        ['../shared/topicTitleInput', require('../modules/shared/topicTitleInput.js')],
        ['../services/agentTopicTitle', { createAgentTopicTitleSaver: () => async () => ({ success: false }) }],
        ['../services/attachmentDialogState', {}], ['../../Groupmodules/topicTitleManager', {}], ['../../Groupmodules/groupchat', {}],
        ['../services/historyMutationQueue', {}], ['./workspaceHandlers', {}], ['./sideChatHandlers', {}],
        ['../chatRequestError', require('../modules/chatRequestError.js')],
        ['../utils/vcpServerRoutes', require('../modules/utils/vcpServerRoutes.js')],
    ]);
    const load = name => { assert.ok(dependencies.has(name), 'unreviewed fixture dependency: ' + name); return dependencies.get(name); };
    vm.runInNewContext('(function(require,module,exports){' + source + '\n})', {
        console: { log() {}, warn() {}, error() {} },
        __dirname: require('node:path').dirname(require.resolve('../modules/ipc/chatHandlers.js')),
        setTimeout, clearTimeout, TextDecoder, URL, fetch: fetchResponse, AbortSignal: abortSignal,
    })(load, module, module.exports);
    module.exports.initialize(null, { USER_DATA_DIR: 'unused-isolated-fixture', APP_DATA_ROOT_IN_PROJECT: 'unused-isolated-fixture',
        historyMutationQueue: { readCached: async () => [] } });
    return {
        handlers,
        interrupt: (data = { messageId: 'compaction-1' }) => handlers.get('interrupt-vcp-request')({ sender: {} }, data),
    };
}

const settings = { vcpServerUrl: 'http://controlled.invalid/v1/chat/completions', vcpApiKey: 'k' };

test('the old send, compression-ready and stream channels are gone', () => {
    const f = route(async () => new Response('{}'));
    for (const channel of ['send-to-vcp', 'tool-loop:compression-ready']) assert.equal(f.handlers.has(channel), false, channel);
    assert.equal(f.handlers.has('interrupt-vcp-request'), true);
    assert.doesNotMatch(source, /vcp-stream-event/);
});

test('an accepted interruption posts the request id to the interrupt route', async () => {
    const calls = [];
    const f = route(async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body), auth: options.headers.Authorization });
        return new Response(JSON.stringify({ message: 'stopped' }), { status: 200 });
    }, { settings });
    assert.deepEqual({ ...(await f.interrupt()) }, { success: true, message: 'stopped' });
    assert.deepEqual(calls, [{ url: 'http://controlled.invalid/v1/interrupt', body: { requestId: 'compaction-1' }, auth: 'Bearer k' }]);
});

test('interrupt rejection reads the nested message and keeps its HTTP status', async () => {
    const limitError = JSON.stringify({ error: { message: '模拟限流', status: 429 } });
    const f = route(async () => new Response(limitError, { status: 429 }), { settings });
    const result = await f.interrupt();
    assert.equal(result.success, false);
    assert.equal(result.error, 'HTTP 429：模拟限流');
    assert.equal(result.status, 429);
});

test('missing settings and a transport failure are reported, not thrown', async () => {
    assert.equal((await route(async () => { throw new Error('unreachable'); }).interrupt()).success, false);
    const failed = await route(async () => { throw new Error('interrupt disconnected'); }, { settings }).interrupt();
    assert.equal(failed.success, false);
    assert.match(failed.error, /interrupt disconnected/);
});

// 服务卡住不回中止请求：请求自己的超时让它结束，调用方不跟着卡
test('a hung interrupt request ends by its own timeout', async () => {
    const abortSignal = {
        any: signals => AbortSignal.any(signals),
        timeout: () => { const timeout = new AbortController(); setTimeout(() => timeout.abort(new Error('timeout')), 20); return timeout.signal; },
    };
    const f = route((_url, options) => new Promise((_resolve, reject) => {
        const giveUp = setTimeout(() => reject(new Error('interrupt never answered')), 2000);
        options.signal.addEventListener('abort', () => { clearTimeout(giveUp); reject(options.signal.reason); }, { once: true });
    }), { settings, abortSignal });
    const startedAt = Date.now();
    assert.equal((await f.interrupt()).success, false);
    assert.ok(Date.now() - startedAt < 1000, 'stopping must not wait for an unresponsive server');
});
