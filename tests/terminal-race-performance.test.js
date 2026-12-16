'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname,
    '../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js'), 'utf8');
// 终端池——尺寸、PTY 挂在各自的终端记录上
function resizeFixture(pty = true) {
    const calls = [], notices = [];
    const terminal = { size: { cols: 80, rows: 24 }, pty: pty ? { resize: (...args) => calls.push(args) } : null };
    const context = vm.createContext({
        defaultSize: null, terminal, windowTerminal: () => terminal,
        notifyMirrors: (_terminal, ...args) => notices.push(args), console
    });
    const fn = source.match(/function applyPtyResize\(cols, rows, terminal = windowTerminal\(\)\) \{[\s\S]*?\n\}/);
    assert.ok(fn);
    vm.runInContext(fn[0], context);
    return { context, calls, notices };
}
test('same-size and invalid resize requests never reach native PTY', () => {
    const { context: c, calls, notices } = resizeFixture();
    for (let i = 0; i < 100; i++) c.applyPtyResize(80, 24);
    for (const size of [[0,24],[-1,24],[80,NaN],[Infinity,24],[80,1.5]]) c.applyPtyResize(...size);
    assert.equal(calls.length, 0);
    assert.equal(notices.length, 0);
    c.applyPtyResize('120', '40');
    c.applyPtyResize(120, 40);
    assert.deepEqual(calls, [[120, 40]]);
    assert.deepEqual(notices, [['onResize', 120, 40]]);
});
test('resize before spawn preserves initial geometry without requiring PTY', () => {
    const { context: c, notices } = resizeFixture(false);
    c.applyPtyResize(100, 30);
    assert.equal(c.terminal.size.cols, 100);
    assert.equal(c.terminal.size.rows, 30);
    assert.deepEqual({ ...c.defaultSize }, { cols: 100, rows: 30 }, 'new terminals start at the latest view size');
    assert.equal(notices.length, 1);
});
test('old PTY output cannot touch replacement projection or dispatch after restart/exit', () => {
    // 监听器挂在终端记录上（terminal.dataListener），只认这个终端当前的 PTY
    const old = {}, next = {}, delivered = [];
    let projected = 0;
    const terminal = {
        pty: old,
        projection: { push(data) { projected++; return `projected:${data}`; } },
    };
    const c = vm.createContext({
        currentPtyProcess: old, terminal,
        dispatchPtyData: (_terminal, data) => delivered.push(data)
    });
    const listener = source.match(/terminal\.dataListener = \(data\) => \{[\s\S]*?\n    \};/);
    assert.ok(listener);
    vm.runInContext(listener[0], c);
    terminal.dataListener('current');
    terminal.pty = next;
    terminal.dataListener('late-old');
    terminal.pty = null;
    terminal.dataListener('after-exit');
    assert.equal(projected, 1);
    assert.deepEqual(delivered, ['projected:current']);
    terminal.pty = old;
    terminal.projection = null;
    terminal.dataListener('raw-current');
    assert.deepEqual(delivered, ['projected:current', 'raw-current']);
});
