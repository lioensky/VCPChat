const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { NotificationMenuController } = require('../modules/ui-system/next-shell/notification-menu-controller.js');

function fixture() {
    const dom = new JSDOM(`<!doctype html><body>
      <button id="nextUiNotificationMenuBtn" aria-expanded="false"></button>
      <div id="nextUiNotificationMenu" role="menu" hidden>
        <button id="nextUiNotificationForum" role="menuitem"></button>
        <button id="nextUiNotificationMemo" role="menuitem"></button>
        <button id="nextUiNotificationLog" role="menuitem"></button>
        <button id="nextUiNotificationObserver" role="menuitem"></button>
        <button id="nextUiNotificationFilterToggle" role="menuitemcheckbox" aria-checked="false"><span id="nextUiNotificationFilterState"></span></button>
        <button id="nextUiNotificationSettings" role="menuitem"></button>
        <button id="nextUiNotificationClear" role="menuitem"></button>
      </div>
    </body>`, { pretendToBeVisual: true, url: 'file:///notification.html' });
    return dom;
}

test('notification menu owns keyboard focus, commands and Escape cleanup', async () => {
    const dom = fixture();
    const calls = [];
    let enabled = false;
    const dispatcher = {
        register(entry) { this.entry = entry; return () => { this.entry = null; }; }
    };
    const controller = new NotificationMenuController({
        window: dom.window,
        document: dom.window.document,
        commands: () => ({
            openForum: () => calls.push('forum'),
            openMemo: () => calls.push('memo'),
            openLog: () => calls.push('log'),
            openRagObserver: () => calls.push('observer'),
            toggleNotificationFilter: () => { calls.push('toggle'); enabled = !enabled; },
            openNotificationFilterSettings: () => calls.push('filter-settings'),
            clearNotifications: () => calls.push('clear'),
        }),
        filterManager: { isFilterEnabled: () => enabled },
        escapeDispatcher: dispatcher,
    });
    assert.equal(controller.mount(), true);
    const trigger = dom.window.document.getElementById('nextUiNotificationMenuBtn');
    controller.open();
    assert.equal(dom.window.document.activeElement.id, 'nextUiNotificationForum');
    dom.window.document.getElementById('nextUiNotificationForum').click();
    await Promise.resolve();
    assert.deepEqual(calls, ['forum']);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    trigger.click();
    const filter = dom.window.document.getElementById('nextUiNotificationFilterToggle');
    filter.focus();
    filter.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    await Promise.resolve();
    assert.equal(calls.at(-1), 'filter-settings', 'keyboard context-menu gesture must invoke filter settings safely');
    trigger.click();
    assert.equal(dispatcher.entry.close(), true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    controller.dispose();
    dom.window.close();
});

test('toolbar filter shortcut syncs state, toggles filter on click and opens settings on contextmenu', async () => {
    const dom = fixture();
    const toolbar = dom.window.document.createElement('div');
    const shortcut = dom.window.document.createElement('button');
    shortcut.id = 'nextUiNotificationFilterShortcut';
    shortcut.setAttribute('aria-pressed', 'false');
    toolbar.appendChild(shortcut);
    dom.window.document.body.prepend(toolbar);

    const calls = [];
    let enabled = false;
    let subscriber = null;
    const controller = new NotificationMenuController({
        window: dom.window,
        document: dom.window.document,
        commands: () => ({
            toggleNotificationFilter: () => {
                calls.push('toggle');
                enabled = !enabled;
                subscriber?.({ enabled });
            },
            openNotificationFilterSettings: () => calls.push('filter-settings'),
        }),
        filterManager: {
            isFilterEnabled: () => enabled,
            subscribe: listener => {
                subscriber = listener;
                return () => { subscriber = null; };
            },
        },
    });
    assert.equal(controller.mount(), true);
    assert.equal(shortcut.getAttribute('aria-pressed'), 'false');

    shortcut.click();
    await Promise.resolve();
    assert.deepEqual(calls, ['toggle']);
    assert.equal(shortcut.getAttribute('aria-pressed'), 'true');
    assert.equal(dom.window.document.getElementById('nextUiNotificationFilterToggle').getAttribute('aria-checked'), 'true');
    assert.equal(dom.window.document.getElementById('nextUiNotificationFilterState').textContent, '开启');

    shortcut.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    assert.deepEqual(calls, ['toggle', 'filter-settings']);

    shortcut.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    await Promise.resolve();
    assert.deepEqual(calls, ['toggle', 'filter-settings', 'filter-settings']);

    shortcut.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await Promise.resolve();
    assert.deepEqual(calls, ['toggle', 'filter-settings', 'filter-settings', 'filter-settings']);

    controller.dispose();
    dom.window.close();
});

test('toolbar filter shortcut prevents concurrent double-click toggles', async () => {
    const dom = fixture();
    const toolbar = dom.window.document.createElement('div');
    const shortcut = dom.window.document.createElement('button');
    shortcut.id = 'nextUiNotificationFilterShortcut';
    toolbar.appendChild(shortcut);
    dom.window.document.body.prepend(toolbar);

    let toggleCount = 0;
    let resolveToggle;
    const pendingToggle = new Promise(resolve => { resolveToggle = resolve; });
    const controller = new NotificationMenuController({
        window: dom.window,
        document: dom.window.document,
        commands: () => ({
            toggleNotificationFilter: () => {
                toggleCount += 1;
                return pendingToggle;
            },
        }),
        filterManager: {
            isFilterEnabled: () => false,
            subscribe: () => () => {},
        },
    });
    assert.equal(controller.mount(), true);

    shortcut.click();
    shortcut.click();
    assert.equal(toggleCount, 1);
    assert.equal(shortcut.getAttribute('aria-busy'), 'true');

    resolveToggle();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(shortcut.hasAttribute('aria-busy'), false);

    controller.dispose();
    dom.window.close();
});
