// 新标签页里的 Agent 终端行跟着终端池走：新建的出现，回收的消失，用户终端不重复列出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalPoolEntries } from '../modules/ui-system/side-pane/terminalPoolEntries.js';
import { JSDOM } from 'jsdom';
import { createSidePaneLauncher } from '../modules/ui-system/side-pane/side-pane-launcher.js';

function fixture(initial) {
    const registered = new Map();
    const opened = [];
    let push = null;
    let listCalls = 0;
    const chatAPI = {
        terminalList: async () => { listCalls += 1; return { success: true, data: initial }; },
        onTerminalPoolChanged: (listener) => { push = listener; return () => { push = null; }; },
    };
    const owner = createTerminalPoolEntries({
        chatAPI,
        registerEntry: (entry) => { registered.set(entry.id, entry); return () => registered.delete(entry.id); },
        openTerminal: id => opened.push(id),
    });
    return { owner, registered, opened, push: list => push?.(list), listCalls: () => listCalls, subscribed: () => Boolean(push) };
}

test('nothing is listed or loaded until a terminal is first used', () => {
    const { registered, listCalls, subscribed } = fixture([{ id: 't1', kind: 'agent' }]);
    assert.equal(registered.size, 0);
    assert.equal(listCalls(), 0);
    assert.equal(subscribed(), false);
});

test('agent terminals get one entry each, in number order, and open their own tab', async () => {
    const f = fixture([{ id: 'user', kind: 'user' }, { id: 't10', kind: 'agent' }, { id: 't2', kind: 'agent' }]);
    await f.owner.ensureWatching();
    await f.owner.ensureWatching();
    assert.equal(f.listCalls(), 1);
    assert.deepEqual([...f.registered.values()].map(e => [e.id, e.label]), [['terminal:t2', '终端 t2'], ['terminal:t10', '终端 t10']]);
    f.registered.get('terminal:t10').open();
    assert.deepEqual(f.opened, ['t10']);
});

test('pushed lists add new terminals and drop reclaimed ones; dispose removes all', async () => {
    const f = fixture([{ id: 't1', kind: 'agent' }]);
    await f.owner.ensureWatching();
    f.push([{ id: 't1' }, { id: 't3' }]);
    assert.deepEqual([...f.registered.keys()].sort(), ['terminal:t1', 'terminal:t3']);
    f.push([{ id: 't3' }, { id: 'bogus' }]);
    assert.deepEqual([...f.registered.keys()], ['terminal:t3']);
    f.owner.dispose();
    assert.equal(f.registered.size, 0);
    assert.equal(f.subscribed(), false);
});

// 首次响应和列表推送可能交错。
test('a late initial list cannot undo a creation or revive a reclaimed terminal', async () => {
    const f = fixture([{ id: 't1' }]);
    const initial = f.owner.ensureWatching();
    f.push([{ id: 't2' }]);
    await initial;
    assert.deepEqual([...f.registered.keys()], ['terminal:t2']);
    f.owner.dispose();
});

test('a failed first list is retried on the next use', async () => {
    let calls = 0;
    const registered = new Map();
    const owner = createTerminalPoolEntries({
        chatAPI: {
            terminalList: async () => (++calls === 1 ? { success: false, error: 'not ready' } : { success: true, data: [{ id: 't1' }] }),
            onTerminalPoolChanged: () => () => {},
        },
        registerEntry: (entry) => { registered.set(entry.id, entry); return () => registered.delete(entry.id); },
        openTerminal: () => {},
    });
    await owner.ensureWatching();
    assert.equal(registered.size, 0);
    await owner.ensureWatching();
    assert.equal(calls, 2);
    assert.deepEqual([...registered.keys()], ['terminal:t1']);
});

test('a reclaimed terminal is reported so its unmounted tab can be closed', async () => {
    const gone = [];
    let push = null;
    const owner = createTerminalPoolEntries({
        chatAPI: {
            terminalList: async () => ({ success: true, data: [{ id: 't1' }, { id: 't2' }] }),
            onTerminalPoolChanged: (listener) => { push = listener; return () => {}; },
        },
        registerEntry: () => () => {},
        openTerminal: () => {},
        onTerminalGone: id => gone.push(id),
    });
    await owner.ensureWatching();
    push([{ id: 't2' }]);
    assert.deepEqual(gone, ['t1']);
});

test('terminal icon discloses agent entries without opening a shell; the main action opens user', async t => {
    const { window } = new JSDOM('<main><section id="sidePaneViewLauncher"><div class="side-pane-open-tab-list"></div></section></main><button id="add"></button>');
    const doc = window.document;
    const opened = [];
    const addButton = doc.querySelector('#add');
    const launcher = createSidePaneLauncher({
        contentContainer: doc.querySelector('main'), addButton,
        showLauncher: () => assert.fail('agent children must not count as launcher entries'),
    });
    let push;
    let listCalls = 0;
    const pool = createTerminalPoolEntries({
        chatAPI: {
            terminalList: async () => { listCalls++; return { success: true, data: [{ id: 'user' }, { id: 't10' }] }; },
            onTerminalPoolChanged: listener => { push = listener; },
        },
        registerEntry: launcher.registerEntry,
        openTerminal: id => opened.push(id),
    });
    t.after(() => { pool.dispose(); launcher.dispose(); window.close(); });
    launcher.registerEntry({
        id: 'terminal', label: '终端', icon: 'terminal', open: () => opened.push('user'),
        group: { label: 'Agent 终端列表', emptyLabel: '暂无 Agent 终端', onExpand: pool.ensureWatching },
    });
    const toggle = () => doc.querySelector('[data-open-tab-toggle="terminal"]');
    const terminal = id => doc.querySelector(`[data-open-tab-entry="${id}"]`);
    const visibleIds = () => [...doc.querySelectorAll('[data-open-tab-entry]')].map(node => node.dataset.openTabEntry);
    assert.equal(listCalls, 0);
    assert.deepEqual(visibleIds(), ['terminal']);
    assert.equal(toggle().getAttribute('aria-expanded'), 'false');
    toggle().focus();
    toggle().click();
    await pool.ensureWatching();
    assert.equal(listCalls, 1);
    assert.deepEqual(opened, []);
    assert.equal(doc.activeElement, toggle());
    assert.equal(toggle().getAttribute('aria-expanded'), 'true');
    push([{ id: 't10' }, { id: 't2' }]);
    assert.deepEqual(visibleIds(), ['terminal', 'terminal:t2', 'terminal:t10']);
    terminal('terminal:t2').focus();
    terminal('terminal:t2').click();
    assert.deepEqual(opened, ['t2']);
    push([]);
    assert.equal(doc.activeElement, toggle());
    assert.equal(doc.querySelector('.side-pane-open-tab-empty').textContent, '暂无 Agent 终端');
    push([{ id: 't3' }]);
    toggle().click();
    assert.deepEqual(visibleIds(), ['terminal']);
    terminal('terminal').click();
    addButton.click();
    assert.deepEqual(opened, ['t2', 'user', 'user']);
});
