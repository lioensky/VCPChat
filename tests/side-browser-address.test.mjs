import test from 'node:test';
import assert from 'node:assert/strict';

import {
    normalizeBrowserInput,
    resolveBrowserAddress,
    resolveEngineSwitchNavigationUrl,
    readPreferredBrowserEngine,
    writePreferredBrowserEngine
} from '../modules/ui-system/side-pane/browserSideProvider.js';

test('addresses open as before', () => {
    assert.deepEqual(resolveBrowserAddress('example.com'), { url: 'https://example.com/' });
    assert.deepEqual(resolveBrowserAddress('localhost:3000'), { url: 'http://localhost:3000/' });
    assert.deepEqual(resolveBrowserAddress('https://a.test/x?y=1'), { url: 'https://a.test/x?y=1' });
    assert.equal(resolveBrowserAddress('   '), null);
});

test('plain text becomes a web search instead of an error', () => {
    assert.ok(normalizeBrowserInput('vcp 工具').error);
    assert.deepEqual(resolveBrowserAddress('vcp 工具'), { url: 'https://www.bing.com/search?q=vcp%20%E5%B7%A5%E5%85%B7' });
    assert.deepEqual(resolveBrowserAddress('electron'), { url: 'https://www.bing.com/search?q=electron' });
    assert.deepEqual(resolveBrowserAddress('what is: this'), { url: 'https://www.bing.com/search?q=what%20is%3A%20this' });
});

test('unsupported schemes stay errors rather than searches', () => {
    for (const text of ['javascript:alert(1)', 'chrome://settings', 'vbscript:x', 'data:text/html,<h1>login</h1>']) {
        assert.ok(resolveBrowserAddress(text).error, text);
    }
});

test('a typed address is written back to the tab payload so a restored tab reopens it', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const updates = [];
    const provider = createBrowserSideProvider({
        document: dom.window.document,
        api: null,
        sidePaneController: { updateTab: (id, patch) => updates.push({ id, ...patch }) },
        notify: () => {}
    });
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: {} }, dom.window.document.getElementById('view'));
    handle.navigate('https://example.com/');
    assert.deepEqual(updates, [{ id: 'browser:1', payload: { url: 'https://example.com/' } }]);
    handle.dispose();
    dom.window.close();
});

test('web page popups stop opening tabs once there are already many browser tabs', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider, MAX_POPUP_BROWSER_TABS } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const tabs = [];
    const toasts = [];
    let emitOpenTab = null;
    const provider = createBrowserSideProvider({
        document: dom.window.document,
        api: { onBrowserOpenTab: (fn) => { emitOpenTab = fn; return () => { emitOpenTab = null; }; } },
        sidePaneController: {
            getSnapshot: () => ({ tabs }),
            openTab: async (tab) => { tabs.push(tab); return null; },
            setVisible() {},
            updateTab() {}
        },
        notify: (message) => toasts.push(message)
    });
    const handle = await provider.mountTab({ id: 'browser:0', kind: 'browser', payload: {} }, dom.window.document.getElementById('view'));
    tabs.push({ id: 'browser:0', kind: 'browser' });
    assert.equal(typeof emitOpenTab, 'function');

    emitOpenTab({ url: 'data:text/html,<h1>login</h1>' });
    emitOpenTab({ url: 'vcp://x' });
    for (let i = 0; i < MAX_POPUP_BROWSER_TABS + 2; i++) {
        emitOpenTab({ url: `https://a.example/${i}` });
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(tabs.length, MAX_POPUP_BROWSER_TABS);
    assert.ok(tabs.every(tab => !tab.payload || tab.payload.url.startsWith('https://')));
    assert.equal(toasts.length, 3);

    handle.dispose();
    dom.window.close();
});


