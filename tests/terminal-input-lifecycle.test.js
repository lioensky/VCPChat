'use strict';

// 运行实际的执行器、调度器和窗口脚本。只替换系统接口，不启动 shell 或读本机配置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const drain = term => new Promise(resolve => term.write('', resolve));

async function fixture(t, max = 1) {
    const events = new EventEmitter();
    const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
    const sender = { isDestroyed: () => false, send: (...args) => events.emit(...args) };
    class Window extends EventEmitter {
        constructor() { super(); this.webContents = sender; }
        loadFile() {}
        focus() {}
        setTitle() {}
        isDestroyed() { return false; }
    }
    const modules = {
        electron: { ipcMain, BrowserWindow: Window },
        './terminalPool': require(path.join(root, 'terminalPool')),
        './commandSecurityCheck': { intelligentSecurityCheckAsync: async () => ({}) },
        './secretRedactor': { redactSecrets: text => text },
        fs: { existsSync: () => false }, chokidar: { watch: () => new EventEmitter() },
        path, crypto: require('node:crypto'), os: { platform: () => 'linux' },
    };
    const c = vm.createContext({
        module: {}, __dirname: '.', require: id => modules[id] || {},
        Buffer, console, setInterval, clearInterval, setTimeout, clearTimeout, process: { platform: 'win32', env: {} },
    });
    vm.runInContext(read('PowerShellExecutor.js'), c);
    c.module.exports._configureForTest({ poolMax: max });
    const pool = c.getPool();
    const lease = await pool.acquire();
    const terminal = lease.terminal;
    lease.release();
    const writes = [];
    terminal.pty = { write: data => writes.push(data), kill() {} };
    t.after(() => pool.dispose());
    return { c, pool, terminal, writes, events, ipcMain, sender, modules };
}

// 模拟进程的边界回显，握手、退出和替换均由真实执行器处理。
function installShell(c, writes = []) {
    c.resolveShell = () => ({ shell: 'bash', args: [] });
    c.loadPty = () => ({
        spawn: () => ({
            kill() {},
            onData(fn) { this.data = fn; },
            onExit(fn) { this.exit = fn; },
            write(text) {
                const marker = text.match(/'(__VCP_PTY_[^']*)''([^']+)'/);
                if (marker) this.data(marker[1] + marker[2]);
                else writes.push(text);
            },
        }),
    });
}

for (const next of ['job', 'interaction']) {
    test('late paste and Enter cannot enter the next ' + next + ' on the same PTY', async t => {
        const { c, terminal, pool, writes } = await fixture(t);
        const reply = Promise.withResolvers();
        const asked = Promise.withResolvers();
        c.requestSidebar = async action => {
            if (action === 'paste') {
                asked.resolve();
                return reply.promise;
            }
        };
        const pending = c.processToolCallInternal({
            command: 'PasteInteractiveText', terminalId: terminal.id, text: 'old', submit: true,
        });
        await Promise.race([asked.promise, pending]);
        await c.processToolCallInternal({ command: 'EndInteractive', terminalId: terminal.id });
        if (next === 'job') await pool.acquire();
        else pool.setInteractive(terminal, true);
        reply.resolve('old');
        await assert.rejects(pending, /交互|粘贴/);
        assert.deepEqual(writes, []);
    });
}

test('only the requested text with xterm line endings and optional brackets can be submitted', async t => {
    const { c, terminal, writes } = await fixture(t);
    const paste = data => {
        c.requestSidebar = async () => data;
        return c.processToolCallInternal({
            command: 'PasteInteractiveText', terminalId: terminal.id, text: 'a\nb', submit: true,
        });
    };
    await paste('\x1b[200~a\rb\x1b[201~');
    assert.equal(writes.join(''), '\x1b[200~a\rb\x1b[201~\r');
    writes.length = 0;
    await assert.rejects(paste('other\r'), /粘贴/);
    assert.deepEqual(writes, []);
});

test('restarting the PTY mid-paste rejects the old reply even within one interaction', async t => {
    const { c, terminal, writes } = await fixture(t);
    c.requestSidebar = async action => {
        if (action === 'paste') {
            terminal.pty = { write: data => writes.push(data), kill() {} };
            return 'old';
        }
    };
    await assert.rejects(c.processToolCallInternal({
        command: 'PasteInteractiveText', terminalId: terminal.id, text: 'old', submit: true,
    }), /交互|粘贴/);
    assert.deepEqual(writes, []);
});

test('ending an interaction during view setup must not resurrect it or send a paste', async t => {
    const { c, terminal, pool, writes } = await fixture(t);
    c.requestSidebar = async action => {
        if (action === 'open') pool.setInteractive(terminal, false);
        return 'old';
    };
    await assert.rejects(c.processToolCallInternal({
        command: 'PasteInteractiveText', terminalId: terminal.id, text: 'old',
    }), /交互/);
    assert.equal(pool.isFree(terminal), true);
    assert.deepEqual(writes, []);
});

