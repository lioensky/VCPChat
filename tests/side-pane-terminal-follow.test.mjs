// 用真实侧栏控制器和终端 provider，只替换 IPC 边界和终端显示设备。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createTerminalSideProvider } from '../modules/ui-system/side-pane/terminalSideProvider.js';
import { createTerminalPoolEntries } from '../modules/ui-system/side-pane/terminalPoolEntries.js';
import { createSidePaneController } from '../modules/ui-system/side-pane/side-pane-controller.js';
import { defineTerminalTabType } from '../modules/ui-system/side-pane/tab-types/terminal.js';
import { createSidePaneHostBindings } from '../modules/renderer/sidePaneHostBindings.js';
import { SIDE_PANE_LAYOUT_KEY, parseLayout } from '../modules/ui-system/side-pane/side-pane-persistence.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const item = (id, topicId, useOrder, label, state = 'busy') =>
    ({ id, topicId, agentId: 'a', useOrder, label, state });
const one = item('t1', 'alpha', 1, '跑测试');
const two = item('t2', 'beta', 2, '构建项目');

function fixture(t, initial = [one, two]) {
    const dom = new JSDOM('<input><aside><div class="side-pane-tabs"></div><div class="side-pane-content-container"></div></aside>');
    const doc = dom.window.document;
    const root = doc.querySelector('aside');
    let clock = 0;
    const storage = new Map();
    const controller = createSidePaneController({
        root, tabListElement: root.firstChild, contentContainer: root.lastChild,
        persistence: { storage: { getItem: key => storage.get(key), setItem: (key, val) => storage.set(key, val) } },
        dormancy: { hiddenMs: 20, now: () => clock },
    });
    const created = [], killed = [], typed = [], terms = new Map();
    let push;
    class Terminal {
        constructor(options) { this.options = options; this.cols = 80; this.rows = 24; }
        onData(fn) { this.input = fn; }
        onWriteParsed(fn) {
            this.parsed = fn;
            return { dispose: () => { this.parsed = null; } };
        }
        writeLine(text) {
            this.buffer = { active: {
                type: 'normal', baseY: 0, cursorY: 0,
                getLine: () => ({ translateToString: () => text }),
            } };
            this.parsed?.();
        }
        reset() { this.buffer = null; }
        onResize() {} attachCustomKeyEventHandler() {}
        open(el) { this.el = doc.createElement('textarea'); el.append(this.el); }
        write(text, done) { done?.(); }
        paste(text) { this.input(text); }
        focus() { this.el.focus(); }
        dispose() { this.el.remove(); }
    }
    const api = {
        loadSettings: async () => ({ terminalColorScheme: 'follow' }),
        terminalList: async () => ({ success: true, data: initial }),
        onTerminalPoolChanged(fn) { push = fn; return () => { push = null; }; },
        terminalCreate: async ({ terminalId = 'user' }) => {
            created.push(terminalId);
            return { success: true, data: { id: 'view-' + terminalId } };
        },
        terminalKill(id) { killed.push(id); },
        terminalWrite(id, text) { typed.push([id, text]); },
    };
    const pool = createTerminalPoolEntries({ chatAPI: api });
    const provider = createTerminalSideProvider({ document: doc, api, sidePaneController: controller, terminalPool: pool,
        xtermLoader: async () => ({ Terminal: class extends Terminal {
            open(el) { super.open(el); terms.set(el.closest('[data-terminal-pane]')?.dataset.terminalPane, this); }
        } }) });
    controller.registerTabType({ ...defineTerminalTabType({}), provider });
    let intent, change;
    const bindings = createSidePaneHostBindings({
        controller, terminalPool: pool, selectedItemRef: { get: () => ({ id: 'a', type: 'agent' }) },
        topicIdRef: { get: () => 'alpha' },
        chatManager: { onSelectionIntent(fn) { intent = fn; }, onSelectionChange(fn) { change = fn; } },
    });
    t.after(async () => { bindings.dispose(); await controller.dispose(); pool.dispose(); dom.window.close(); });
    const topic = (topicId, itemId = 'a', fn = intent) => fn({ item: { type: 'agent', id: itemId }, topicId });
    return { doc, controller, created, killed, provider, typed, terms, api, topic, storage,
        group: (topicId = 'alpha') => intent({ item: { type: 'group', id: 'group1' }, topicId }),
        commit: topicId => topic(topicId, 'a', change), push: list => push(list),
        sleep() { controller.showNotifications(); clock += 20; t.mock.timers.tick(20); },
        active: () => doc.querySelector('[data-terminal-pane]:not([hidden])')?.dataset.terminalPane,
        trigger: () => doc.querySelector('.side-terminal-switch-trigger'),
        menu: () => doc.querySelector('.side-terminal-switch-menu'),
        button: id => doc.querySelector('button[data-terminal-id="' + id + '"]') };
}

