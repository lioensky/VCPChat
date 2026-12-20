const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CommandOutputParser } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/command-output-parser');

const start = '__VCP_COMMAND_START_test__';
const end = '__VCP_COMMAND_END_test__';

test('every two-chunk split preserves output and detects completion', () => {
    const stream = 'old echo\r\n' + start + '\r\nhello 中文\r\n' + end;
    for (let split = 0; split <= stream.length; split++) {
        const parser = new CommandOutputParser(start, end);
        const results = [parser.push(stream.slice(0, split)), parser.push(stream.slice(split))];
        assert.equal(results.map(r => r.output).join(''), '\r\nhello 中文\r\n');
        assert.equal(parser.done, true, `split ${split}`);
    }
});

test('single-character chunks and same-chunk trailing prompt', () => {
    const parser = new CommandOutputParser(start, end);
    let output = '';
    for (const char of start + 'body' + end.slice(0, -1)) {
        output += parser.push(char).output;
    }
    const result = parser.push(end.slice(-1) + '\r\nPS> ');
    output += result.output;
    assert.equal(output, 'body');
    assert.equal(result.done, true);
    assert.equal(result.trailing, '\r\nPS> ');
});

test('multi-megabyte output is intact while parser retains only bounded lookbehind', () => {
    const parser = new CommandOutputParser(start, end);
    parser.push(start);
    const body = 'x'.repeat(2 * 1024 * 1024);
    const outputs = [];
    for (let i = 0; i < body.length; i += 4093) {
        outputs.push(parser.push(body.slice(i, i + 4093)).output);
        assert.ok(parser.pending.length < end.length);
    }
    outputs.push(parser.push(end.slice(0, 8)).output);
    const result = parser.push(end.slice(8));
    outputs.push(result.output);
    assert.equal(result.done, true);
    assert.equal(outputs.join(''), body);
});

test('short output is handed over right away while the command is still running', () => {
    const parser = new CommandOutputParser(start, end);
    parser.push(start);
    assert.equal(parser.push('step 1\r\n').output, 'step 1\r\n');
    // only a tail that could begin the end marker is held back
    assert.equal(parser.push('step 2\r\n__VCP').output, 'step 2\r\n');
    const result = parser.push('_COMMAND_END_test__');
    assert.equal(result.output, '');
    assert.equal(result.done, true);
});

test('GUI IPC failure does not escape the PTY dispatcher', () => {
    const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
    // 每个终端各自投影，独立窗口只收它正在显示的终端（sendToWindow）
    const pick = name => {
        const begin = source.indexOf(`function ${name}(`);
        return source.slice(begin, source.indexOf('\n}', begin) + 2);
    };
    let warnings = 0;
    const mirrored = [];
    const context = {
        guiWindow: {
            isDestroyed: () => false,
            webContents: {
                isDestroyed: () => false,
                send: () => { throw new Error('renderer gone'); }
            }
        },
        console: { warn: () => { warnings++; } },
        windowTerminalId: 'user',
        emitMirrorData: (_terminal, data) => { mirrored.push(data); }
    };
    vm.createContext(context);
    vm.runInContext(pick('dispatchPtyData') + '\n' + pick('sendToWindow'), context);
    assert.doesNotThrow(() => context.dispatchPtyData({ id: 'user', startupPending: false }, 'output'));
    assert.equal(warnings, 1);
    assert.deepEqual(mirrored, ['output'], 'the side-pane mirror still receives output when the GUI window fails');
});
test('the startup handshake is held back from the side-pane mirror until PowerShell is ready', () => {
    const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
    const pick = (name) => {
        const begin = source.indexOf(`function ${name}(`);
        return source.slice(begin, source.indexOf('\n}', begin) + 2);
    };
    const notified = [];
    // 握手状态、回放和输入暂存挂在终端记录上（每个池内终端各一份）
    const context = { guiWindow: null, console, notifyMirrors: (_terminal, method, data) => notified.push([method, data]) };
    vm.createContext(context);
    vm.runInContext([
        'const MIRROR_REPLAY_LIMIT = 1024;',
        "var windowTerminalId = 'user';",
        'var written = [];',
        "var terminal = { id: 't1', replay: { chunks: [], head: 0, length: 0 }, startupPending: true, startupHeld: '',",
        "    startupInput: '', pty: { write: data => written.push(data) } };",
        'var getPool = () => ({ touch() {}, setHeld() {} });',
        pick('appendReplay'),
        pick('readReplay'),
        pick('emitMirrorData'),
        pick('sendToWindow'),
        pick('releaseMirrorStartup'),
        pick('dispatchPtyData'),
        pick('isTerminalReport'),
        pick('writeTerminalInput'),
        'this.release = text => releaseMirrorStartup(terminal, text); this.getReplay = () => readReplay(terminal);',
        'this.write = data => writeTerminalInput(terminal, data); this.written = written;',
        'this.dispatch = data => dispatchPtyData(terminal, data);'
    ].join('\n'), context);
    context.dispatch("[Console]::OutputEncoding = ...; Write-Host $__vcpReady\r\n__VCP_PTY_READY_x__\r\n");
    assert.deepEqual(notified, [], 'nothing reaches the side pane during startup');
    assert.equal(context.write('ls\r'), true);
    assert.deepEqual([...context.written], [], 'input typed during the handshake is held');
    context.release('PS C:\\> ');
    assert.deepEqual([...context.written], ['ls\r'], 'held input reaches the shell after the release');
    context.dispatch('dir\r\n');
    assert.deepEqual(notified.map(([, data]) => data), ['PS C:\\> ', 'dir\r\n']);
    assert.equal(context.getReplay(), 'PS C:\\> dir\r\n');
    context.write('x');
    assert.deepEqual([...context.written], ['ls\r', 'x'], 'after startup input goes straight through');
});
function loadReplayBuffer(limit) {
    const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
    const pick = name => {
        const begin = source.indexOf(`function ${name}(`);
        return source.slice(begin, source.indexOf('\n}', begin) + 2);
    };
    const context = {};
    vm.createContext(context);
    vm.runInContext([
        `const MIRROR_REPLAY_LIMIT = ${limit};`,
        // 回放缓存按终端分开
        'var terminal = { replay: { chunks: [], head: 0, length: 0 } };',
        pick('appendReplay'), pick('readReplay'), pick('clearReplay'),
        'this.append = data => appendReplay(terminal, data); this.read = () => readReplay(terminal);',
        'this.clear = () => clearReplay(terminal);'
    ].join('\n'), context);
    return context;
}