for (const leave of ['close', 'switch', 'sidebar']) {
    test('unfinished input is not handed to a queued call on ' + leave, async t => {
        const { c, terminal, pool, writes } = await fixture(t);
        const win = c.ensureGuiWindow();
        if (leave !== 'sidebar') c.showTerminalInWindow(terminal);
        c.writeSessionInput('partial', terminal.id);
        const waiting = pool.acquire();
        waiting.catch(() => {});
        if (leave === 'close') win.emit('closed');
        if (leave === 'switch') c.showTerminalInWindow(pool.ensureUserTerminal());
        if (leave === 'sidebar') c.releaseTerminalHold(terminal.id);
        assert.equal(pool.poolWaiting(), 1, 'cannot reuse a shell with an unsubmitted line');
        assert.deepEqual(writes, ['partial']);
        assert.equal(terminal.held, true);
        assert.equal(c.getSessionState(terminal.id).unsafeHandoff, true);
        await assert.rejects(c.executeSingleCommandInPty(terminal, 'next'), /手动输入/);
        c.requestSidebar = async () => 'next';
        await assert.rejects(c.processToolCallInternal({
            command: 'PasteInteractiveText', terminalId: terminal.id, text: 'next', submit: true,
        }), /手动输入/);
        assert.deepEqual(writes, ['partial']);
    });
}

for (const action of ['exit', 'restart']) {
    test('waiting call keeps a valid lease after a held shell clears on ' + action, async t => {
        const { c, terminal, pool } = await fixture(t);
        installShell(c);
        c.restartSession(terminal.id);
        await terminal.readyPromise;
        c.writeSessionInput('partial', terminal.id);
        c.releaseTerminalHold(terminal.id);
        const waiting = pool.acquire();
        if (action === 'exit') terminal.pty.exit({ exitCode: 0 });
        else c.restartSession(terminal.id);
        assert.equal(pool.poolWaiting(), 0);
        const lease = await waiting;
        assert.equal(lease.released, false);
        assert.equal(terminal.lease, lease);
        assert.equal(terminal.held, false);
        assert.equal(c.getSessionState(terminal.id).unsafeHandoff, false);
        lease.release();
    });
}

test('manual Ctrl+C prevents actual delivery of the second command to the same terminal', async t => {
    const { c, terminal, pool, writes } = await fixture(t);
    const entered = Promise.withResolvers();
    const receipt = Promise.withResolvers();
    c.commandPreview = () => 'chain';
    c.executeSingleCommandInPty = async (target, command) => {
        target.pty.write(command);
        entered.resolve();
        return receipt.promise;
    };
    c.formatJobOutput = () => '';
    const lease = await pool.acquire();
    const job = c.startJob(lease, [{ value: 'first' }, { value: 'second' }], 'delta', {});
    await Promise.race([entered.promise, job.done]);
    c.writeSessionInput('\x03', terminal.id);
    receipt.resolve('done');
    const failure = await job.done.then(() => null, error => error);
    assert.deepEqual(writes, ['first', '\x03']);
    assert.match(failure?.message || '', /中断/);
    assert.equal(pool.isFree(terminal), true);
});

async function viewer(t) {
    const h = await fixture(t, 2);
    const { c, ipcMain, sender, events, pool, terminal } = h;
    const dom = new JSDOM(read('gui/PowerShellViewer.html'), {
        pretendToBeVisual: true, runScripts: 'outside-only', virtualConsole: new VirtualConsole(),
    });
    const win = dom.window;
    win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
    win.electronAPI = {
        on: (event, listener) => events.on(event, listener),
        send: (event, ...args) => ipcMain.emit(event, { sender }, ...args),
    };
    win.eval(fs.readFileSync(require.resolve('xterm'), 'utf8'));
    win.FitAddon = { FitAddon: class { activate() {} dispose() {} fit() {} } };
    c.ensureGuiWindow();
    c.showTerminalInWindow(terminal);
    win.eval(read('gui/PowerShellViewer.js') + '\nwindow.control = { term, sendCommand, interruptCommand };');
    const ui = win.control;
    t.after(() => { ui.term.dispose(); win.close(); });
    await new Promise(resolve => win.addEventListener('DOMContentLoaded', resolve, { once: true }));
    await drain(ui.term);
    const lease = await pool.acquire();
    // t1 仍空闲时取出的就是它，再取一次才是 t2。
    const other = await pool.acquire();
    const otherWrites = [];
    other.terminal.pty = { write: data => otherWrites.push(data), kill() {} };
    lease.release();
    other.release();
    return { ...h, ui, doc: win.document, other: other.terminal, otherWrites };
}

test('delayed window interrupt cannot reach the next process under the same terminal id', async t => {
    const { c, ui, doc, terminal, ipcMain, writes } = await viewer(t);
    installShell(c, writes);
    c.restartSession(terminal.id);
    await drain(ui.term);
    const emit = ipcMain.emit.bind(ipcMain);
    let deliver;
    ipcMain.emit = (name, ...args) => {
        if (name === 'powershell-input') deliver = () => emit(name, ...args);
        else return emit(name, ...args);
    };
    ui.interruptCommand();
    ipcMain.emit = emit;
    terminal.pty.exit({ exitCode: 0 });
    c.ensureMirrorSession(terminal.id);
    await terminal.readyPromise;
    await drain(ui.term);
    deliver();
    assert.deepEqual(writes, []);
    assert.match(doc.querySelector('[role=status]').textContent, /中断.*未发送/);
    ui.interruptCommand();
    assert.deepEqual(writes, ['\x03']);
});

test('PowerShell window cancels partial title sequences before switching terminals', async t => {
    const { c, ui, sender, other } = await viewer(t);
    sender.send('powershell-data', '\x1b]0;unfinished');
    c.showTerminalInWindow(other);
    sender.send('powershell-data', 'new');
    await drain(ui.term);
    assert.equal(ui.term.buffer.active.getLine(0).translateToString(true), 'new');
});