test('one switcher lists all sessions, navigates by keyboard and closes without switching on Escape or outside press', async t => {
    const h = fixture(t);
    const win = h.doc.defaultView;
    await h.provider.openTerminalTab();
    const key = value => h.doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', {
        key: value, bubbles: true, cancelable: true,
    }));
    const trigger = h.trigger();
    const menu = h.menu();
    assert.equal(trigger.getAttribute('aria-controls'), menu.id);
    assert.ok(menu.classList.contains('side-pane-context-menu'));
    assert.ok(menu.hidden);
    assert.equal(trigger.dataset.running, 'true');
    assert.equal(trigger.firstChild.textContent, '跑测试');
    assert.equal(trigger.parentNode.children.length, 1);
    trigger.focus();
    key('ArrowDown');
    assert.equal(h.doc.activeElement, h.button('t1'));
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    key('ArrowUp');
    assert.equal(h.doc.activeElement, h.button('user'));
    key('ArrowUp');
    assert.equal(h.doc.activeElement, h.button('t2'));
    key('ArrowDown');
    assert.equal(h.doc.activeElement, h.button('user'));
    key('Escape');
    assert.equal(h.doc.activeElement, trigger);
    assert.equal(h.active(), 't1');
    assert.ok(menu.hidden);
    trigger.click();
    h.doc.querySelector('input').dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.ok(menu.hidden);
    trigger.click();
    key('End');
    h.doc.activeElement.click();
    await settle();
    assert.equal(h.active(), 't2');
    assert.equal(h.button('t2').getAttribute('aria-selected'), 'true');
    assert.equal(trigger.firstChild.textContent, '构建项目');
    assert.ok(menu.hidden);
    assert.equal(h.doc.activeElement, h.terms.get('t2').el);
    trigger.click();
    h.push([]);
    assert.ok(menu.hidden);
    assert.ok(trigger.parentNode.hidden);
    await h.controller.closeTab('terminal:main');
    assert.equal(h.menu(), null);
});

test('the user option follows parsed folders with the prompt line off and resets on a new process', async t => {
    const h = fixture(t);
    let clear;
    h.api.onTerminalClear = fn => { clear = fn; };
    await h.provider.openTerminalTab({ terminalId: 'user' });
    const user = h.terms.get('user');
    const name = () => h.trigger().firstChild.textContent;
    assert.equal(name(), '终端');
    user.writeLine('PS D:\\dev\\项目 A> ');
    assert.equal(name(), '项目 A');
    user.writeLine('PS D:\\dev\\项目 A> cd ..');
    assert.equal(name(), '项目 A');
    user.writeLine('PS D:\\dev> ');
    assert.equal(name(), 'dev');
    clear({ id: 'view-user' });
    assert.equal(name(), '终端');
    h.trigger().click();
    h.button('t1').click();
    await settle();
    user.writeLine('PS C:\\新目录> ');
    assert.equal(h.button('user').textContent, '新目录');
    assert.equal(name(), '跑测试');
    assert.equal(h.terms.get('t1').parsed, undefined);
    assert.deepEqual(h.typed, []);
    await h.controller.closeTab('terminal:main');
    assert.equal(user.parsed, null);
});

test('a server without caller context can open the first terminal but cannot switch an existing view', async t => {
    const h = fixture(t, []);
    const input = h.doc.querySelector('input');
    input.focus();
    const open = (terminalId, useOrder) => h.provider.handleRequest({
        action: 'open', terminalId, activity: { label: '编译', useOrder, topicId: null },
    });
    await open('t1', 1);
    assert.equal(h.active(), 't1');
    assert.equal(h.doc.activeElement, input);
    await open('t2', 2);
    assert.equal(h.active(), 't1');
    assert.equal(h.button('t2').textContent, '编译');
});

test('manual opens share a single global tab, switch by purpose and keep both sessions', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab({ terminalId: 't1' });
    await h.provider.openTerminalTab({ terminalId: 't2' });
    const tabs = h.controller.getSnapshot().tabs.filter(tab => tab.kind === 'terminal');
    assert.deepEqual(tabs.map(tab => [tab.id, tab.title]), [['terminal:main', '终端']]);
    assert.equal(h.active(), 't2');
    assert.equal(h.button('t1').textContent, '跑测试');
    assert.equal(h.button('t2').textContent, '构建项目');
    assert.equal(h.button('user').textContent, '终端');
    h.button('t1').click();
    await settle();
    assert.equal(h.active(), 't1');
    assert.deepEqual(h.created, ['t1', 't2']);
    await h.controller.closeTab('terminal:main');
    assert.deepEqual(h.killed.sort(), ['view-t1', 'view-t2']);
});

