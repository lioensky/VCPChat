'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { CommandTerminalProjection } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/command-output-parser');

const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
function pick(name) {
    const start = source.indexOf(`function ${name}(`);
    return source.slice(start, source.indexOf('\n}', start) + 2);
}

test('terminal targets default per call and never inherit the previous window target', () => {
    const context = vm.createContext({});
    vm.runInContext(pick('terminalTarget'), context);
    assert.equal(context.terminalTarget({}), 'sidebar');
    assert.equal(context.terminalTarget({ terminalTarget: 'window' }), 'window');
    assert.equal(context.terminalTarget({}), 'sidebar');
    assert.throws(() => context.terminalTarget({ terminalTarget: 'other' }), /terminalTarget/);
});

// 两类视图都离开后才交还，不依赖关窗顺序。
test('a clean terminal can be handed back without killing the PTY when its last view leaves', async () => {
    const { createTerminalPool } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/terminalPool');
    const pool = createTerminalPool({ maxAgentTerminals: 1 });
    const lease = await pool.acquire();
    const terminal = lease.terminal;
    terminal.sinks = new Set();
    lease.release();
    let killed = 0;
    terminal.pty = { kill() { killed++; } };
    class Window extends EventEmitter {
        constructor() { super(); this.webContents = {}; }
        loadFile() {}
        isDestroyed() { return false; }
    }
    const context = vm.createContext({
        guiWindow: null, guiReady: true, resolveGuiReady: null,
        createGuiReadyBarrier() {}, BrowserWindow: Window, path, __dirname: '.',
        process, terminalPool: pool, findTerminal: pool.get, USER_TERMINAL_ID: 'user',
        guiSize: null, windowTerminalId: 'user', refreshWindowView() {}
    });
    for (const name of ['ensureGuiWindow', 'releaseTerminalHold', 'showTerminalInWindow']) {
        vm.runInContext(pick(name), context);
    }
    const win = context.ensureGuiWindow();
    context.showTerminalInWindow(terminal);
    pool.setHeld(terminal, true);
    assert.equal(context.releaseTerminalHold(terminal.id), false);
    const waiting = pool.acquire();
    context.showTerminalInWindow(pool.ensureUserTerminal());
    assert.equal(pool.poolWaiting(), 0);
    (await waiting).release();
    context.showTerminalInWindow(terminal);
    pool.setHeld(terminal, true);
    terminal.sinks.add('sidebar');
    win.emit('closed');
    assert.equal(terminal.held, true);
    terminal.sinks.clear();
    assert.equal(context.releaseTerminalHold(terminal.id), true);
    context.ensureGuiWindow();
    context.showTerminalInWindow(terminal);
    pool.setHeld(terminal, true);
    context.guiWindow.emit('closed');
    assert.equal(pool.isFree(terminal), true);
    assert.equal(context.windowTerminalId, 'user');
    assert.equal(killed, 0);
    assert.equal(context.guiWindow, null);
    pool.dispose();
});

// 中断、进程替换、窗口粘贴改由 terminal-input-lifecycle.test.js 跑实际命令循环和 xterm。

test('the Linux sidebar sends Ctrl+C without cancelling pending calls', () => {
    const file = path.join(__dirname, '../VCPDistributedServer/Plugin/PTYShellExecutor/PTYShellExecutor.impl.js');
    const impl = fs.readFileSync(file, 'utf8');
    const writes = [];
    const context = vm.createContext({ ptyProcess: null, activeCommandAbort: null });
    for (const name of ['writeSessionInput', 'interruptTerminal']) {
        const start = impl.indexOf(`function ${name}(`);
        vm.runInContext(impl.slice(start, impl.indexOf('\n}', start) + 2), context);
    }
    assert.equal(context.interruptTerminal().interrupted, false);
    context.ptyProcess = { write: data => writes.push(data) };
    assert.equal(context.interruptTerminal().interrupted, true);
    context.activeCommandAbort = () => assert.fail('must not leave the queue suspended');
    assert.equal(context.interruptTerminal().interrupted, true);
    assert.deepEqual(writes, ['\x03', '\x03']);
});