async function sidebarBridge(t) {
    const h = await fixture(t);
    const { c } = h;
    const file = require.resolve('../modules/ipc/terminalHandlers');
    const localRequire = require('node:module').createRequire(file);
    const bridge = { exports: {} };
    const handlers = new Map();
    const ipcMain = {
        handle: (name, fn) => handlers.set(name, fn),
        removeHandler: name => handlers.delete(name),
    };
    // 单独加载桥，避免它保留本测试的执行器。
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
        module: bridge, __dirname: path.dirname(file), process, console, setImmediate, setTimeout, clearTimeout,
        require: id => id === 'electron' ? { ipcMain } : localRequire(id),
    });
    const sender = Object.assign(new EventEmitter(), require('./helpers/trusted-main-sender.cjs').createTrustedMainSender().sender);
    const ipcRenderer = {
        invoke: (name, ...args) => handlers.get(name)({ sender, senderFrame: sender.mainFrame }, ...args),
        on: (...args) => sender.on(...args),
        removeListener: (...args) => sender.removeListener(...args),
    };
    sender.send = (name, payload) => sender.emit(name, {}, payload);
    const api = require('../preloads/api/terminal').api;
    const call = (name, ...args) => api[name].build({ ipcRenderer })(...args);
    bridge.exports.initialize({
        ipcMain, mainWindow: { webContents: sender }, executorLoader: () => c.module.exports,
        workspaceService: { list: () => [{ id: 'test', enabled: true, path: __dirname }] },
    });
    h.modules['../../../modules/ipc/terminalHandlers'] = bridge.exports;
    return { ...h, call, bridge };
}

test('the preload and IPC preserve protocol input and protect a reopened view from a directory jump', async t => {
    const { call, terminal, writes, bridge } = await sidebarBridge(t);
    try {
        const target = { terminalId: terminal.id };
        const view = await call('terminalCreate', target);
        assert.equal(view.success, true, view.error);
        await call('terminalWrite', view.data.id, '\x1b[1;1R', true);
        assert.equal(terminal.held, false);
        await call('terminalWrite', view.data.id, 'unfinished');
        assert.equal(terminal.held, true);
        await call('terminalKill', view.data.id);
        const reopened = await call('terminalCreate', target);
        assert.equal(reopened.data.unsafeHandoff, true);
        const jump = await call('terminalChangeDirectory', reopened.data.id, 'test');
        assert.match(jump.error, /手动输入/);
        assert.deepEqual(writes, ['\x1b[1;1R', 'unfinished']);
    } finally {
        bridge.exports.disposeAll();
    }
});

test('a complete directory shortcut does not strand a clean Agent terminal on close', async t => {
    const { call, terminal, writes, bridge, pool } = await sidebarBridge(t);
    try {
        const view = await call('terminalCreate', { terminalId: terminal.id });
        const result = await call('terminalChangeDirectory', view.data.id, 'test');
        assert.equal(result.success, true, result.error);
        assert.equal(writes.length, 1);
        assert.match(writes[0], /\r$/);
        await call('terminalKill', view.data.id);
        assert.equal(pool.isFree(terminal), true);
    } finally {
        bridge.exports.disposeAll();
    }
});

for (const [category, data] of [[true, 'echo manual\r'], [true, '\x1b[1;1R\r'], ['true', '\x1b[1;1R']]) {
    test('unrecognised protocol category or data counts as manual: ' + JSON.stringify([category, data]), async t => {
        const { call, terminal, writes, bridge } = await sidebarBridge(t);
        try {
            const view = await call('terminalCreate', { terminalId: terminal.id });
            await call('terminalWrite', view.data.id, data, category);
            await call('terminalKill', view.data.id);
            assert.deepEqual(writes, [data]);
            assert.equal(terminal.held, true);
            assert.equal(terminal.unsafeHandoff, true);
        } finally {
            bridge.exports.disposeAll();
        }
    });
}

test('explicit user terminal does not accept Agent input after its last view left an unfinished line', async t => {
    const { call, c, pool, bridge, writes } = await sidebarBridge(t);
    try {
        const user = pool.ensureUserTerminal();
        user.pty = { write: data => writes.push(data), kill() {} };
        const view = await call('terminalCreate', { terminalId: user.id });
        await call('terminalWrite', view.data.id, 'unfinished');
        await call('terminalKill', view.data.id);
        c.requestSidebar = async () => {};
        await assert.rejects(c.processToolCallInternal({
            command: 'SendInteractiveKey', terminalId: 'user', key: 'enter',
        }), /手动输入/);
        await assert.rejects(c.executeSingleCommandInPty(user, 'next'), /手动输入/);
        assert.deepEqual(writes, ['unfinished']);
        assert.equal(user.held, false);
        installShell(c, writes);
        c.restartSession(user.id);
        await c.processToolCallInternal({ command: 'SendInteractiveKey', terminalId: 'user', key: 'up' });
        assert.deepEqual(writes, ['unfinished', '\x1b[A']);
    } finally {
        bridge.exports.disposeAll();
    }
});