test('current topic follows its most recent use, background and state changes do not steal selection', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab();
    assert.equal(h.active(), 't1');
    const three = item('t3', 'beta', 3, '提交代码');
    h.push([one, two, three]);
    assert.equal(h.active(), 't1');
    assert.equal(h.button('t3').dataset.running, 'true');
    h.topic('beta');
    await settle();
    assert.equal(h.active(), 't3');
    h.button('t2').click();
    await settle();
    await h.commit('beta');
    h.push([one, two, { ...three, state: 'idle' }]);
    assert.equal(h.active(), 't2');
    assert.equal(h.button('t3').dataset.running, 'false');
    h.push([one, two, { ...three, useOrder: 4, label: '查看结果' }]);
    await settle();
    assert.equal(h.active(), 't3');
    assert.equal(h.button('t3').textContent, '查看结果');
    h.push([one, two]);
    await settle();
    assert.equal(h.button('t3'), null);
    assert.equal(h.active(), 't2');
    assert.ok(h.killed.includes('view-t3'));
    h.topic('alpha');
    await settle();
    assert.equal(h.active(), 't1');
});

test('group activity follows the group topic, not the speaking member’s private conversation', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab();
    const groupTask = { ...two, groupId: 'group1', topicId: 'alpha', useOrder: 3 };
    h.push([one, groupTask]);
    assert.equal(h.active(), 't1');
    await h.group();
    await settle();
    assert.equal(h.active(), 't2');
    await h.topic('alpha');
    await settle();
    assert.equal(h.active(), 't1');
});

test('window-targeted commands update the running mark without taking the sidebar screen', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab();
    h.push([one, { ...two, topicId: 'alpha', useOrder: 3, inWindow: true }]);
    await settle();
    assert.equal(h.active(), 't1');
    assert.equal(h.button('t2').dataset.running, 'true');
    assert.deepEqual(h.created, ['t1']);
});

test('typing protects the displayed terminal and background paste still targets its own session', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab({ terminalId: 'user' });
    h.terms.get('user').input('manual');
    h.topic('beta');
    h.push([one, { ...two, useOrder: 3 }]);
    assert.equal(h.active(), 'user');
    const result = await h.provider.handleRequest({ action: 'paste', terminalId: 't2', text: 'background' });
    assert.equal(result, 'background');
    assert.deepEqual(h.typed, [['view-user', 'manual']]);
    assert.equal(h.active(), 'user');
    h.button('t1').click();
    await settle();
    assert.equal(h.active(), 't1');
});

test('background open never expands the panel or takes chat focus, current open and later collapse respect focus', async t => {
    const h = fixture(t);
    const input = h.doc.querySelector('input');
    input.focus();
    const open = activity => h.provider.handleRequest({ action: 'open', terminalId: activity.id, activity });
    await open(two);
    assert.equal(h.created.length, 0);
    assert.equal(h.controller.getSnapshot().visible, false);
    await open({ ...one, useOrder: 3 });
    assert.equal(h.active(), 't1');
    assert.equal(h.doc.activeElement, input);
    h.controller.setVisible(false);
    await open({ ...two, topicId: 'alpha', useOrder: 4 });
    assert.equal(h.controller.getSnapshot().visible, false);
    assert.equal(h.doc.activeElement, input);
});

test('first terminal request respects a manual collapse before the terminal tab exists', async t => {
    const h = fixture(t);
    h.controller.showNotifications();
    assert.equal(h.controller.getSnapshot().visible, true);
    h.controller.toggleFromUser();
    const input = h.doc.querySelector('input');
    input.focus();
    await h.provider.handleRequest({ action: 'open', terminalId: 't1', activity: { ...one, useOrder: 3 } });
    assert.equal(h.controller.getSnapshot().visible, false);
    assert.equal(h.doc.activeElement, input);
    assert.deepEqual(h.created, []);
    assert.equal(h.controller.getSnapshot().tabs.filter(tab => tab.kind === 'terminal').length, 1);
    h.controller.toggleFromUser();
    await settle();
    assert.equal(h.active(), 't1');
});

