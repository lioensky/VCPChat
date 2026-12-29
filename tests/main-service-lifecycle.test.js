'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVcpLogConnection } = require('../modules/services/vcpLogConnection');
const { registerModelCatalog } = require('../modules/ipc/modelCatalogHandlers');

test('VCPLog: stale callbacks and manual disconnect cannot restart a connection', () => {
    const sockets = [], timers = [], events = [];
    const connection = createVcpLogConnection({
        openSocket() {
            const socket = { close() {}, readyState: 1, send() {} };
            sockets.push(socket);
            return socket;
        },
        notify: (...args) => events.push(args),
        onIncoming: data => events.push(['received', data]),
        onOutgoing: data => events.push(['sent', data]),
        schedule: fn => { timers.push(fn); return fn; },
        cancel: fn => timers.splice(timers.indexOf(fn), 1),
    });
    const options = { url: 'ws://localhost', key: 'test-only' };
    connection.connect(options);
    connection.connect({ ...options, key: 'new' });
    sockets[0].onclose({ code: 1000 });
    sockets[0].onmessage({ data: '{}' });
    assert.equal(timers.length, 0);
    assert.equal(events.length, 2);
    sockets[1].onmessage({ data: '1' });
    assert.equal(connection.send(2), true);
    assert.deepEqual(events.slice(-3), [['received', 1], ['vcp-log-message', 1], ['sent', 2]]);
    sockets[1].onclose({ code: 1006 });
    assert.equal(timers.length, 1);
    timers.shift()();
    assert.equal(sockets.length, 3);
    connection.disconnect();
    sockets[2].onclose({ code: 1000 });
    assert.equal(timers.length, 0);
    assert.equal(connection.send(3), false);
    connection.connect(options);
    sockets[3].onclose({ code: 1006 });
    const late = timers[0];
    connection.dispose();
    assert.equal(timers.length, 0);
    late();
    connection.connect(options);
    assert.equal(sockets.length, 4);
});

test('models: empty success, failure, account change and out-of-order responses', async () => {
    const handlers = new Map(), events = [];
    const sender = { isDestroyed: () => false, send: (...args) => events.push(args) };
    const settings = { vcpServerUrl: 'https://example.invalid/v1', vcpApiKey: 'first' };
    const response = data => ({ ok: true, json: async () => ({ data }) });
    let reply = response([]);
    const catalog = registerModelCatalog({
        ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
        settingsManager: { readSettings: async () => settings },
        getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }),
        request: async () => reply,
    });
    const refresh = () => handlers.get('refresh-models')({ sender });
    assert.deepEqual(await refresh(), { success: true, models: [], count: 0 });
    assert.equal(events.length, 1);
    let release;
    reply = new Promise(resolve => { release = resolve; });
    const slow = catalog.refresh();
    await new Promise(resolve => setImmediate(resolve));
    reply = response([{ id: 'latest' }]);
    await refresh();
    release(response([{ id: 'stale' }]));
    assert.equal((await slow).superseded, true);
    assert.equal(events.length, 2);
    reply = { ok: false, status: 503 };
    const failed = await refresh();
    assert.equal(failed.success, false);
    assert.equal(failed.models[0].id, 'latest');
    assert.equal(events.at(-1)[0], 'models-update-failed');
    settings.vcpApiKey = 'second';
    await refresh();
    assert.deepEqual(handlers.get('get-cached-models')(), []);
});
const { runCleanupSteps, waitForStableTask } = require('../modules/services/mainLifecycle');

test('cleanup continues after synchronous and asynchronous errors, in dependency order', async () => {
    const order = [];
    const failures = await runCleanupSteps([
        ['first', () => { throw Error('first'); }],
        ['second', async () => { await Promise.resolve(); throw Error('second'); }],
        ['last', () => order.push('last')],
    ], { warn: (_, error) => order.push(error.message) });
    assert.deepEqual(order, ['first', 'second', 'last']);
    assert.deepEqual(failures.map(entry => entry.name), ['first', 'second']);
});

test('archive wait follows each new ready generation until stable', async () => {
    let current = Promise.resolve();
    let done = false;
    const waiting = waitForStableTask(() => current).then(() => { done = true; });
    let release;
    current = new Promise(resolve => { release = resolve; });
    await Promise.resolve();
    release();
    current = new Promise(resolve => { release = resolve; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    release();
    await waiting;
    assert.equal(done, true);
});


test('viewer Python: frame guard, shared output budget, UTF-8, timeout and disposal', async () => {
    const { EventEmitter } = require('node:events');
    const { pathToFileURL } = require('node:url');
    const path = require('node:path');
    const { registerViewerPython } = require('../modules/ipc/textViewerPython');
    const projectRoot = path.resolve(__dirname, '..');
    const frame = { url: pathToFileURL(path.join(projectRoot, 'modules/text-viewer.html')).href };
    const sender = Object.assign(new EventEmitter(), {
        mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url,
    });
    let handler, child;
    const service = registerViewerPython({
        projectRoot, maxBytes: 5, timeoutMs: 20,
        ipcMain: { handle: (_, fn) => { handler = fn; } },
        spawnProcess() {
            child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(), stderr: new EventEmitter(),
                stdin: Object.assign(new EventEmitter(), { end() {} }),
                kill() { this.killed = true; },
            });
            return child;
        },
    });
    const run = () => handler({ sender, senderFrame: frame }, '');
    assert.ok(handler({ sender, senderFrame: { ...frame } }, '').stderr);
    assert.equal(child, undefined);
    const normal = run();
    const bytes = Buffer.from('中');
    child.stdout.emit('data', bytes.subarray(0, 1));
    child.stdout.emit('data', bytes.subarray(1));
    child.emit('close', 0);
    assert.deepEqual(await normal, { stdout: '中', stderr: '' });
    const limited = run();
    child.stdout.emit('data', Buffer.from('123'));
    child.stderr.emit('data', Buffer.from('456'));
    assert.match((await limited).stderr, /超过限制/);
    assert.equal(child.killed, true);
    assert.match((await run()).stderr, /超时/);
    assert.equal(child.killed, true);
    const closed = run();
    sender.emit('destroyed');
    assert.match((await closed).stderr, /查看器已关闭/);
    const pending = run();
    service.dispose();
    assert.match((await pending).stderr, /退出/);
    assert.equal(sender.listenerCount('destroyed'), 0);
});