test('the user terminal also remembers manual input when its window switches away', async t => {
    const { c, pool, ui, terminal, writes } = await viewer(t);
    const user = pool.ensureUserTerminal();
    user.pty = { write: data => writes.push(data), kill() {} };
    c.showTerminalInWindow(user);
    await drain(ui.term);
    ui.term.paste('unfinished');
    assert.equal(c.getSessionState(user.id).unsafeHandoff, false);
    c.showTerminalInWindow(terminal);
    await drain(ui.term);
    assert.equal(c.getSessionState(user.id).unsafeHandoff, true);
    assert.deepEqual(writes, ['unfinished']);
});

test('a live lease publishes its topic and short label, then becomes idle without exposing arguments', async t => {
    const { c, call, terminal, bridge } = await sidebarBridge(t);
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    c.executeSingleCommandInPty = () => { entered.resolve(); return finish.promise; };
    c.formatJobOutput = () => 'done';
    const sent = [];
    const off = call('onTerminalPoolChanged', list => sent.push(list));
    c.requestSidebar = async () => {};
    const run = (powershell, topicId, terminalLabel, groupId) => c.processToolCallInternal({
        command: 'ExecutePowerShell', powershell, terminalLabel, terminalId: terminal.id, topicId: 'spoof',
    }, { vcpContext: { callerContext: { agentId: 'a', topicId, groupId } } });
    try {
        await call('terminalList');
        const pending = run('git status private-argument', 'first', '检查改动');
        await Promise.race([entered.promise, pending]);
        const state = () => c.listTerminalStates().find(item => item.id === terminal.id);
        assert.equal(state().label, '检查改动');
        assert.equal(state().topicId, 'first');
        assert.equal(state().agentId, 'a');
        assert.equal(state().state, 'busy');
        assert.ok(!JSON.stringify(state()).includes('private-argument'));
        const first = state().useOrder;
        const waitState = async expected => {
            for (let i = 0; i < 50 && sent.at(-1)?.[0]?.state !== expected; i++) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.equal(sent.at(-1)?.[0]?.state, expected);
        };
        await waitState('busy');
        finish.resolve('ok');
        await pending;
        await waitState('idle');
        await run('npm test -- private-argument', 'second');
        assert.equal(state().label, 'npm test');
        assert.equal(state().topicId, 'second');
        assert.ok(state().useOrder > first);
        await run('git status', 'second');
        assert.equal(state().label, 'git');
        for (const invalid of ['t12', '带换行\n', 'a/b', '1234567890123', 12]) {
            await run('git status', 'second', invalid);
            assert.equal(state().label, 'git');
        }
        await run('echo x', 'second', '提交代码');
        assert.equal(state().label, '提交代码');
        await run('git status', 'second');
        assert.equal(state().label, '提交代码');
        await run('git status', 'second', undefined, 'group1');
        assert.equal(state().groupId, 'group1');
        assert.equal(state().label, 'git');
    } finally {
        finish.resolve('ok');
        off();
        bridge.exports.disposeAll();
    }
});

async function sidebar(t, api, mode = 'single') {
    const { createTerminalSideProvider } = await import('../modules/ui-system/side-pane/terminalSideProvider.js');
    const { createTerminalPoolEntries } = await import('../modules/ui-system/side-pane/terminalPoolEntries.js');
    const { window: win } = new JSDOM('<main></main>', {
        pretendToBeVisual: true, runScripts: 'outside-only', virtualConsole: new VirtualConsole(),
    });
    t.after(() => win.close());
    win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
    win.eval(fs.readFileSync(require.resolve('xterm'), 'utf8'));
    let term;
    const terminalPool = mode === 'single' ? undefined : createTerminalPoolEntries({ chatAPI: api });
    t.after(() => terminalPool?.dispose());
    const provider = createTerminalSideProvider({
        document: win.document,
        terminalPool,
        api: {
            loadSettings: async () => ({ terminalColorScheme: 'follow' }),
            ...api,
        },
        xtermLoader: async () => ({
            Terminal: class extends win.Terminal {
                constructor(opts) { super(opts); term = this; }
            },
        }),
    });
    if (mode === 'detached') return provider;
    if (mode === 'panel') {
        const main = win.document.querySelector('main');
        const panel = await provider.mountTab({ id: 'terminal:main' }, main);
        return { provider, panel, main };
    }
    const view = await provider.mountTab({ id: 'terminal:t1' }, win.document.querySelector('main'));
    return { view, term };
}

// 查询由实际执行器发起，走完视图请求、预加载和 IPC，再核对原进程和输出。
for (const mode of ['detached', 'panel']) {
    for (const exited of [false, true]) {
        test(`background QueryVisible preserves the last screen and PTY, ${mode}, exited=${exited}`,
            t => checkBackgroundQuery(t, mode, exited));
    }
}

