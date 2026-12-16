import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import headless from '@xterm/headless';
import { readPrompt, runLabel, mountPromptLine } from '../modules/ui-system/side-pane/terminalPromptLine.js';
import { mountSearchHighlights, searchTerms } from '../modules/ui-system/side-pane/terminalSearchHighlights.js';
import { getCommandRunsSource } from '../modules/ui-system/sources/terminal-command-runs.js';

const write = (term, data) => new Promise(resolve => term.write(data, resolve));
const receipt = { durationMs: 128, nativeExitCode: null, errorCount: 0, terminatingError: false };

test('Agent receipt: completed is not necessarily successful', () => {
    const result = extra => runLabel({ status: 'completed', receipt: { ...receipt, ...extra } })[0];
    assert.equal(result({}), '✓ 128ms');
    assert.match(result({ nativeExitCode: 2 }), /^✗ 2/);
    assert.match(result({ errorCount: 1 }), /^✗/);
    assert.match(result({ terminatingError: true, durationMs: 2150 }), /✗.*2\.1s/);
    assert.equal(runLabel({ status: 'completed' }), null);
    assert.equal(runLabel({ status: 'running' })[0], '◷');
    assert.deepEqual(searchTerms(`rg -n 'get|set' file`), ['get', 'set']);
    assert.deepEqual(searchTerms(`rg -n '(foo+)+' file`), []);
});

