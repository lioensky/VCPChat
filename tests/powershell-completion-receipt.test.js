'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildCaptureWrapper, parseCaptureReceipt } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/commandCapture');
const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
const start = source.indexOf('function executeSingleCommandInPty(');
const code = source.slice(start, source.indexOf('\n}', start) + 2);
// 保留真实的手动输入保护，只有投递到 PSReadLine 这一步用替身。
const guardStart = source.indexOf('function checkHandoff(');
const guard = source.slice(guardStart, source.indexOf('\n}', guardStart) + 2);

function fixture() {
    const files = new Map(), intervals = new Set(), timeouts = new Set(), states = [], writes = [];
    const run = { status: 'running', raw: '' };
    const context = vm.createContext({
        fs: {
            writeFileSync: (p, text) => files.set(p, text),
            readFileSync: p => files.get(p),
            existsSync: p => files.has(p),
            unlinkSync: p => files.delete(p)
        },
        path: path.posix, os: { tmpdir: () => '/tmp' },
        crypto: { randomUUID: () => 'test-id' },
        setTimeout(fn) { timeouts.add(fn); return fn; },
        clearTimeout: fn => timeouts.delete(fn),
        setInterval(fn) { intervals.add(fn); return fn; },
        clearInterval: fn => intervals.delete(fn),
        beginCommandRun: () => run,
        appendCommandRunOutput: (_, text) => { run.raw += text; },
        finishCommandRun: (_, state, receipt) => { run.status = state; states.push({ state, receipt }); },
        buildCaptureWrapper, parseCaptureReceipt, console
    });
    vm.runInContext(guard + '\n' + code, context);
    // 终端池——每个终端自己的 PTY、中止器和未决清理挂在终端记录上
    const terminal = { id: 't1', pty: { write: text => writes.push(text) }, activeAbort: null, pendingCleanup: null };
    terminal.editor = {
        submit: async text => { writes.push({ request: text }); },
        cancel: () => false,
    };
    const promise = context.executeSingleCommandInPty(terminal, 'echo hello');
    return {
        promise, files, intervals, timeouts, states, writes, context, run, terminal,
        output(text) { files.set('/tmp/vcp-capture-test-id.log', text); },
        receipt(overrides = {}) {
            files.set('/tmp/vcp-capture-test-id.json', JSON.stringify({
                version: 1, runId: 'test-id', executionState: 'completed',
                errorCount: 0, terminatingError: false, nativeExitCode: null,
                durationMs: 10, truncated: false, ...overrides
            }));
        },
        tick() { for (const fn of [...intervals]) fn(); },
        expire() { for (const fn of [...timeouts]) fn(); }
    };
}

test('completion uses bottom-level output, preserves tabs and blanks, and cleans files', async () => {
    const h = fixture();
    h.output('\nA\tB\n\n{"long":"' + 'x'.repeat(1000) + '"}\n');
    h.receipt(); h.tick();
    const result = await h.promise;
    assert.ok(result.includes('\nA\tB\n\n'));
    assert.match(result, /output=complete/);
    assert.equal(h.files.size, 0);
    assert.equal(h.intervals.size, 0);
    assert.equal(h.timeouts.size, 0);
    assert.equal(h.states.at(-1).state, 'completed');
    assert.deepEqual(h.writes, [{ request: "& '/tmp/vcp-capture-test-id-wrapper.ps1'" }]);
});

// 同步等待多久、超时转后台由调用方（job）决定，采集本身没有超时，只认回执
test('capture has no timeout of its own and completes on a late receipt', async () => {
    const h = fixture();
    assert.equal(h.timeouts.size, 0);
    h.tick();
    assert.equal(h.run.status, 'running');
    h.output('late output'); h.receipt(); h.tick();
    assert.match(await h.promise, /late output/);
    assert.equal(h.states.at(-1).state, 'completed');
    assert.equal(h.files.size, 0);
    assert.equal(h.terminal.pendingCleanup, null);
});

test('interrupt is a request, the capture still ends on the receipt', async () => {
    const h = fixture();
    assert.equal(h.terminal.activeAbort(), true);
    assert.equal(h.writes.at(-1), '\x03');
    assert.equal(h.run.status, 'cancelling');
    assert.ok(h.terminal.pendingCleanup, 'the terminal stays occupied until the receipt');
    h.receipt(); h.tick();
    assert.match(await h.promise, /execution=cancelled/);
    assert.equal(h.states.at(-1).state, 'cancelled');
    assert.equal(h.terminal.activeAbort, null);
});

test('foreign receipt never releases the lease; session abandonment cleans it', async () => {
    const h = fixture();
    const rejected = assert.rejects(h.promise, error => error.code === 'CAPTURE_BROKEN' && /采集失败/.test(error.message));
    h.receipt({ runId: 'foreign' }); h.tick(); await rejected;
    assert.ok(h.terminal.pendingCleanup, 'a broken receipt keeps the terminal occupied');
    assert.equal(h.intervals.size, 1);
    h.terminal.pendingCleanup();
    assert.equal(h.files.size, 0);
    assert.equal(h.intervals.size, 0);
});
test('run store notifies detached state without declaring completion', () => {
    // 只测记录状态，不让脱敏器间接读取插件配置。
    const root = path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor');
    const sandbox = {
        module: {}, require(id) {
            if (id === './secretRedactor') return { redactSecrets: text => text };
            assert.equal(id, './terminalOutputSanitizer');
            return require(path.join(root, id));
        },
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'commandRunStore.js'), 'utf8'), sandbox);
    const store = sandbox.module.exports;
    const run = store.beginCommandRun('capture-state-test', { outputSource: 'capture' });
    const events = [];
    const unsubscribe = store.subscribeCommandRuns(summary => events.push(summary));
    try {
        store.appendCommandRunOutput(run, '\nA\tB\r\n');
        store.finishCommandRun(run, 'running_detached');
        assert.equal(events.at(-1).status, 'running_detached');
        assert.equal(events.at(-1).endedAt, null);
        store.finishCommandRun(run, 'completed', { truncated: false });
        assert.ok(events.at(-1).endedAt !== null);
        assert.equal(store.getCommandRun(run.id).output, '\nA\tB\n');
    } finally { unsubscribe(); }
});

test('interactive preparation rejects unresolved execution and rolls back failed view setup', async () => {
    const begin = source.indexOf('async function ensureInteractiveTerminal(');
    const snippet = source.slice(begin, source.indexOf('\n}', begin) + 2);
    // 按终端检查占用；交互标志经终端池设置
    const pool = {
        setInteractive(terminal, value) { terminal.interactive = Boolean(value); },
        resetTerminal(terminal) { terminal.broken = false; terminal.lease = null; }
    };
    const context = vm.createContext({
        getPool: () => pool,
        prepareTerminalView: async () => { throw new Error('view unavailable'); },
        createNewPtySession() {}, waitForPtyReady: async () => {}
    });
    vm.runInContext(guard + '\n' + snippet, context);
    const terminal = { id: 't1', lease: {}, broken: false, queue: [], interactive: false, pty: {} };
    await assert.rejects(context.ensureInteractiveTerminal(terminal), /占用/);
    terminal.lease = null;
    terminal.broken = true;
    await assert.rejects(context.ensureInteractiveTerminal(terminal), /占用/);
    terminal.broken = false;
    await assert.rejects(context.ensureInteractiveTerminal(terminal), /view unavailable/);
    assert.equal(terminal.interactive, false);
});
