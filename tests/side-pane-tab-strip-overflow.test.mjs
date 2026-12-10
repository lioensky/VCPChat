import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createSidePaneTabStrip } from '../modules/ui-system/side-pane/side-pane-tab-strip.js';

// 标签放不下时：保持最小宽度，从左往右露出放得下的，其余收起（is-folded）；当前标签始终露出；新增按钮按同一个结果摆放。
// jsdom 没有布局：每个标签 100px，新增按钮 28px，标签条宽度由用例指定，间隙 0。
function setup({ count, active = 't0', width }) {
    const dom = new JSDOM('<div class="bar"><div class="side-pane-tabs"></div><div class="actions"><button id="add"></button></div></div>', { pretendToBeVisual: true });
    const win = dom.window, doc = win.document;
    const tabList = doc.querySelector('.side-pane-tabs');
    const addButton = doc.getElementById('add');
    let viewport = width;
    let activeId = active;
    Object.defineProperty(tabList, 'clientWidth', { get: () => viewport });
    addButton.getBoundingClientRect = () => ({ width: 28, left: 0, right: 28, top: 0, bottom: 28, height: 28 });
    const tabs = Array.from({ length: count }, (_, i) => ({ id: `t${i}`, title: `T${i}` }));
    const strip = createSidePaneTabStrip({
        tabListElement: tabList,
        addButton,
        getTabs: () => tabs,
        getActiveTabId: () => activeId,
        isClosable: () => true,
        onActivate() {}, onClose() {}, onContextMenu() {}, onReorder() {}
    });
    strip.render();
    tabList.querySelectorAll('.side-pane-tab-item').forEach((el) => {
        el.getBoundingClientRect = () => ({ width: el.classList.contains('is-folded') ? 0 : 100, left: 0, right: 100, top: 0, bottom: 28, height: 28 });
    });
    const shown = () => Array.from(tabList.querySelectorAll('.side-pane-tab-item:not(.is-folded)')).map(el => el.getAttribute('data-tab-id'));
    return {
        strip, shown, addInside: () => addButton.parentElement === tabList,
        setWidth: (next) => { viewport = next; },
        setActive: (next) => { activeId = next; strip.render(); },
        cleanup: () => { strip.dispose(); win.close(); }
    };
}

test('all tabs fit: nothing is folded and the add button follows the last tab', () => {
    const env = setup({ count: 3, width: 400 });
    try {
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t0', 't1', 't2']);
        assert.equal(env.addInside(), true);
    } finally { env.cleanup(); }
});

test('tabs that do not fit are folded instead of squeezed; the add button moves to the actions area', () => {
    const env = setup({ count: 6, width: 350 });
    try {
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t0', 't1', 't2']);
        assert.equal(env.addInside(), false);
    } finally { env.cleanup(); }
});

test('the active tab stays visible: it takes the last visible slot', () => {
    const env = setup({ count: 6, active: 't4', width: 350 });
    try {
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t0', 't1', 't4']);
    } finally { env.cleanup(); }
});

test('width changes recompute which tabs are folded', () => {
    const env = setup({ count: 6, width: 350 });
    try {
        env.strip.layout();
        env.setWidth(700);
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t0', 't1', 't2', 't3', 't4', 't5']);
        env.setWidth(150);
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t0']);
        env.setActive('t5');
        env.strip.layout();
        assert.deepEqual(env.shown(), ['t5'], 'only the active tab when just one fits');
    } finally { env.cleanup(); }
});

test('a collapsed pane (no width) leaves the tabs alone', () => {
    const env = setup({ count: 6, width: 0 });
    try {
        env.strip.layout();
        assert.deepEqual(env.shown().length, 6);
        assert.equal(env.addInside(), false);
    } finally { env.cleanup(); }
});