async function browserFixture() {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const { createSidePaneController } = await import('../modules/ui-system/side-pane/side-pane-controller.js');
    const dom = new JSDOM('<input id="mainInput"><aside><div class="side-pane-tabs"></div><div class="side-pane-content-container"></div></aside>');
    const doc = dom.window.document, root = doc.querySelector('aside');
    const controller = createSidePaneController({ root, tabListElement: root.querySelector('.side-pane-tabs'),
        contentContainer: root.querySelector('.side-pane-content-container') });
    let listener = null, subscriptions = 0, unsubscriptions = 0;
    const provider = createBrowserSideProvider({ document: doc, sidePaneController: controller,
        api: { onBrowserOpenTab(fn) {
            subscriptions++; listener = fn;
            return () => { unsubscriptions++; if (listener === fn) listener = null; };
        } } });
    controller.registerProvider('browser', provider);
    const tab = { id: 'browser:1', kind: 'browser', title: 'Browser', closable: true, scopeMode: 'global', payload: {} };
    return { controller, provider, doc, tab,
        get subscriptionCounts() { return { subscriptions, unsubscriptions, listening: Boolean(listener) }; },
        async cleanup() { await controller.dispose(); dom.window.close(); } };
}

test('a cancelled real browser mount cannot unregister its same-ID replacement', async () => {
    const h = await browserFixture();
    try {
        const first = h.controller.openTab(h.tab);
        const closing = h.controller.closeTab(h.tab.id);
        const replacement = h.controller.openTab(h.tab);
        const [oldHandle, , newHandle] = await Promise.all([first, closing, replacement]);
        assert.equal(oldHandle, null);
        assert.ok(newHandle);
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 1, unsubscriptions: 0, listening: true });
        assert.equal(await h.provider.openBrowserTab(), newHandle, 'reuse the surviving blank page');
        assert.deepEqual(h.controller.getSnapshot().tabs.filter(tab => tab.kind === 'browser').map(tab => tab.id), ['browser:1']);
        await h.controller.closeTab(h.tab.id);
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 1, unsubscriptions: 1, listening: false });
    } finally { await h.cleanup(); }
});

test('repeated disposal of an old browser handle preserves a fresh popup subscription', async () => {
    const h = await browserFixture();
    try {
        const oldHandle = await h.controller.openTab(h.tab);
        await h.controller.closeTab(h.tab.id);
        const newHandle = await h.controller.openTab(h.tab);
        oldHandle.dispose();
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 2, unsubscriptions: 1, listening: true });
        assert.equal(await h.provider.openBrowserTab(), newHandle);
        await h.controller.closeTab(h.tab.id);
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 2, unsubscriptions: 2, listening: false });
    } finally { await h.cleanup(); }
});

test('closing one of two distinct browser pages retains popup handling until the last closes', async () => {
    const h = await browserFixture();
    try {
        await h.controller.openTab(h.tab);
        const second = await h.controller.openTab({ ...h.tab, id: 'browser:2' });
        await h.controller.closeTab(h.tab.id);
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 1, unsubscriptions: 0, listening: true });
        assert.equal(await h.provider.openBrowserTab(), second);
        await h.controller.closeTab('browser:2');
        assert.deepEqual(h.subscriptionCounts, { subscriptions: 1, unsubscriptions: 1, listening: false });
    } finally { await h.cleanup(); }
});

for (const reuse of [false, true]) {
    test('browser launcher completion preserves a later collapse and main-input focus (reuse=' + reuse + ')', async () => {
        const h = await browserFixture();
        try {
            if (reuse) await h.provider.openBrowserTab();
            const opening = h.provider.openBrowserTab();
            h.controller.setVisible(false);
            const input = h.doc.getElementById('mainInput'); input.focus();
            const handle = await opening;
            assert.ok(handle);
            assert.equal(h.controller.getSnapshot().visible, false);
            assert.equal(h.doc.activeElement, input);
        } finally { await h.cleanup(); }
    });
}