test('wrapped PowerShell folder, receipt updates, exact Git root, stale requests, alternate screen and cleanup', async t => {
    const term = new headless.Terminal({ cols: 12, rows: 10, allowProposedApi: true });
    const dom = new JSDOM('<div id="screen"></div>');
    const screen = dom.window.document.querySelector('#screen');
    let emit, resolveGit, calls = 0;
    const api = {
        terminalListCommandRuns: async () => ({ success: true, data: [] }),
        onTerminalCommandRunChanged(fn) { emit = fn; return () => { emit = null; }; },
        gitChangeSummary(id) {
            calls++;
            assert.equal(id, 'repo');
            return new Promise(resolve => { resolveGit = resolve; });
        }
    };
    getCommandRunsSource(api, { graceMs: 0 });
    await write(term, 'PS D:\\test\\my repo> ');
    assert.equal(readPrompt(term), 'D:\\test\\my repo');
    const ui = mountPromptLine({ term, api, screen, session: {}, workspaces: [{ id: 'repo', path: 'd:/TEST/my repo/' }] });
    t.after(() => { ui.dispose(); term.dispose(); dom.window.close(); });
    ui.refresh();
    const bar = screen.previousElementSibling;
    await new Promise(r => setTimeout(r, 420));
    assert.equal(calls, 1);
    await write(term, 'cd child\r\nPS D:\\test\\my repo\\child> ');
    resolveGit({ success: true, data: { branch: { head: 'stale' } } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(bar.textContent, 'child');
    emit({ id: 'a', status: 'completed', endedAt: Date.now(), receipt });
    await new Promise(r => setTimeout(r, 20));
    assert.match(bar.textContent, /AI ✓ 128ms/);
    await write(term, '\x1b[?1049h');
    assert.equal(readPrompt(term), null);
    assert.equal(bar.style.visibility, 'hidden');
    ui.reset();
    assert.doesNotMatch(bar.textContent, /AI /);
    ui.dispose();
    assert.equal(screen.previousElementSibling, null);
});

test('with several terminals, a tab shows only its own terminal\'s receipts', async t => {
    const term = new headless.Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    const dom = new JSDOM('<div id="screen"></div>');
    const screen = dom.window.document.querySelector('#screen');
    let emit;
    const api = {
        terminalListCommandRuns: async () => ({ success: true, data: [] }),
        onTerminalCommandRunChanged(fn) { emit = fn; return () => { emit = null; }; },
    };
    getCommandRunsSource(api, { graceMs: 0 });
    await write(term, 'PS D:\\x> ');
    const ui = mountPromptLine({ term, api, screen, session: { terminalId: 't1' }, workspaces: [] });
    t.after(() => { ui.dispose(); term.dispose(); dom.window.close(); });
    const bar = screen.previousElementSibling;
    emit({ id: 'u', terminalId: 'user', status: 'completed', endedAt: Date.now(), receipt });
    await new Promise(r => setTimeout(r, 20));
    assert.doesNotMatch(bar.textContent, /AI /);
    emit({ id: 'b', terminalId: 't2', status: 'completed', endedAt: Date.now() + 1, receipt });
    emit({ id: 'a', terminalId: 't1', status: 'completed', endedAt: Date.now() + 2, receipt: { ...receipt, durationMs: 77 } });
    await new Promise(r => setTimeout(r, 20));
    assert.match(bar.textContent, /AI ✓ 77ms/);
});

test('visible decorations track CJK cell offsets and cannot change terminal text', async t => {
    const term = new headless.Terminal({ cols: 16, rows: 10, allowProposedApi: true });
    await write(term, `PS D:\\repo> rg -n 'word' x\r\n12:中文abcdefgword`);
    const text = () => Array.from({ length: 4 }, (_, i) => term.buffer.active.getLine(i).translateToString(true)).join('');
    const before = text();
    const painted = [];
    let frame;
    globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
    t.after(() => { delete globalThis.requestAnimationFrame; term.dispose(); });
    term.registerDecoration = opts => { painted.push(opts); return {}; };
    const off = mountSearchHighlights(term);
    frame();
    assert.deepEqual(painted.slice(-2).map(d => [d.marker.line, d.x, d.width]), [[2, 14, 2], [3, 0, 2]]);
    off();
    assert.ok(painted.every(d => d.marker.isDisposed));
    assert.equal(text(), before);
});

test('reuse highlights when scrollback trims above the reading position', async t => {
    const term = new headless.Terminal({ cols: 52, rows: 5, scrollback: 10, allowProposedApi: true });
    let draw;
    globalThis.requestAnimationFrame = fn => { draw = fn; return 1; };
    t.after(() => { delete globalThis.requestAnimationFrame; term.dispose(); });
    const added = [];
    term.registerDecoration = ({ marker }) => { added.push(marker); return {}; };
    await write(term, 'pad\r\n'.repeat(6) + "PS D:\\repo> rg -n 'word' src\r\n" + '1: word\r\n'.repeat(8));
    term.scrollLines(-4);
    const stop = mountSearchHighlights(term);
    draw();
    const initial = added.length;
    assert.ok(initial >= 8);
    await write(term, 'new\r\n');
    draw();
    assert.equal(added.length, initial);
    assert.ok(added.every(marker => !marker.isDisposed));
    term.scrollToBottom();
    draw();
    assert.ok(added[0].isDisposed);
    stop();
    assert.ok(added.every(marker => marker.isDisposed));
});

test('search highlights cover Windows paths, unquoted patterns and other search commands', async t => {
    const cases = [
        ["rg -n 'foo' D:\\x\\src", 'D:\\x\\src\\a.js:12:  const foo = 1'],
        ['rg -n foo src', 'src\\a.js:12:  const foo = 1'],
        ["Select-String -Pattern 'foo' src\\a.js", 'src\\a.js:12:  const foo = 1'],
        ['git grep -n foo', 'src/a.js:12:  const foo = 1'],
    ];
    for (const [command, output] of cases) {
        const term = new headless.Terminal({ cols: 80, rows: 10, allowProposedApi: true });
        let frame;
        globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
        t.after(() => { delete globalThis.requestAnimationFrame; });
        const painted = [];
        term.registerDecoration = opts => { painted.push(opts); return {}; };
        await write(term, `PS D:\\x> ${command}\r\n${output}\r\nPS D:\\x> `);
        const theme = { brightBlack: '#111111', brightGreen: '#22ff22' };
        const stop = mountSearchHighlights(term, { getColors: () => theme });
        frame();
        const onResult = painted.filter(d => d.marker.line === 1);
        const hit = output.indexOf('foo');
        assert.ok(onResult.some(d => d.x === hit && d.width === 3 && d.foregroundColor === '#22ff22'), `${command}: the match is highlighted in the scheme's colour`);
        stop();
        term.dispose();
    }
    assert.deepEqual(searchTerms("cd x; rg 'q|r' src | Select-Object -First 3"), ['q', 'r']);
    assert.deepEqual(searchTerms("rg -n -g '*.js' 'foo' src"), ['foo']);
    assert.deepEqual(searchTerms('rg -n foo.*bar src'), [], 'regex patterns are never used');
});