// 走真实话题绑定和控制器，区分主动收起、初始隐藏和窗口缩窄。
test('returning to a manually collapsed topic keeps the first terminal request in the background', async t => {
    const h = fixture(t);
    h.controller.showNotifications();
    h.controller.toggleFromUser();
    await h.topic('beta');
    h.controller.showNotifications();
    assert.equal(h.controller.getSnapshot().visible, true);
    await h.topic('alpha');
    await h.commit('alpha');
    assert.equal(h.controller.getSnapshot().visible, false);
    await h.provider.handleRequest({ action: 'open', terminalId: 't1', activity: { ...one, useOrder: 3 } });
    assert.equal(h.controller.getSnapshot().visible, false);
    assert.deepEqual(h.created, []);
    h.controller.toggleFromUser();
    await settle();
    assert.equal(h.active(), 't1');
    assert.equal(h.controller.isManuallyCollapsed(), false);
});

test('each topic restores its own tab and the manual collapse reason before the first terminal call', async t => {
    const h = fixture(t);
    h.controller.registerProvider('notes', { mountTab: () => ({ dispose() {} }) });
    const openNotes = async id => {
        await h.topic(id);
        await h.controller.openTab({
            id: 'notes:' + id, kind: 'notes', title: '笔记', closable: true,
            scopeMode: 'topic', parent: h.controller.getSnapshot().parent,
        });
    };
    await openNotes('beta');
    await openNotes('alpha');
    h.controller.toggleFromUser();
    await h.topic('beta');
    assert.equal(h.controller.getSnapshot().activeTabId, 'notes:beta');
    assert.equal(h.controller.getSnapshot().visible, true);
    await h.topic('alpha');
    assert.equal(h.controller.getSnapshot().activeTabId, 'notes:alpha');
    assert.equal(h.controller.getSnapshot().visible, false);
    await h.provider.handleRequest({ action: 'open', terminalId: 't1', activity: { ...one, useOrder: 3 } });
    assert.equal(h.controller.getSnapshot().visible, false);
    assert.equal(h.controller.getSnapshot().activeTabId, 'notes:alpha');
    assert.deepEqual(h.created, []);
});

test('a saved manual collapse survives layout restoration before the first command', async t => {
    const h = fixture(t);
    h.controller.restoreLayout();
    h.controller.showNotifications();
    h.controller.toggleFromUser();
    h.doc.defaultView.dispatchEvent(new h.doc.defaultView.Event('pagehide'));
    const next = fixture(t);
    next.storage.set(SIDE_PANE_LAYOUT_KEY, h.storage.get(SIDE_PANE_LAYOUT_KEY));
    assert.equal(next.controller.restoreLayout(), true);
    await next.provider.handleRequest({ action: 'open', terminalId: 't1', activity: { ...one, useOrder: 3 } });
    assert.equal(next.controller.getSnapshot().visible, false);
    assert.deepEqual(next.created, []);
});

for (const group of [false, true]) {
    test('manual collapse does not leak to another ' + (group ? 'group' : 'agent') + ' topic', async t => {
        const h = fixture(t);
        const select = id => group ? h.group(id) : h.topic(id);
        await select('alpha');
        h.controller.showNotifications();
        h.controller.toggleFromUser();
        await select('beta');
        const activity = { ...two, useOrder: 3, groupId: group ? 'group1' : null };
        await h.provider.handleRequest({ action: 'open', terminalId: 't2', activity });
        assert.equal(h.controller.getSnapshot().visible, true);
        assert.equal(h.active(), 't2');
    });
}

test('resize auto-collapse does not suppress the first terminal request after widening', async t => {
    const h = fixture(t);
    const win = h.doc.defaultView;
    const main = h.doc.createElement('main');
    main.className = 'main-content';
    h.doc.body.append(main);
    let width = 400;
    main.getBoundingClientRect = () => ({ width });
    h.controller.showNotifications();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    win.dispatchEvent(new win.Event('resize'));
    t.mock.timers.tick(310);
    assert.equal(h.controller.getSnapshot().visible, false);
    width = 800;
    win.dispatchEvent(new win.Event('resize'));
    t.mock.timers.tick(310);
    t.mock.timers.reset();
    await h.provider.handleRequest({ action: 'open', terminalId: 't1', activity: { ...one, useOrder: 3 } });
    assert.equal(h.controller.getSnapshot().visible, true);
    assert.equal(h.active(), 't1');
});

test('window targets are skipped on initial mount and topic selection but remain manually accessible', async t => {
    const remote = { ...one, id: 't3', useOrder: 3, inWindow: true };
    const h = fixture(t, [one, two, remote]);
    await h.provider.openTerminalTab();
    assert.equal(h.active(), 't1');
    await h.topic('beta');
    await settle();
    assert.equal(h.active(), 't2');
    await h.topic('alpha');
    await settle();
    assert.equal(h.active(), 't1');
    assert.deepEqual(h.created, ['t1', 't2']);
    h.button('t3').click();
    await settle();
    assert.equal(h.active(), 't3');
});