for (const readyBeforeFailure of [false, true]) {
    test(`failed-page retry retains its target across guest readiness (ready=${readyBeforeFailure})`, async () => {
        const h = await browserFixture();
        try {
            await h.controller.openTab({ ...h.tab, payload: { url: 'https://previous.test/' } });
            const guest = h.doc.querySelector('webview'), loaded = [];
            guest.getURL = () => 'https://previous.test/';
            guest.canGoBack = guest.canGoForward = () => false;
            guest.loadURL = url => { loaded.push(url); return Promise.resolve(); };
            guest.reload = () => { loaded.push('reload-previous-page'); };
            const emit = (type, detail = {}) => guest.dispatchEvent(Object.assign(new h.doc.defaultView.Event(type), detail));
            if (readyBeforeFailure) emit('dom-ready');
            emit('did-fail-load', { isMainFrame: true, errorCode: -324,
                errorDescription: 'ERR_EMPTY_RESPONSE', validatedURL: 'https://failed.test/target' });
            assert.equal(h.doc.querySelector('.side-browser-notice').hidden, false);
            h.doc.querySelector('.side-browser-notice-retry').click();
            if (!readyBeforeFailure) {
                assert.deepEqual(loaded, [], 'navigation waits until the guest can accept it');
                emit('dom-ready');
            }
            assert.deepEqual(loaded, ['https://failed.test/target']);
            assert.equal(h.doc.querySelector('.side-browser-notice').hidden, true);
        } finally { await h.cleanup(); }
    });
}

test('the more menu is keyboard reachable: focus moves in, arrows move, Escape and Tab return to the button', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const doc = dom.window.document;
    let clearedCount = 0;
    const toasts = [];
    const provider = createBrowserSideProvider({
        document: doc,
        api: {
            browserClearData: async () => {
                clearedCount += 1;
                return { success: true };
            },
        },
        sidePaneController: { updateTab() {} },
        notify: (msg) => { toasts.push(msg); },
    });
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: {} }, doc.getElementById('view'));
    try {
        handle.navigate('https://example.com/');
        const more = doc.querySelector('[aria-label="更多浏览器操作"]');
        const menu = doc.querySelector('.side-browser-menu');
        const key = k => doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
        assert.equal(more.getAttribute('aria-haspopup'), 'menu');
        assert.equal(more.getAttribute('aria-expanded'), 'false');

        more.focus();
        more.click();
        assert.equal(menu.hidden, false);
        assert.equal(more.getAttribute('aria-expanded'), 'true');
        assert.equal(doc.activeElement.getAttribute('data-action'), 'open-external', 'focus moves into the menu');
        key('ArrowDown');
        assert.equal(doc.activeElement.getAttribute('data-action'), 'toggle-width', 'disabled devtools item is skipped');
        key('ArrowDown');
        assert.equal(doc.activeElement.getAttribute('data-action'), 'clear-data');
        key('ArrowDown');
        assert.equal(doc.activeElement.getAttribute('data-action'), 'open-external');
        key('Escape');
        assert.equal(menu.hidden, true);
        assert.equal(doc.activeElement, more);

        more.click();
        key('Tab');
        assert.equal(menu.hidden, true);
        assert.equal(doc.activeElement, more);
        assert.equal(more.getAttribute('aria-expanded'), 'false');

        const width = menu.querySelector('[data-action="toggle-width"]');
        for (const expected of [true, false]) {
            more.click();
            width.click();
            assert.equal(doc.querySelector('.side-browser-container').classList.contains('is-news-compact'), expected);
        }
        more.click();
        const clearItem = menu.querySelector('[data-action="clear-data"]');
        const confirmBox = menu.querySelector('.side-browser-clear-confirm');
        const confirmDesc = menu.querySelector('.side-browser-clear-confirm-desc');
        const cancelBtn = menu.querySelector('[data-action="cancel-clear-data"]');
        const confirmBtn = menu.querySelector('[data-action="confirm-clear-data"]');
        assert.equal(confirmBox.hidden, true);
        clearItem.click();
        assert.equal(menu.hidden, false);
        assert.equal(confirmBox.hidden, false);
        assert.equal(width.hidden, true);
        assert.equal(clearedCount, 0, 'does not clear before confirmation');
        assert.match(confirmDesc.textContent, /将清理：.*Service Worker/);
        assert.match(confirmDesc.textContent, /将保留：.*Cookies/);
        assert.equal(doc.activeElement, cancelBtn, 'focus defaults to cancel button');

        cancelBtn.click();
        assert.equal(menu.hidden, true);
        assert.equal(clearedCount, 0, 'cancelling does not clear');

        more.click();
        clearItem.click();
        confirmBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(clearedCount, 1, 'confirming triggers browserClearData once');
        assert.equal(menu.hidden, true);
        assert.match(toasts[0] || '', /已清除浏览缓存（登录状态已保留）/);
    } finally {
        handle.dispose();
        dom.window.close();
    }
});