async function checkBackgroundQuery(t, mode, exited) {
    const { c, call, terminal, writes, bridge } = await sidebarBridge(t);
    const api = Object.fromEntries(['terminalCreate', 'terminalKill', 'terminalWrite', 'onTerminalData']
        .map(name => [name, (...args) => call(name, ...args)]));
    api.terminalList = async () => call('terminalList');
    installShell(c, writes);
    c.restartSession(terminal.id);
    await terminal.readyPromise;
    c.appendReplay(terminal, 'first\r\nlast screen\x1b[6n');
    if (exited) terminal.pty.exit({ exitCode: 0 });
    const original = terminal.pty;
    const replay = c.readReplay(terminal);
    const mounted = await sidebar(t, api, mode);
    const provider = mounted.provider || mounted;
    const selected = () => mounted.main?.querySelector('[data-terminal-pane]:not([hidden])')?.dataset.terminalPane;
    if (mode === 'panel') assert.equal(selected(), 'user');
    const off = call('onTerminalViewRequest', async request => {
        try {
            const data = await provider.handleRequest(request);
            await call('terminalViewResponse', { requestId: request.requestId, success: true, data });
        } catch (error) {
            await call('terminalViewResponse', { requestId: request.requestId, success: false, error: error.message });
        }
    });
    try {
        const result = await c.processToolCallInternal({ command: 'QueryVisible', terminalId: terminal.id });
        assert.equal(terminal.pty, original);
        assert.deepEqual(writes, []);
        assert.equal(c.readReplay(terminal), replay);
        assert.match(result.content[0].text, /first\nlast screen/);
        assert.equal(terminal.sinks.size, 0);
        if (mode === 'panel') assert.equal(selected(), 'user');
    } finally {
        off();
        mounted.panel?.dispose();
        bridge.exports.disposeAll();
    }
}

test('sidebar suppresses cursor reports from replay but answers a new live query', async t => {
    const { c, call, terminal, writes, bridge } = await sidebarBridge(t);
    const api = Object.fromEntries(['terminalCreate', 'terminalKill', 'terminalWrite', 'onTerminalData']
        .map(name => [name, (...args) => call(name, ...args)]));
    c.appendReplay(terminal, 'first\x1b[6n');
    const live = Promise.withResolvers();
    api.onTerminalData = fn => call('onTerminalData', payload => {
        fn(payload);
        if (payload.data === '\x1b[6n') live.resolve();
    });
    const { view, term } = await sidebar(t, api);
    try {
        assert.equal(await view.handleTerminalRequest({ action: 'query' }), 'first');
        assert.deepEqual(writes, []);
        c.notifyMirrors(terminal, 'onData', '\x1b[6n');
        await live.promise;
        await drain(term);
        assert.deepEqual(writes, ['\x1b[1;6R']);
    } finally {
        view.dispose();
        bridge.exports.disposeAll();
    }
});

test('a background paste waits for the initial IPC replay without opening a tab', async t => {
    const { c, call, terminal, writes, bridge } = await sidebarBridge(t);
    const api = Object.fromEntries(['terminalCreate', 'terminalKill', 'terminalWrite', 'onTerminalData']
        .map(name => [name, (...args) => call(name, ...args)]));
    api.onTerminalData = fn => call('onTerminalData', event => setTimeout(() => fn(event), 30));
    const provider = await sidebar(t, api, 'detached');
    c.appendReplay(terminal, 'ready\x1b[6n\x1b[?2004h');
    const off = call('onTerminalViewRequest', async request => {
        const data = await provider.handleRequest(request);
        await call('terminalViewResponse', { requestId: request.requestId, success: true, data });
    });
    try {
        await c.processToolCallInternal({
            command: 'PasteInteractiveText', terminalId: terminal.id, text: 'a\nb', submit: true,
        });
        assert.deepEqual(writes, ['\x1b[200~a\rb\x1b[201~\r']);
        assert.equal(terminal.sinks.size, 0);
    } finally {
        off();
        bridge.exports.disposeAll();
    }
});

test('sidebar paste goes through xterm, preload, IPC and the executor exactly once', async t => {
    const { c, call, terminal, writes, bridge } = await sidebarBridge(t);
    const api = Object.fromEntries(['terminalCreate', 'terminalKill', 'terminalWrite', 'onTerminalData']
        .map(name => [name, (...args) => call(name, ...args)]));
    const { view } = await sidebar(t, api);
    const off = call('onTerminalViewRequest', async request => {
        const data = await view.handleTerminalRequest(request);
        await call('terminalViewResponse', { requestId: request.requestId, success: true, data });
    });
    try {
        await new Promise(resolve => setImmediate(resolve));
        c.notifyMirrors(terminal, 'onData', '\x1b[?2004h');
        await c.processToolCallInternal({
            command: 'PasteInteractiveText', terminalId: terminal.id, text: 'a\nb', submit: true,
        });
        assert.deepEqual(writes, ['\x1b[200~a\rb\x1b[201~\r']);
        assert.equal(terminal.held, false);
    } finally {
        off();
        view.dispose();
        bridge.exports.disposeAll();
    }
});