test('the mirror replay keeps the latest output from a line start and forgets it on clear', () => {
    const replay = loadReplayBuffer(64);
    for (let i = 0; i < 40; i++) replay.append(`line ${String(i).padStart(2, '0')}\r\n`);
    const text = replay.read();
    assert.ok(text.length <= 64);
    assert.ok(text.startsWith('line '), 'replay starts at a line, not in the middle of one');
    assert.ok(text.endsWith('line 39\r\n'));
    replay.clear();
    assert.equal(replay.read(), '');
});

test('appending to a full mirror replay does not rescan the retained window on every chunk', () => {
    // 容量放大 64 倍，喂同样多的输出，耗时不能跟着放大
    const chunk = 'x'.repeat(63) + '\n';
    const feed = limit => {
        const replay = loadReplayBuffer(limit);
        const started = process.hrtime.bigint();
        for (let i = 0; i < 16384; i++) replay.append(chunk);
        replay.read();
        return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const median = limit => [feed(limit), feed(limit), feed(limit)].sort((a, b) => a - b)[1];
    const small = median(8 * 1024);
    const large = median(512 * 1024);
    assert.ok(large <= small * 4 + 25, `small window ${small.toFixed(1)}ms, large window ${large.toFixed(1)}ms`);
});

test('a PTY resize tells the mirror views the new size, once per change', () => {
    const source = fs.readFileSync(path.join(__dirname, '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
    const begin = source.indexOf('function applyPtyResize(');
    const finish = source.indexOf('\n}', begin) + 2;
    const notices = [];
    const resized = [];
    // 尺寸按终端分开
    const terminal = { size: { cols: 120, rows: 30 }, pty: { resize: (cols, rows) => resized.push([cols, rows]) } };
    const context = {
        defaultSize: null,
        windowTerminal: () => terminal,
        notifyMirrors: (_terminal, method, ...args) => notices.push([method, ...args]),
        console,
    };
    vm.createContext(context);
    vm.runInContext(source.slice(begin, finish), context);
    context.applyPtyResize(45, 20, terminal);
    context.applyPtyResize(45, 20, terminal);
    context.applyPtyResize('bad', 0, terminal);
    context.applyPtyResize(2, 37, terminal);
    context.applyPtyResize(19, 24, terminal);
    context.applyPtyResize(80, 1, terminal);
    assert.deepEqual(resized, [[45, 20]], 'unchanged, invalid and collapsed 2-column requests must not resize the native PTY');
    assert.deepEqual(notices, [['onResize', 45, 20]]);
    assert.deepEqual({ ...context.defaultSize }, { cols: 45, rows: 20 }, 'collapsed dimensions must not pollute defaultSize');
});