test('a page playing media stays busy even when muted, until it pauses or navigates away', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const provider = createBrowserSideProvider({
        document: dom.window.document,
        api: null,
        sidePaneController: { updateTab() {} },
        notify: () => {}
    });
    const view = dom.window.document.getElementById('view');
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: { url: 'https://example.com/' } }, view);
    const guest = view.querySelector('webview');
    assert.ok(guest);
    guest.isCurrentlyAudible = () => false;
    const fire = (name, extra = {}) => guest.dispatchEvent(Object.assign(new dom.window.Event(name), extra));

    assert.equal(handle.isBusy(), false);
    fire('media-started-playing');
    assert.equal(handle.isBusy(), true);
    fire('media-paused');
    assert.equal(handle.isBusy(), false);
    fire('media-started-playing');
    fire('did-navigate', { url: 'https://example.com/next' });
    assert.equal(handle.isBusy(), false);

    handle.dispose();
    dom.window.close();
});

test('half-typed text in the address bar goes back to the page address when focus leaves', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const provider = createBrowserSideProvider({ document: dom.window.document, api: null, sidePaneController: { updateTab() {} }, notify: () => {} });
    const view = dom.window.document.getElementById('view');
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: {} }, view);
    handle.navigate('https://example.com/');
    const address = view.querySelector('input');
    address.focus();
    address.value = 'foo';
    dom.window.document.hasFocus = () => true; // 焦点在窗口里换了地方（jsdom 在 blur 时报 false，Chromium 报 true）
    address.blur();
    assert.equal(address.value, 'https://example.com/');
    handle.dispose();
    dom.window.close();
});

test('switching to another window keeps the half-typed address', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>');
    const doc = dom.window.document;
    const provider = createBrowserSideProvider({ document: doc, api: null, sidePaneController: { updateTab() {} }, notify: () => {} });
    const view = doc.getElementById('view');
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: {} }, view);
    handle.navigate('https://example.com/');
    const address = view.querySelector('input');
    address.focus();
    address.value = 'https://exa';
    doc.hasFocus = () => false; // 整个窗口失焦（Alt-Tab）
    address.blur();
    assert.equal(address.value, 'https://exa');
    handle.dispose();
    dom.window.close();
});

