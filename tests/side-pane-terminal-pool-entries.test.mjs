// 原有的首次加载、乱序和回收用例改为核对标签内的终端列表。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalPoolEntries } from '../modules/ui-system/side-pane/terminalPoolEntries.js';
import { defineTerminalTabType } from '../modules/ui-system/side-pane/tab-types/terminal.js';
import { JSDOM } from 'jsdom';
import { createSidePaneLauncher } from '../modules/ui-system/side-pane/side-pane-launcher.js';

function fixture(initial) {
    let push = null;
    let listCalls = 0;
    const chatAPI = {
        terminalList: async () => { listCalls += 1; return { success: true, data: initial }; },
        onTerminalPoolChanged(listener) { push = listener; return () => { push = null; }; },
    };
    const owner = createTerminalPoolEntries({ chatAPI });
    const ids = () => owner.list().map(item => item.id);
    return { owner, ids, push: list => push?.(list), listCalls: () => listCalls, subscribed: () => Boolean(push) };
}

test('no subscription before first use, then a single sorted list including my terminal', async () => {
    const f = fixture([{ id: 'user' }, { id: 't10' }, { id: 't2' }]);
    assert.equal(f.listCalls(), 0);
    assert.equal(f.subscribed(), false);
    await f.owner.ensureWatching();
    await f.owner.ensureWatching();
    assert.equal(f.listCalls(), 1);
    assert.deepEqual(f.ids(), ['user', 't2', 't10']);
    f.owner.dispose();
    assert.equal(f.subscribed(), false);
});

test('pushed lists add new terminals and drop reclaimed ones even when unmounted', async () => {
    const f = fixture([{ id: 't1' }]);
    await f.owner.ensureWatching();
    f.push([{ id: 't1' }, { id: 't3' }]);
    assert.deepEqual(f.ids(), ['user', 't1', 't3']);
    f.push([{ id: 't3' }, { id: 'bogus' }]);
    assert.deepEqual(f.ids(), ['user', 't3']);
    f.owner.dispose();
    assert.deepEqual(f.ids(), ['user']);
});

test('a late initial list cannot undo a creation or revive a reclaimed terminal', async () => {
    const f = fixture([{ id: 't1' }]);
    const initial = f.owner.ensureWatching();
    f.push([{ id: 't2' }]);
    await initial;
    assert.deepEqual(f.ids(), ['user', 't2']);
    f.owner.dispose();
});

test('a failed first list is retried on the next use', async () => {
    let calls = 0;
    const owner = createTerminalPoolEntries({
        chatAPI: {
            terminalList: async () => (++calls === 1 ? { success: false, error: 'not ready' } : { success: true, data: [{ id: 't1' }] }),
            onTerminalPoolChanged: () => () => {},
        },
    });
    await owner.ensureWatching();
    assert.equal(owner.list().length, 1);
    await owner.ensureWatching();
    assert.equal(calls, 2);
    assert.equal(owner.list()[1].id, 't1');
    owner.dispose();
});

test('same topic id under another agent and stale open messages cannot override the active task', () => {
    const { owner } = fixture([]);
    const seen = [];
    owner.setTopic({ itemId: 'a', topicId: 'topic' });
    owner.subscribe((_, id) => { if (id) seen.push(id); });
    const task = { agentId: 'a', topicId: 'topic', useOrder: 1 };
    owner.started('t1', task);
    owner.started('t2', { ...task, agentId: 'b', useOrder: 2 });
    owner.started('t3', { ...task, useOrder: 3 });
    owner.started('t1', task);
    assert.deepEqual(seen, ['t1', 't3']);
    owner.apply([{ id: 't2', ...task, agentId: 'b', useOrder: 2 }]);
    assert.equal(owner.recent(), null);
    assert.equal(owner.started('t1', task), false);
    assert.equal(owner.list().length, 2);
    owner.dispose();
});

test('the launcher keeps a single terminal entry as the pool changes', async t => {
    const { window } = new JSDOM('<main><section id="sidePaneViewLauncher"><div class="side-pane-open-tab-list"></div></section></main><button id="add"></button>');
    const doc = window.document;
    const launcher = createSidePaneLauncher({
        contentContainer: doc.querySelector('main'), addButton: doc.querySelector('#add'),
    });
    const pool = createTerminalPoolEntries({ chatAPI: {} });
    t.after(() => { pool.dispose(); launcher.dispose(); window.close(); });
    const terminal = defineTerminalTabType({ document: doc, window, terminalPool: pool });
    launcher.registerEntry({ ...terminal.entry, label: terminal.label, icon: terminal.icon });
    for (const items of [[], [{ id: 't10' }, { id: 't2' }], []]) {
        pool.apply(items);
        const entries = [...doc.querySelectorAll('[data-open-tab-entry]')];
        assert.deepEqual(entries.map(node => node.dataset.openTabEntry), ['terminal']);
        assert.equal(doc.querySelector('[data-open-tab-toggle="terminal"]'), null);
    }
});