test('late Linux PTY exit and output cannot replace a restarted shell', () => {
    const file = path.join(__dirname, '../VCPDistributedServer/Plugin/PTYShellExecutor/PTYShellExecutor.impl.js');
    const impl = fs.readFileSync(file, 'utf8');
    const messages = [];
    const context = vm.createContext({
        path, pendingCommandCleanup: null, ptyProcess: null, process: { env: {} },
        killProcessGroup() {}, guiWindow: null,
        ensureHeadlessTerminal: () => ({ write(_text, done) { done(); }, reset() {} }),
        clearReplay() {}, notifyMirrors: name => messages.push(name), dispatchPtyData: s => messages.push(s),
        detectShell: () => 'bash', lastKnownSize: {}, withPagerDisabledEnv: env => env,
        pty: { spawn: () => ({
            kill() {}, onData(fn) { this.data = fn; }, onExit(fn) { this.exit = fn; },
        }) },
    });
    const start = impl.indexOf('function createNewPtySession(');
    vm.runInContext(impl.slice(start, impl.indexOf('\n}', start) + 2), context);
    const old = context.createNewPtySession();
    const current = context.createNewPtySession();
    old.data('stale');
    old.exit({ exitCode: 0 });
    assert.equal(context.ptyProcess, current);
    current.data('new');
    current.exit({ exitCode: 0 });
    assert.deepEqual(messages, ['onClear', 'onClear', 'new', 'onExit']);
});

test('projection hides split protocol markers without dropping cursor controls or real blank lines', () => {
    const marker = '__VCP_COMMAND_START_test__';
    const body = '\x1b[2;1H' + marker + '\r\nhello\r\n\r\n\x1b[6;1HPS> ';
    const expected = body.replace(marker, ' '.repeat(marker.length));
    for (let split = 0; split <= body.length; split++) {
        const projection = new CommandTerminalProjection([marker]);
        const output = projection.push(body.slice(0, split)) + projection.push(body.slice(split)) + projection.flush();
        assert.equal(output, expected);
    }
});

test('sidebar bridge authenticates responses, rejects unavailable windows and cleans pending requests', async () => {
    const handlers = new Map();
    const original = Module._load;
    // terminalHandlers 可能已经由目录跳转测试加载，必须显式注入本用例的 IPC。
    const ipcMain = {
        handle: (channel, fn) => handlers.set(channel, fn),
        removeHandler: channel => handlers.delete(channel),
    };
    Module._load = function(request, parent, isMain) {
        if (request === 'electron') return { ipcMain };
        return original.call(this, request, parent, isMain);
    };
    let bridge;
    try { bridge = require('../modules/ipc/terminalHandlers'); }
    finally { Module._load = original; }
    const sender = Object.assign(new EventEmitter(), {
        ...require('./helpers/trusted-main-sender.cjs').createTrustedMainSender().sender,
        sent: [], isDestroyed: () => false,
        send(channel, payload) { this.sent.push({ channel, payload }); }
    });
    bridge.initialize({ ipcMain, mainWindow: { webContents: sender } });
    const response = payload => handlers.get('terminal:view-response')({ sender, senderFrame: sender.mainFrame }, payload);
    try {
        const opening = bridge.requestTerminalView('open');
        const request = sender.sent.at(-1).payload;
        const foreign = require('./helpers/trusted-main-sender.cjs').createTrustedMainSender().sender;
        assert.equal(handlers.get('terminal:view-response')({ sender: foreign, senderFrame: foreign.mainFrame }, {
            requestId: request.requestId, success: true
        }).success, false);
        assert.equal(response({ requestId: request.requestId, success: true, data: 'ready' }).success, true);
        assert.equal(await opening, 'ready');
        const pending = bridge.requestTerminalView('query');
        const rejected = assert.rejects(pending, /关闭|导航/);
        sender.emit('did-navigate');
        await rejected;
        bridge.initialize({ ipcMain });
        await assert.rejects(bridge.requestTerminalView('open'), /主窗口不可用/);
    } finally { bridge.disposeAll(); }
});