test('configurable search engines: resolveBrowserAddress, UI cycle button persistence and agent request', async () => {
    assert.deepEqual(resolveBrowserAddress('vcp 工具', 'google'), { url: 'https://www.google.com/search?q=vcp%20%E5%B7%A5%E5%85%B7' });
    assert.deepEqual(resolveBrowserAddress('vcp', 'baidu'), { url: 'https://www.baidu.com/s?wd=vcp' });
    assert.deepEqual(resolveBrowserAddress('vcp', 'duckduckgo'), { url: 'https://duckduckgo.com/?q=vcp' });

    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcp.local/' });
    const doc = dom.window.document;
    const updates = [];
    const provider = createBrowserSideProvider({
        document: doc,
        api: null,
        sidePaneController: { updateTab: (id, patch) => updates.push({ id, ...patch }) },
        notify: () => {}
    });
    const view = doc.getElementById('view');
    const handle = await provider.mountTab({ id: 'browser:1', kind: 'browser', payload: {} }, view);
    const engineBtn = view.querySelector('[data-action="cycle-engine"]');
    assert.equal(engineBtn.textContent, 'Bing');
    assert.equal(handle.getEngine(), 'bing');

    const view2 = doc.createElement('div');
    doc.body.appendChild(view2);
    const handle2 = await provider.mountTab({ id: 'browser:2', kind: 'browser', payload: { url: 'https://github.com/leanprover-community/mathlib4' } }, view2);
    const engineBtn2 = view2.querySelector('[data-action="cycle-engine"]');

    // 1. 连续点击：从空白页切 Google -> 再切 Baidu -> 再切 DuckDuckGo -> 再切回 Bing，每次都顺滑跳转对应主页！
    engineBtn.click();
    assert.equal(engineBtn.textContent, 'Google');
    assert.equal(readPreferredBrowserEngine(dom.window.localStorage), 'google');
    assert.equal(engineBtn2.textContent, 'Google', 'other open tabs sync their engine badge immediately');
    assert.equal(handle.getUrl(), 'https://www.google.com/');
    assert.equal(handle2.getUrl(), 'https://github.com/leanprover-community/mathlib4', 'unrelated web pages are never clobbered');

    engineBtn.click();
    assert.equal(engineBtn.textContent, 'Baidu');
    assert.equal(handle.getUrl(), 'https://www.baidu.com/');

    engineBtn.click();
    assert.equal(engineBtn.textContent, 'DuckDuckGo');
    assert.equal(handle.getUrl(), 'https://duckduckgo.com/');

    engineBtn.click();
    assert.equal(engineBtn.textContent, 'Bing');
    assert.equal(handle.getUrl(), 'https://www.bing.com/');

    // 2. 在搜索结果页点击切换引擎：自动保留当前搜索关键词切换到新引擎搜索！
    handle.navigate('https://www.bing.com/search?q=Lean%204');
    engineBtn.click(); // Bing -> Google
    assert.equal(handle.getUrl(), 'https://www.google.com/search?q=Lean%204');
    engineBtn.click(); // Google -> Baidu
    assert.equal(handle.getUrl(), 'https://www.baidu.com/s?wd=Lean%204');
    assert.equal(resolveEngineSwitchNavigationUrl('https://arxiv.org/list/math.AP/recent', 'google'), null);

    writePreferredBrowserEngine('bing', dom.window.localStorage);
    handle.dispose();
    handle2.dispose();
    dom.window.close();
});

test('share menu delivers Markdown for the current webview once', async () => {
    const { JSDOM } = await import('jsdom');
    const { createBrowserSideProvider } = await import('../modules/ui-system/side-pane/browserSideProvider.js');
    const { window } = new JSDOM('<div id="view"></div>');
    const doc = window.document;
    let finish;
    const calls = [];
    const delivered = [];
    const provider = createBrowserSideProvider({
        document: doc,
        api: {
            browserRegisterTarget: async () => ({ success: true, data: { webContentsId: 7 } }),
            browserShareContent: (...args) => { calls.push(args); return new Promise(resolve => { finish = resolve; }); },
        },
        createShareDelivery: () => text => { delivered.push(text); return true; },
    });
    const handle = await provider.mountTab({ id: 'browser:1', payload: { url: 'https://example.com/' } }, doc.querySelector('#view'));
    try {
        const button = doc.querySelector('[data-action="share-content"]');
        assert.equal(button.disabled, true);
        const guest = doc.querySelector('webview');
        Object.assign(guest, { getWebContentsId: () => 7, canGoBack: () => false, canGoForward: () => false });
        guest.dispatchEvent(new window.Event('dom-ready'));
        assert.equal(button.disabled, false);
        button.click();
        button.click();
        assert.equal(button.disabled, true);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls, [['browser:1', 7]]);
        finish({ success: true, data: '# 正文\n\n文稿' });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(delivered, ['# 正文\n\n文稿']);
        assert.equal(button.disabled, false);
    } finally { handle.dispose(); window.close(); }
});