for (const leave of ['collapse', 'blur', 'detach']) {
    test('missing compositionend stops blocking follow after five seconds on ' + leave, async t => {
        const h = fixture(t);
        await h.provider.openTerminalTab();
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
        const win = h.doc.defaultView;
        h.terms.get('t1').el.dispatchEvent(new win.Event('compositionstart', { bubbles: true }));
        if (leave === 'blur') win.dispatchEvent(new win.Event('blur'));
        if (leave === 'collapse') {
            h.controller.setVisible(false);
            h.controller.setVisible(true);
        }
        if (leave === 'detach') {
            h.sleep();
            await settle();
            await h.provider.openTerminalTab();
        }
        t.mock.timers.tick(4900);
        await h.topic('beta');
        assert.equal(h.active(), 't1');
        t.mock.timers.tick(200);
        h.push([one, { ...two, useOrder: 3 }]);
        await settle();
        assert.equal(h.active(), 't2');
    });
}

test('direct unmount ends composition without a visibility change and keeps five seconds of protection', async t => {
    const h = fixture(t);
    const win = h.doc.defaultView;
    const host = h.doc.createElement('div');
    h.doc.body.append(host);
    // 同一标签直接卸载再挂载，不触发控制器隐藏、窗口失焦或 compositionend。
    const occurrence = new win.AbortController();
    const mount = () => h.provider.mountTab({ id: 'terminal:main' }, host, { occurrence });
    t.after(() => occurrence.abort());
    const first = await mount();
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    h.terms.get('t1').el.dispatchEvent(new win.Event('compositionstart', { bubbles: true }));
    first.dispose();
    const second = await mount();
    t.mock.timers.tick(4900);
    await h.topic('beta');
    assert.equal(h.active(), 't1');
    t.mock.timers.tick(200);
    h.push([one, { ...two, useOrder: 3 }]);
    await settle();
    assert.equal(h.active(), 't2');
    second.dispose();
});

test('composition and recent typing block follow until the next call after five seconds', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab();
    t.mock.timers.enable({ apis: ['Date'], now: 10000 });
    const el = h.terms.get('t1').el;
    const compose = type => el.dispatchEvent(new h.doc.defaultView.Event(type, { bubbles: true }));
    compose('compositionstart');
    t.mock.timers.tick(6000);
    await h.topic('beta');
    assert.equal(h.active(), 't1');
    compose('compositionend');
    t.mock.timers.tick(4900);
    h.push([one, { ...two, useOrder: 3 }]);
    assert.equal(h.active(), 't1');
    t.mock.timers.tick(200);
    h.push([one, { ...two, useOrder: 4 }]);
    await settle();
    assert.equal(h.active(), 't2');
});

test('a detached panel follows the topic and resumes each xterm once', async t => {
    const h = fixture(t);
    await h.provider.openTerminalTab();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    h.sleep();
    await settle();
    t.mock.timers.reset();
    assert.equal(h.active(), undefined);
    await h.topic('beta');
    await h.provider.openTerminalTab();
    assert.equal(h.active(), 't2');
    await h.topic('alpha');
    await settle();
    assert.equal(h.active(), 't1');
    assert.deepEqual(h.created, ['t1', 't2']);
    assert.deepEqual(h.killed, []);
});

test('legacy layout starts no stale sessions and live legacy descriptors merge into one global tab', async t => {
    const h = fixture(t);
    const tabs = ['terminal:t1', 'terminal:t2', 'terminal:main']
        .map(id => ({ kind: 'terminal', id, title: id, scopeMode: 'global' }));
    h.storage.set(SIDE_PANE_LAYOUT_KEY, JSON.stringify({
        version: 1, tabs, visible: true, activeTabId: 'terminal:t2',
        activeByParent: [['a', 'terminal:t2'], ['b', 'chat:1']],
    }));
    assert.equal(h.controller.restoreLayout(), true);
    const ids = () => h.controller.getSnapshot().tabs.filter(tab => tab.kind === 'terminal').map(tab => tab.id);
    assert.deepEqual(ids(), []);
    assert.deepEqual(h.created, []);
    await h.controller.restoreTabs(tabs);
    assert.deepEqual(ids(), ['terminal:main']);
    const saved = parseLayout(h.storage.get(SIDE_PANE_LAYOUT_KEY), () => false);
    assert.deepEqual([...saved.activeByParent], [['a', 'terminal:main'], ['b', 'chat:1']]);
});
