const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { LaunchpadController } = require('../modules/ui-system/next-shell/launchpad-controller.js');

test('launchpad renders shared catalogs and preserves embedded/window actions', () => {
    const dom = new JSDOM('<!doctype html><body><div id="nextUiAppGrid"></div></body>');
    const opened = [];
    const controller = new LaunchpadController({
        document: dom.window.document,
        getExternalApps: () => [
            { id: 'notes', name: '笔记', icon: 'notes', embed: true },
            { id: 'theme', name: '主题', icon: 'theme', embed: false },
        ],
        getInternalApps: () => [{ id: 'showcase', title: '组件库', icon: 'widgets', openWindow: () => opened.push('window:showcase') }],
        getIcon: icon => `<svg data-icon="${icon}"></svg>`,
        openEmbedded: app => opened.push(`embedded:${app.id}`),
        openExternal: app => opened.push(`window:${app.id}`),
        openInternal: id => opened.push(`internal:${id}`),
    });
    controller.mount();
    const buttons = [...dom.window.document.querySelectorAll('.next-ui-app-item')];
    assert.equal(buttons.length, 3);
    buttons.forEach(button => button.click());
    assert.deepEqual(opened, ['embedded:notes', 'window:theme', 'internal:showcase']);
    for (const button of buttons) {
        const event = new dom.window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
        assert.equal(button.lastElementChild.dispatchEvent(event), false);
    }
    assert.deepEqual(opened.slice(3), ['window:notes', 'window:theme', 'window:showcase']);
    buttons[0].focus();
    buttons[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    assert.equal(dom.window.document.activeElement, buttons[2]);
    buttons[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    assert.equal(dom.window.document.activeElement, buttons[0]);
    controller.render();
    assert.equal(dom.window.document.querySelectorAll('.next-ui-app-item').length, 3);
    const rerendered = [...dom.window.document.querySelectorAll('.next-ui-app-item')];
    rerendered[0].focus();
    rerendered[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(dom.window.document.activeElement, rerendered[1]);
    controller.dispose();
});

test('launchpad hides non-discoverable internal test apps while retaining other internal apps', () => {
    const dom = new JSDOM('<!doctype html><body><div id="nextUiAppGrid"></div></body>');
    const opened = [];
    const controller = new LaunchpadController({
        document: dom.window.document,
        getExternalApps: () => [],
        getInternalApps: () => [
            { id: 'standalone-chat-history', title: '聊天历史', discoverable: false },
            { id: 'standalone-chat-compose', title: '独立聊天', discoverable: false },
            { id: 'showcase', title: '组件库', icon: 'widgets' },
        ],
        getIcon: () => '',
        openInternal: id => opened.push(id),
    });
    controller.mount();
    assert.deepEqual([...dom.window.document.querySelectorAll('.next-ui-internal-app-item')]
        .map(button => button.textContent), ['widgets组件库']);
    assert.deepEqual(opened, []);
    controller.dispose();
    dom.window.close();
});