test('sidebar resets after queued output and distinguishes cursor reports from manual paste', async t => {
    const { c, terminal, writes } = await fixture(t);
    let onData, onClear;
    const { view, term } = await sidebar(t, {
        terminalCreate: async () => ({ success: true, data: { id: 'v' } }),
        terminalWrite: (id, data, protocol) => ({ success: c.writeSessionInput(data, terminal.id, protocol) }),
        onTerminalData(fn) { onData = fn; },
        onTerminalClear(fn) { onClear = fn; },
    });
    try {
        onData({ id: 'v', data: 'old' });
        onClear({ id: 'v' });
        onData({ id: 'v', data: 'new\x1b[6n' });
        await drain(term);
        assert.equal(term.buffer.active.getLine(0).translateToString(true), 'new');
        assert.match(writes.join(''), /\x1b\[\d+;\d+R/);
        assert.equal(terminal.held, false);
        onData({ id: 'v', data: '\x1b]0;unfinished' });
        onClear({ id: 'v' });
        onData({ id: 'v', data: 'fresh' });
        await drain(term);
        assert.equal(term.buffer.active.getLine(0).translateToString(true), 'fresh');
        term.paste('manual');
        assert.equal(terminal.held, true);
    } finally {
        view.dispose();
    }
});

test('window flags cannot exempt arbitrary text from takeover', async t => {
    const { c, terminal, sender, ipcMain, writes } = await viewer(t);
    const version = vm.runInContext('windowViewVersion', c);
    ipcMain.emit('powershell-input', { sender }, 'manual', terminal.id, version, true);
    assert.deepEqual(writes, ['manual']);
    assert.equal(terminal.held, true);
});

// 通过真实窗口脚本和 xterm 区分历史查询与实时查询，直接检查两个 PTY。
test('window QueryVisible switches screens without answering historical cursor queries', async t => {
    const { c, ui, terminal, other, writes, otherWrites } = await viewer(t);
    c.appendReplay(other, 'last screen\x1b[6n\x1b[5n');
    const result = await c.processToolCallInternal({
        command: 'QueryVisible', terminalTarget: 'window', terminalId: other.id,
    });
    assert.match(result.content[0].text, /last screen/);
    assert.deepEqual(writes, []);
    assert.deepEqual(otherWrites, []);
    c.sendToWindow(other, '\x1b[6n');
    await drain(ui.term);
    assert.deepEqual(otherWrites, ['\x1b[1;12R']);
    assert.equal(other.held, false);
    assert.equal(terminal.held, false);
});

test('queued window replays suppress only historical replies across consecutive switches', async t => {
    const { c, ui, terminal, other, writes, otherWrites } = await viewer(t);
    c.appendReplay(other, 'other\x1b[5n');
    c.appendReplay(terminal, 'original\x1b[6n');
    c.showTerminalInWindow(other);
    c.showTerminalInWindow(terminal);
    c.sendToWindow(terminal, '\x1b[5n');
    await drain(ui.term);
    assert.deepEqual(otherWrites, []);
    assert.deepEqual(writes, ['\x1b[0n']);
});

for (const change of ['close', 'switch']) {
    test('window ownership follows the displayed screen on ' + change, async t => {
        const { c, terminal, other } = await viewer(t);
        const { createTerminalPoolEntries } = await import('../modules/ui-system/side-pane/terminalPoolEntries.js');
        const entries = createTerminalPoolEntries({});
        entries.setTopic({ itemId: 'a', topicId: 'alpha' });
        c.executeSingleCommandInPty = async () => 'done';
        c.formatJobOutput = () => 'done';
        await c.processToolCallInternal({
            command: 'ExecutePowerShell', powershell: 'Get-Location', terminalId: terminal.id, terminalTarget: 'window',
        }, { vcpContext: { callerContext: { agentId: 'a', topicId: 'alpha' } } });
        const list = () => Array.from(c.listTerminalStates());
        const owners = () => list().filter(item => item.inWindow).map(item => item.id);
        entries.apply(list());
        assert.deepEqual(owners(), [terminal.id]);
        assert.equal(entries.recent(), null);
        const off = c.subscribeTerminalPool(() => entries.apply(list()));
        t.after(() => { off(); entries.dispose(); });
        if (change === 'close') c.ensureGuiWindow().emit('closed');
        else await c.processToolCallInternal({
            command: 'QueryVisible', terminalId: other.id, terminalTarget: 'window',
        });
        assert.deepEqual(owners(), change === 'close' ? [] : [other.id]);
        assert.equal(entries.recent()?.id, terminal.id, 'subscribers see the previous terminal become eligible again');
    });
}

test('xterm cursor reports do not take over the window, manual paste does', async t => {
    const { terminal, ui, sender, writes } = await viewer(t);
    sender.send('powershell-data', '\x1b[6n\x1b[5n\x1b[c\x1b[?25$p\x1bP$qm\x1b\\');
    await drain(ui.term);
    assert.match(writes.join(''), /\x1b\[\d+;\d+R/);
    assert.ok(writes.includes('\x1b[0n'));
    assert.ok(writes.includes('\x1b[?1;2c'));
    assert.ok(writes.includes('\x1bP1$r0m\x1b\\'));
    assert.match(writes.join(''), /\x1b\[\?25;\d\$y/);
    assert.equal(terminal.held, false);
    ui.term.paste('x');
    assert.equal(terminal.held, true);
});

test('window transmits actual bracketed paste once, after parsing the queued mode change', async t => {
    const { c, terminal, pool, sender, writes } = await viewer(t);
    pool.setInteractive(terminal, true);
    sender.send('powershell-data', '\x1b[?2004h');
    await c.processToolCallInternal({
        command: 'PasteInteractiveText', terminalId: terminal.id, terminalTarget: 'window', text: 'a\nb',
    });
    assert.deepEqual(writes, ['\x1b[200~a\rb\x1b[201~']);
    assert.equal(terminal.held, false);
});

test('a window paste response cannot follow a switch away and back', async t => {
    const { c, ui, terminal, pool, sender, other, writes } = await viewer(t);
    pool.setInteractive(terminal, true);
    const session = { pty: terminal.pty, interaction: terminal.interaction };
    sender.send('powershell-data', 'before');
    const pending = c.pasteTarget('window', terminal, 'late', session);
    c.showTerminalInWindow(other);
    c.showTerminalInWindow(terminal);
    await assert.rejects(pending, /粘贴/);
    await drain(ui.term);
    assert.deepEqual(writes, []);
});

function openMenu(doc) {
    doc.getElementById('terminal-container').dispatchEvent(new doc.defaultView.MouseEvent('contextmenu'));
    const menu = doc.getElementById('terminal-context-menu');
    assert.equal(menu.hidden, false);
    return menu;
}

test('the context menu belongs to its screen and a fresh menu can interrupt the new terminal', async t => {
    const { c, ui, doc, other, otherWrites, writes } = await viewer(t);
    const oldMenu = openMenu(doc);
    c.showTerminalInWindow(other);
    await drain(ui.term);
    assert.equal(oldMenu.hidden, true);
    openMenu(doc).querySelector('[data-action="interrupt"]').click();
    assert.deepEqual(writes, []);
    assert.deepEqual(otherWrites, ['\x03']);
});

test('a window switch must report undelivered Ctrl+C and never send it to the new terminal', async t => {
    const { c, ui, doc, other, otherWrites, writes } = await viewer(t);
    const menu = openMenu(doc);
    c.showTerminalInWindow(other);
    menu.querySelector('[data-action="interrupt"]').click();
    await drain(ui.term);
    assert.deepEqual(otherWrites, []);
    assert.deepEqual(writes, []);
    assert.match(doc.querySelector('[role=status]')?.textContent || '', /中断.*未发送/);
});

test('the bottom command draft follows its terminal across asynchronous window switches', async t => {
    const { c, ui, doc, terminal, other, otherWrites, writes } = await viewer(t);
    const input = doc.getElementById('command-input');
    input.value = 'draft for t1';
    c.showTerminalInWindow(other);
    await drain(ui.term);
    ui.sendCommand();
    assert.deepEqual(otherWrites, []);
    c.showTerminalInWindow(terminal);
    await drain(ui.term);
    assert.equal(input.value, 'draft for t1');
    assert.match(doc.getElementById('window-title-text').textContent, /终端 t1/);
    ui.sendCommand();
    assert.deepEqual(writes, ['draft for t1\r']);
    assert.equal(input.value, '');
});

test('old input arriving before the renderer learns of a switch gets an explicit rejection', async t => {
    const { c, ui, doc, other, otherWrites, writes, sender } = await viewer(t);
    const send = sender.send;
    const delayed = [];
    sender.send = (channel, ...args) => {
        if (channel === 'powershell-reset') delayed.push(() => send(channel, ...args));
        else send(channel, ...args);
    };
    const input = doc.getElementById('command-input');
    input.value = 'first';
    c.showTerminalInWindow(other);
    ui.interruptCommand();
    assert.match(doc.querySelector('[role=status]')?.textContent || '', /中断.*未发送/);
    ui.sendCommand();
    assert.equal(input.value, 'first');
    assert.match(doc.querySelector('[role=status]').textContent, /输入未发送/);
    delayed.forEach(fn => fn());
    await drain(ui.term);
    assert.deepEqual(writes, []);
    assert.deepEqual(otherWrites, []);
});

test('POSIX window replays the initial screen without writing historical reports to the shell', async t => {
    const { window: win } = new JSDOM('<main></main>', {
        pretendToBeVisual: true, runScripts: 'outside-only', virtualConsole: new VirtualConsole(),
    });
    win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
    win.eval(fs.readFileSync(require.resolve('xterm'), 'utf8'));
    const terminal = new win.Terminal();
    terminal.open(win.document.querySelector('main'));
    t.after(() => { terminal.dispose(); win.close(); });
    const writes = [];
    const ipcMain = new EventEmitter();
    const ipcRenderer = new EventEmitter();
    const sender = new EventEmitter();
    sender.send = (event, ...args) => ipcRenderer.emit(event, {}, ...args);
    ipcRenderer.send = (event, ...args) => ipcMain.emit(event, { sender }, ...args);
    const impl = read('../PTYShellExecutor/PTYShellExecutor.impl.js');
    const c = vm.createContext({
        ipcMain, path, __dirname: '.', guiWindow: null, shellThemeBridge: { sendSnapshot() {} },
        ptyProcess: { write: data => writes.push(data) }, replayBuffer: 'saved\x1b[6n',
        BrowserWindow: class extends EventEmitter {
            constructor() { super(); this.webContents = sender; }
            isDestroyed() { return false; }
            loadFile() {}
        },
    });
    vm.runInContext(impl.slice(impl.indexOf('if (ipcMain) {'), impl.indexOf('function openGuiTerminal(')), c);
    c.ensureGuiWindow();
    const contextBridge = { exposeInMainWorld(name, api) { win[name] = api; } };
    vm.runInNewContext(read('../PTYShellExecutor/gui/preload.js'), {
        require: () => ({ contextBridge, ipcRenderer }), process: { argv: [] },
    });
    const script = read('../PTYShellExecutor/gui/ShellViewer.js');
    const source = script.slice(script.indexOf('function setupTerminalEvents('), script.indexOf('function setupUIEvents('));
    vm.runInNewContext(source + '\nsetupTerminalEvents(); setupIPCEvents();', {
        terminal, window: win, addDebugLog() {}, updateConnectionStatus() {},
    });
    sender.emit('did-finish-load');
    win.shellAPI.notifyReady();
    await drain(terminal);
    assert.equal(terminal.buffer.active.getLine(0).translateToString(true), 'saved');
    assert.deepEqual(writes, []);
    sender.send('shell-data', '\x1b[6n');
    await drain(terminal);
    terminal.paste('x');
    assert.deepEqual(writes, ['\x1b[1;6R', 'x']);
});

test('ShellViewer cancels an unfinished title before the new shell writes', async t => {
    const { window: win } = new JSDOM('', { runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    win.eval(fs.readFileSync(require.resolve('xterm'), 'utf8'));
    const terminal = new win.Terminal();
    t.after(() => { terminal.dispose(); win.close(); });
    const api = {
        onData(fn) { this.data = fn; },
        onClear(fn) { this.clear = fn; },
        onStatus() {}, onThemeState() {},
    };
    const script = read('../PTYShellExecutor/gui/ShellViewer.js');
    const source = script.slice(script.indexOf('function handleShellData('), script.indexOf('function setupUIEvents('));
    vm.runInNewContext(source + '\nsetupIPCEvents();', { terminal, window: { shellAPI: api }, addDebugLog() {} });
    api.data('\x1b]0;unfinished');
    api.clear();
    api.data('new');
    await drain(terminal);
    assert.equal(terminal.buffer.active.getLine(0).translateToString(true), 'new');
});

test('Linux restart discards output already queued inside the real headless xterm', async t => {
    const { Terminal } = require('@xterm/headless');
    const impl = read('../PTYShellExecutor/PTYShellExecutor.impl.js');
    const c = vm.createContext({
        path, Terminal, lastKnownSize: { cols: 80, rows: 24 }, headlessTerminal: null, guiWindow: null,
        ptyProcess: null, pendingCommandCleanup: null, process: { env: {} }, withPagerDisabledEnv: env => env,
        notifyMirrors() {}, appendReplay() {}, clearReplay() {}, killProcessGroup() {}, detectShell: () => 'bash',
        pty: { spawn: () => ({ kill() {}, onExit() {}, onData(fn) { this.data = fn; } }) },
    });
    for (const name of ['ensureHeadlessTerminal', 'dispatchPtyData', 'createNewPtySession', 'queryVisibleLines']) {
        const start = impl.indexOf('function ' + name + '(');
        vm.runInContext((name === 'queryVisibleLines' ? 'async ' : '') +
            impl.slice(start, impl.indexOf('\n}', start) + 2), c);
    }
    t.after(() => c.headlessTerminal?.dispose());
    c.createNewPtySession().data('old');
    c.createNewPtySession().data('new');
    const immediate = c.queryVisibleLines();
    await drain(c.headlessTerminal);
    assert.equal(await c.queryVisibleLines(), 'new');
    assert.equal(await immediate, 'new');
    for (const unfinished of ['\x1b]0;old', '\x1b[38;5;', '\x1bP$qpartial']) {
        c.ptyProcess.data(unfinished);
        c.createNewPtySession().data('fresh');
        assert.equal(await c.queryVisibleLines(), 'fresh', JSON.stringify(unfinished));
    }
});

test('an agent terminal whose startup readiness probe times out kills the hung PTY and self-heals on the next call', async t => {
    const { c, pool, terminal } = await fixture(t, 1);
    terminal.pty = null;
    terminal.size = { cols: 24, rows: 6 };
    c.requestSidebar = async () => ({});
    c.executeSingleCommandInPty = async (_term, cmd) => `[execution=completed]\n${cmd}`;
    c.setTimeout = (fn, ms, ...rest) => setTimeout(fn, ms === 15000 ? 25 : ms, ...rest);

    const spawned = [];
    let attempt = 0;
    c.resolveShell = () => ({ shell: 'bash', args: [] });
    c.loadPty = () => ({
        spawn: (_shell, _args, opts) => {
            const currentAttempt = ++attempt;
            const instance = {
                opts,
                killed: false,
                resizes: [],
                kill() { this.killed = true; },
                resize(cols, rows) { this.resizes.push([cols, rows]); },
                onData(fn) { this.data = fn; },
                onExit(fn) { this.exit = fn; },
                write(text) {
                    if (currentAttempt === 1) return;
                    const marker = text.match(/'(__VCP_PTY_[^']*)''([^']+)'/);
                    if (marker) this.data(marker[1] + marker[2]);
                },
            };
            spawned.push(instance);
            return instance;
        },
    });

    await assert.rejects(
        c.processToolCallInternal({ command: 'ExecutePowerShell', powershell: 'echo first' }),
        /\[终端 t1\] PowerShell did not complete its startup readiness probe within 15 seconds\./
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].killed, true, 'the uninitialized PTY is terminated on probe timeout');
    assert.equal(terminal.pty, null, 'the failed PTY reference is cleared so the slot is not poisoned');
    assert.equal(pool.isFree(terminal), true, 'the cleaned terminal slot returns to the pool');

    const recovered = await c.processToolCallInternal({ command: 'ExecutePowerShell', powershell: 'echo recovered' });
    assert.equal(spawned.length, 2, 'the next call spawns a fresh PTY on the same t1 slot');
    assert.deepEqual([spawned[1].opts.cols, spawned[1].opts.rows], [40, 10], 'handshake uses >=40x10 safe geometry');
    assert.deepEqual(spawned[1].resizes, [[24, 6]], 'narrow view size is applied after startup handshake finishes');
    assert.match(recovered.content[0].text, /终端 t1[\s\S]*echo recovered/);
});
