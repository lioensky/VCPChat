'use strict';

// 侧栏浏览器主进程部分：锁定 <webview> 的分区与权限、popup 转发、来源校验与外部打开命令。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const handlers = new Map();
const opened = [];
const guestSession = new EventEmitter();
guestSession.cleared = 0;
guestSession.setPermissionRequestHandler = (fn) => { guestSession.requestHandler = fn; };
guestSession.setPermissionCheckHandler = (fn) => { guestSession.checkHandler = fn; };
guestSession.clearStorageData = async (options) => {
    guestSession.cleared += 1;
    guestSession.lastClearStorageOptions = options;
};
guestSession.clearCache = async () => { guestSession.cleared += 1; };
guestSession.webRequest = {
    onBeforeRequest: (fn) => { guestSession.beforeRequest = fn; },
    onBeforeSendHeaders: (filterOrFn, maybeFn) => {
        guestSession.beforeSendHeaders = typeof filterOrFn === 'function' ? filterOrFn : maybeFn;
        guestSession.beforeSendHeadersFilter = typeof filterOrFn === 'function' ? null : filterOrFn;
    },
};
guestSession.getUserAgent = () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) vcp-chat-desktop/1.0.0 Chrome/152.0.7977.130 Electron/44.5.0 Safari/537.36';
guestSession.setUserAgent = (ua, acceptLanguages) => {
    guestSession.userAgent = ua;
    guestSession.acceptLanguages = acceptLanguages;
};

const originalLoad = Module._load;
Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === 'electron') {
        return {
            app: { isPackaged: false, getLocale: () => 'zh-CN' },
            ipcMain: {
                handle: (channel, fn) => handlers.set(channel, fn),
                removeHandler: (channel) => handlers.delete(channel),
                on: () => {},
            },
            session: { fromPartition: () => guestSession },
            shell: { openExternal: async (url) => { opened.push(url); } },
            BrowserWindow: class {},
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};
const browserHandlers = require('../modules/ipc/browserHandlers');
Module._load = originalLoad;

const mainPage = require('./helpers/trusted-main-sender.cjs').createTrustedMainSender().event;
const foreignPage = { senderFrame: { url: 'https://evil.example/' } };

test('guest URL allowlist keeps custom protocols out', () => {
    for (const ok of ['http://localhost:3000/', 'https://example.com', 'about:blank']) {
        assert.equal(browserHandlers.isAllowedGuestUrl(ok), true, ok);
    }
    for (const bad of ['file:///tmp/a.html', 'file:///C:/Users/me/.ssh/id_rsa', 'data:text/html,hi', 'javascript:alert(1)', 'vcp://x', 'chrome://gpu', 'ftp://host/a', '', null, 'not a url']) {
        assert.equal(browserHandlers.isAllowedGuestUrl(bad), false, String(bad));
    }
});

test('popups only open web pages', () => {
    const allowed = browserHandlers.isAllowedPopupUrl;
    assert.equal(allowed('https://a.example/', 'https://b.example/'), true);
    assert.equal(allowed('http://localhost:3000/'), true);
    assert.equal(allowed('file:///tmp/b.html', 'file:///tmp/a.html'), false);
    assert.equal(allowed('file:///C:/Windows/win.ini', 'https://evil.example/'), false);
    assert.equal(allowed('about:blank', 'https://a.example/'), false);
    assert.equal(allowed('data:text/html,<h1>login</h1>', 'https://a.example/'), false);
    assert.equal(allowed('javascript:alert(1)', 'https://a.example/'), false);
});

test('attachToWindow locks the partition and strips privileged web preferences', () => {
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.sent = [];
    host.send = (channel, payload) => host.sent.push([channel, payload]);
    browserHandlers.attachToWindow({ webContents: host });

    let prevented = 0;
    const event = { preventDefault: () => { prevented += 1; } };
    host.emit('will-attach-webview', event, {}, { partition: 'persist:other', src: 'https://a.example' });
    host.emit('will-attach-webview', event, {}, { partition: browserHandlers.BROWSER_PARTITION, src: 'vcp://x' });
    assert.equal(prevented, 2);

    const prefs = { preload: 'x.js', preloadURL: 'file:///x.js', nodeIntegration: true, sandbox: false, experimentalFeatures: true, disablePopups: false,
        partition: browserHandlers.BROWSER_PARTITION, zoomFactor: 1.25 };
    const params = { partition: browserHandlers.BROWSER_PARTITION, src: 'https://a.example', disablewebsecurity: '', plugins: '', blinkfeatures: 'X' };
    host.emit('will-attach-webview', event, prefs, params);
    assert.equal(prevented, 2);
    assert.equal('experimentalFeatures' in prefs, false, 'unknown preferences from the page are dropped');
    assert.equal(prefs.disablePopups, false, 'allowpopups still reaches the window-open handler');
    assert.equal(prefs.partition, browserHandlers.BROWSER_PARTITION, 'the guest stays in the locked-down side browser session');
    assert.equal(prefs.zoomFactor, 1.25);
    assert.equal(prefs.webviewTag, false);
    assert.equal(prefs.plugins, true, 'built-in Chromium PDF viewer (MimeHandlerViewGuest) stays enabled for arXiv/PDF tabs');
    assert.deepEqual(Object.keys(params).sort(), ['partition', 'src']);
    assert.equal('preload' in prefs, false);
    assert.equal('preloadURL' in prefs, false);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.disableDialogs, true, 'pages cannot raise native dialogs titled as the app');
    assert.equal(prefs.contextIsolation, true);

    const guest = new EventEmitter();
    guest.setWindowOpenHandler = (fn) => { guest.openHandler = fn; };
    guest.getURL = () => 'https://a.example/';
    host.emit('did-attach-webview', {}, guest);
    const nested = { prevented: false, preventDefault() { this.prevented = true; } };
    guest.emit('will-attach-webview', nested);
    assert.equal(nested.prevented, true, 'a page cannot nest its own webview');
    // 没有用户输入的弹窗不开标签，鼠标移动也不算
    assert.deepEqual(guest.openHandler({ url: 'https://a.example/x' }), { action: 'deny' });
    guest.emit('input-event', {}, { type: 'mouseMove' });
    assert.deepEqual(guest.openHandler({ url: 'https://a.example/x' }), { action: 'deny' });
    assert.deepEqual(host.sent, []);
    // 一次点击只换一个标签，网页紧接着连开的第二个被吞掉
    guest.emit('input-event', {}, { type: 'mouseDown' });
    assert.deepEqual(guest.openHandler({ url: 'https://a.example/x' }), { action: 'deny' });
    assert.deepEqual(guest.openHandler({ url: 'https://a.example/y' }), { action: 'deny' });
    assert.deepEqual(host.sent, [['browser:open-tab', { url: 'https://a.example/x' }]]);
    // 不允许的地址不消耗这次输入
    guest.emit('input-event', {}, { type: 'keyDown' });
    assert.deepEqual(guest.openHandler({ url: 'vcp://x' }), { action: 'deny' });
    assert.deepEqual(guest.openHandler({ url: 'data:text/html,hi' }), { action: 'deny' });
    assert.deepEqual(guest.openHandler({ url: 'https://a.example/z' }), { action: 'deny' });
    assert.deepEqual(host.sent, [
        ['browser:open-tab', { url: 'https://a.example/x' }],
        ['browser:open-tab', { url: 'https://a.example/z' }]
    ]);
    host.sent.length = 0;

    let blocked = 0;
    guest.emit('will-navigate', { preventDefault: () => { blocked += 1; } }, 'vcp://x');
    guest.emit('will-redirect', { preventDefault: () => { blocked += 1; } }, 'https://ok.example');
    guest.emit('will-navigate', { preventDefault: () => { blocked += 1; } }, 'data:text/html,<h1>login</h1>');
    assert.equal(blocked, 2);

    // 焦点在网页里时，副屏快捷键被截下转给主窗口，其他按键照常交给网页
    host.sent.length = 0;
    let swallowed = 0;
    const keyEvent = { preventDefault: () => { swallowed += 1; } };
    const ctrl = process.platform === 'darwin' ? { meta: true } : { control: true };
    guest.emit('before-input-event', keyEvent, { type: 'keyDown', ...ctrl, alt: true, code: 'KeyB', key: 'b' });
    guest.emit('before-input-event', keyEvent, { type: 'keyDown', control: true, key: 'PageDown', code: 'PageDown' });
    guest.emit('before-input-event', keyEvent, { type: 'keyDown', control: true, key: 'c', code: 'KeyC' });
    guest.emit('before-input-event', keyEvent, { type: 'keyUp', ...ctrl, alt: true, code: 'KeyB', key: 'b' });
    assert.equal(swallowed, 2);
    assert.deepEqual(host.sent, [
        ['browser:side-pane-shortcut', { action: 'toggle' }],
        ['browser:side-pane-shortcut', { action: 'cycle', delta: 1 }]
    ]);
});

test('initialize grants only safe session permissions on HTTPS/loopback and only serves the main window', async () => {
    browserHandlers.initialize();
    assert.equal(
        guestSession.userAgent,
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    );
    assert.equal(guestSession.acceptLanguages, 'zh-CN,zh,en-US,en');

    // 危险硬件与隐私读取类权限一律拒绝（即使在 HTTPS 安全源下）
    for (const deniedPerm of ['media', 'geolocation', 'notifications', 'clipboard-read', 'hid', 'usb', 'serial', 'openExternal', 'display-capture', 'fullscreen']) {
        let granted = null;
        guestSession.requestHandler(
            { getURL: () => 'https://accounts.google.com/' },
            deniedPerm,
            (value) => { granted = value; },
            { requestingUrl: 'https://accounts.google.com/v3/signin' }
        );
        assert.equal(granted, false, `${deniedPerm} must remain denied`);
        assert.equal(guestSession.checkHandler(null, deniedPerm, 'https://accounts.google.com'), false);
    }

    // storage-access 只发给本会话作为顶层页面访问过的站点；先登记这几个源
    for (const visited of ['https://accounts.google.com/', 'http://localhost:3000/', 'http://127.0.0.1:8188/']) {
        browserHandlers.recordTopLevelSite(visited);
    }
    // 基础会话与净化剪贴板写入权限仅在 HTTPS 或本地回环源放行，明文公网 HTTP 仍拒绝
    for (const safePerm of browserHandlers.SAFE_GUEST_PERMISSIONS) {
        let httpsGranted = null;
        guestSession.requestHandler(
            {},
            safePerm,
            (value) => { httpsGranted = value; },
            { requestingUrl: 'https://accounts.google.com/signin' }
        );
        assert.equal(httpsGranted, true, `${safePerm} on HTTPS`);
        assert.equal(guestSession.checkHandler(null, safePerm, 'http://localhost:3000'), true, `${safePerm} on localhost`);
        assert.equal(guestSession.checkHandler(null, safePerm, 'http://127.0.0.1:8188'), true, `${safePerm} on 127.0.0.1`);

        let httpGranted = null;
        guestSession.requestHandler(
            {},
            safePerm,
            (value) => { httpGranted = value; },
            { requestingUrl: 'http://insecure.example/page' }
        );
        assert.equal(httpGranted, false, `${safePerm} on plain HTTP must be denied`);
        assert.equal(guestSession.checkHandler(null, safePerm, 'file:///C:/secret'), false);
        assert.equal(guestSession.checkHandler(null, safePerm, ''), false);
    }

    const openExternal = handlers.get('browser:open-external');
    assert.deepEqual(await openExternal(foreignPage, 'https://a.example'), { success: false, error: 'Unauthorized sender' });
    assert.equal((await openExternal(mainPage, 'javascript:alert(1)')).success, false);
    assert.equal((await openExternal(mainPage, 'file:///etc/passwd')).success, false);
    assert.deepEqual(await openExternal(mainPage, 'https://a.example/p'), { success: true });
    assert.deepEqual(opened, ['https://a.example/p']);

    const clear = handlers.get('browser:clear-data');
    assert.equal((await clear(foreignPage)).success, false);
    assert.equal(guestSession.cleared, 0);
    assert.deepEqual(await clear(mainPage), { success: true });
    assert.equal(guestSession.cleared, 2);
    assert.deepEqual(guestSession.lastClearStorageOptions, {
        storages: browserHandlers.SAFE_CLEAR_STORAGE_TYPES,
    });
    assert.equal(browserHandlers.SAFE_CLEAR_STORAGE_TYPES.includes('cookies'), false);
    assert.equal(browserHandlers.SAFE_CLEAR_STORAGE_TYPES.includes('localstorage'), false);
    assert.equal(browserHandlers.SAFE_CLEAR_STORAGE_TYPES.includes('indexdb'), false);

    browserHandlers.dispose();
    assert.equal(handlers.size, 0);
});

test('a reopened main window is trusted and the closed one is not', async () => {
    const createSender = require('./helpers/trusted-main-sender.cjs').createTrustedMainSender;
    const first = createSender();
    const second = createSender();
    let current = { webContents: first.sender, isDestroyed: () => false };
    browserHandlers.initialize({ getMainWindow: () => current });
    const openExternal = handlers.get('browser:open-external');
    assert.equal((await openExternal(first.event, 'https://a.example')).success, true);

    // macOS：主窗口关掉后点 Dock 图标重建
    current = { webContents: second.sender, isDestroyed: () => false };
    assert.equal((await openExternal(second.event, 'https://a.example')).success, true);
    assert.deepEqual(await openExternal(first.event, 'https://a.example'), { success: false, error: 'Unauthorized sender' });
    browserHandlers.dispose();
});

test('re-initializing does not stack another download listener on the guest session', () => {
    browserHandlers.initialize();
    browserHandlers.initialize();
    assert.equal(guestSession.listenerCount('will-download'), 1);
    browserHandlers.dispose();
});

test('side pane shortcut matcher ignores AltGr, repeats and extra modifiers', () => {
    const match = browserHandlers.matchSidePaneShortcut;
    const toggle = { type: 'keyDown', control: true, alt: true, code: 'KeyB', key: 'b' };
    assert.deepEqual(match(toggle, { mac: false }), { action: 'toggle' });
    assert.equal(match({ ...toggle, control: false, meta: true }, { mac: false }), null);
    assert.deepEqual(match({ ...toggle, control: false, meta: true }, { mac: true }), { action: 'toggle' });
    assert.equal(match({ ...toggle, modifiers: ['control', 'alt', 'altgraph'] }, { mac: false }), null);
    assert.equal(match({ ...toggle, isAutoRepeat: true }, { mac: false }), null);
    assert.equal(match({ ...toggle, shift: true }, { mac: false }), null);
    assert.deepEqual(match({ type: 'keyDown', control: true, key: 'PageUp' }, { mac: false }), { action: 'cycle', delta: -1 });
    assert.equal(match({ type: 'keyDown', control: true, shift: true, key: 'PageUp' }, { mac: false }), null);
});

test('guest requests for local files are canceled, web and inline resources pass', () => {
    browserHandlers.initialize();
    const decide = (url) => {
        let result = null;
        guestSession.beforeRequest({ url }, (value) => { result = value; });
        return result.cancel;
    };
    for (const url of [
        'file:///etc/passwd',
        'file:///C:/Users/me/AppData/Roaming/VCPChat/settings.json',
        'blob:file:///C:/secret',
        'vcp://x',
        'chrome://gpu',
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/evil.js',
    ]) {
        assert.equal(decide(url), true, url);
    }
    for (const url of [
        'https://a.example/app.js',
        'http://localhost:3000/',
        'wss://a.example/ws',
        'data:image/png;base64,AA==',
        'blob:https://a.example/1',
        'about:blank',
        `chrome-extension://${browserHandlers.BUILTIN_PDF_VIEWER_EXTENSION_ID}/pdf_embedder.css`,
        `chrome-extension://${browserHandlers.BUILTIN_PDF_VIEWER_EXTENSION_ID}/index.html`,
        'chrome://resources/lit/v3_0/lit.rollup.js',
        'chrome://resources/css/text_defaults_md.css',
    ]) {
        assert.equal(decide(url), false, url);
    }
});

test('downloads stay in the current guest session with save-as prompt only right after a real input', () => {
    browserHandlers.initialize();
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.send = () => {};
    browserHandlers.attachToWindow({ webContents: host });
    const guest = new EventEmitter();
    guest.setWindowOpenHandler = () => {};
    host.emit('did-attach-webview', {}, guest);
    const download = (url, filename = 'report.pdf') => {
        let prevented = false;
        let saveOptions = null;
        guestSession.emit(
            'will-download',
            { preventDefault: () => { prevented = true; } },
            {
                getURL: () => url,
                getFilename: () => filename,
                setSaveDialogOptions: (opts) => { saveOptions = opts; },
            },
            guest
        );
        return { prevented, saveOptions };
    };
    opened.length = 0;
    assert.deepEqual(download('https://evil.example/a.exe'), { prevented: true, saveOptions: null }, 'unactivated auto-download is dropped');

    guest.emit('input-event', {}, { type: 'mouseDown' });
    assert.deepEqual(
        download('https://ok.example/file.zip', 'file.zip'),
        { prevented: false, saveOptions: { defaultPath: 'file.zip' } },
        'one real click allows one in-session save-as download carrying partition cookies'
    );
    assert.deepEqual(download('https://evil.example/b.exe'), { prevented: true, saveOptions: null }, 'second download without another click is blocked');
    assert.deepEqual(opened, [], 'downloads no longer leak out to unauthenticated external browser');

    // 前端生成的 blob: 导出同样允许，但二阶嵌套 blob:file:/// 必须拦截
    guest.emit('input-event', {}, { type: 'keyDown' });
    assert.equal(download('blob:file:///C:/Users/me/id_rsa').prevented, true);
    assert.equal(download('blob:https://ok.example/uuid-1', 'export.json').prevented, false);
});

test('a download link opened in a new tab is allowed once in-session via the popup grant', () => {
    browserHandlers.initialize();
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.sent = [];
    host.send = (channel, payload) => host.sent.push([channel, payload]);
    browserHandlers.attachToWindow({ webContents: host });
    const page = new EventEmitter();
    page.setWindowOpenHandler = (fn) => { page.openHandler = fn; };
    host.emit('did-attach-webview', {}, page);
    const popup = new EventEmitter();
    popup.setWindowOpenHandler = () => {};
    host.emit('did-attach-webview', {}, popup);
    const download = (guest, url, chain = [url]) => {
        let prevented = false;
        let saveOptions = null;
        guestSession.emit(
            'will-download',
            { preventDefault: () => { prevented = true; } },
            {
                getURL: () => url,
                getURLChain: () => chain,
                getFilename: () => 'report.pdf',
                setSaveDialogOptions: (opts) => { saveOptions = opts; },
            },
            guest
        );
        return { prevented, saveOptions };
    };

    page.emit('input-event', {}, { type: 'mouseDown' });
    assert.deepEqual(page.openHandler({ url: 'https://files.example/get?id=1' }), { action: 'deny' });
    assert.deepEqual(host.sent.at(-1), ['browser:open-tab', { url: 'https://files.example/get?id=1' }]);
    // 新标签加载这个地址，服务器跳转到真正的文件
    const first = download(popup, 'https://cdn.example/report.pdf', ['https://files.example/get?id=1', 'https://cdn.example/report.pdf']);
    assert.equal(first.prevented, false);
    assert.deepEqual(first.saveOptions, { defaultPath: 'report.pdf' });
    const second = download(popup, 'https://cdn.example/report.pdf', ['https://files.example/get?id=1', 'https://cdn.example/report.pdf']);
    assert.equal(second.prevented, true, 'one click, one download');
    assert.equal(download(popup, 'https://evil.example/x.exe').prevented, true);
});

test('controlled OAuth popup window preserves window.opener under strict sandbox, single-instance lock, and parent teardown', () => {
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.sent = [];
    host.send = (channel, payload) => host.sent.push([channel, payload]);
    browserHandlers.attachToWindow({ webContents: host });

    const guest = new EventEmitter();
    guest.id = 77;
    guest.setWindowOpenHandler = (fn) => { guest.openHandler = fn; };
    host.emit('did-attach-webview', {}, guest);

    const oauthReq = {
        url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1',
        frameName: 'google_oauth',
        features: 'width=40,height=4000,left=100,top=100',
        disposition: 'new-window',
    };

    // 1. 无真实输入连发 5 次 OAuth 弹窗请求 -> 0 放行
    for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(guest.openHandler(oauthReq), { action: 'deny' });
    }
    assert.deepEqual(host.sent, []);

    // 2. 带 noopener 的弹窗不需要 window.opener -> 转成侧栏新标签
    guest.emit('input-event', {}, { type: 'mouseDown' });
    assert.deepEqual(
        guest.openHandler({ ...oauthReq, features: 'width=500,height=600,noopener' }),
        { action: 'deny' }
    );
    assert.deepEqual(host.sent, [['browser:open-tab', { url: oauthReq.url }]]);
    host.sent.length = 0;

    // 3. 1 次真实点击放行 1 个强沙箱同分区受控子窗，且几何尺寸被安全夹紧
    guest.emit('input-event', {}, { type: 'mouseDown' });
    const decision = guest.openHandler(oauthReq);
    assert.equal(decision.action, 'allow');
    assert.equal(decision.overrideBrowserWindowOptions.width, 360, 'tiny width clamped to safe minimum');
    assert.equal(decision.overrideBrowserWindowOptions.height, 900, 'huge height clamped to safe maximum');
    const childPrefs = decision.overrideBrowserWindowOptions.webPreferences;
    assert.equal(
        decision.overrideBrowserWindowOptions.title,
        'https://accounts.google.com · 登录窗口',
        'popup title shows the real origin instead of borrowing the app name'
    );
    assert.equal(childPrefs.partition, browserHandlers.BROWSER_PARTITION);
    assert.equal(childPrefs.sandbox, true);
    assert.equal(childPrefs.contextIsolation, true);
    assert.equal(childPrefs.nodeIntegration, false);
    assert.equal(childPrefs.webviewTag, false);
    assert.equal(childPrefs.disableDialogs, true);
    assert.equal('preload' in childPrefs, false);
    // 同一次点击紧接着连发的第 2 次弹窗被拦截
    assert.deepEqual(guest.openHandler(oauthReq), { action: 'deny' });

    // 模拟 Electron 创建子窗并触发 did-create-window
    const childContents = new EventEmitter();
    childContents.setWindowOpenHandler = (fn) => { childContents.openHandler = fn; };
    const childWindow = new EventEmitter();
    let childDestroyed = false;
    let childFocused = 0;
    childWindow.webContents = childContents;
    childWindow.isDestroyed = () => childDestroyed;
    childWindow.destroy = () => { childDestroyed = true; childWindow.emit('closed'); };
    childWindow.focus = () => { childFocused += 1; };
    childWindow.setTitle = (title) => { childWindow.title = title; };
    childContents.getURL = () => 'https://accounts.google.com/o/oauth2/v2/auth';
    guest.emit('did-create-window', childWindow);

    // 页面自定义标题不得覆盖来源标题
    let titlePrevented = false;
    childContents.emit('page-title-updated', { preventDefault: () => { titlePrevented = true; } }, 'VCPChat 官方登录');
    assert.equal(titlePrevented, true);
    assert.equal(childWindow.title, 'https://accounts.google.com · 登录窗口');

    // 4. 子窗存活期间，即使再次点击也不允许并发开第 2 个子窗，而是聚焦既有子窗
    guest.emit('input-event', {}, { type: 'mouseDown' });
    assert.deepEqual(guest.openHandler(oauthReq), { action: 'deny' });
    assert.equal(childFocused, 1);

    // 5. 子窗内部禁止跳向非 Web 协议、禁止嵌套 webview、禁止套娃二次弹窗
    let navBlocked = 0;
    childContents.emit('will-navigate', { preventDefault: () => { navBlocked += 1; } }, 'file:///C:/Windows/win.ini');
    childContents.emit('will-redirect', { preventDefault: () => { navBlocked += 1; } }, 'vcp://evil');
    childContents.emit('will-redirect', { preventDefault: () => { navBlocked += 1; } }, 'https://app.example/oauth/callback');
    assert.equal(navBlocked, 2);
    let nestedBlocked = false;
    childContents.emit('will-attach-webview', { preventDefault: () => { nestedBlocked = true; } });
    assert.equal(nestedBlocked, true);
    assert.deepEqual(childContents.openHandler({ url: 'https://a.example/' }), { action: 'deny' });

    // 6. 父标签页销毁时，存活的 OAuth 子窗立即级联销毁
    guest.emit('destroyed');
    assert.equal(childDestroyed, true);
});

test('Google Auth Gateway aligns sign-in and RotateCookies headers to Firefox without touching ordinary or post-login mainFrame sites', () => {
    browserHandlers.initialize();
    assert.equal(typeof guestSession.beforeSendHeaders, 'function');

    const chromiumHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        'sec-ch-ua': '"Not?A_Brand";v="24", "Chromium";v="152"',
        'sec-ch-ua-mobile': '?0',
        'Sec-CH-UA-Platform': '"Windows"',
        'Sec-CH-UA-Full-Version-List': '"Chromium";v="152.0.7977.167"',
        Accept: 'text/html',
        Cookie: 'SID=test',
    };
    const sendHeaders = (details) => {
        let out = null;
        guestSession.beforeSendHeaders({ requestHeaders: chromiumHeaders, ...details }, (res) => { out = res; });
        return out.requestHeaders;
    };

    const expectedFirefoxUa = browserHandlers.resolveGoogleAuthUserAgent();
    assert.match(expectedFirefoxUa, /rv:153\.0\) Gecko\/20100101 Firefox\/153\.0$/);
    assert.match(browserHandlers.resolveGoogleAuthUserAgent('win32'), /Windows NT 10\.0; Win64; x64; rv:153\.0.*Firefox\/153\.0/);
    assert.equal(
        browserHandlers.resolveGoogleAuthUserAgent('darwin'),
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:153.0) Gecko/20100101 Firefox/153.0',
        'real Firefox freezes the macOS version at 10.15'
    );
    assert.match(browserHandlers.resolveGoogleAuthUserAgent('linux'), /X11; Linux x86_64; rv:153\.0.*Firefox\/153\.0/);
    assert.match(browserHandlers.resolveGoogleAuthUserAgent('win32', 160), /rv:160\.0\) Gecko\/20100101 Firefox\/160\.0$/);
    // 网关只挂在 Google 系域名上，其它站点请求不进主进程回调
    assert.deepEqual(guestSession.beforeSendHeadersFilter, { urls: [...browserHandlers.GOOGLE_AUTH_GATEWAY_URL_FILTER] });
    assert.equal(guestSession.beforeSendHeadersFilter.urls.some(u => u.includes('sciencedirect')), false);

    // 1. 前台访问 accounts.google.com 登录主文档 -> 覆写 Firefox UA 并剥离全部 sec-ch-ua*
    const signInHeaders = sendHeaders({
        url: 'https://accounts.google.com/v3/signin/identifier',
        resourceType: 'mainFrame',
    });
    assert.equal(signInHeaders['User-Agent'], expectedFirefoxUa);
    assert.equal(Object.keys(signInHeaders).some((k) => /^sec-ch-ua/i.test(k)), false);
    assert.equal(signInHeaders.Cookie, 'SID=test');

    // 2. 停留在登录页期间向 www.google.com / gstatic 发出的 BotGuard 子资源请求 -> 保持同一 Firefox 身份
    const botGuardSubHeaders = sendHeaders({
        url: 'https://www.google.com/js/bg/challenge.js',
        referrer: 'https://accounts.google.com/v3/signin/identifier',
        resourceType: 'script',
    });
    assert.equal(botGuardSubHeaders['User-Agent'], expectedFirefoxUa);
    assert.equal(Object.keys(botGuardSubHeaders).some((k) => /^sec-ch-ua/i.test(k)), false);

    // 3. 登录成功 302 顶层导航跳回业务站 gemini.google.com（即使 referrer 为 accounts.google.com）-> 立即恢复原生 Chromium 身份！
    const postLoginMainHeaders = sendHeaders({
        url: 'https://gemini.google.com/app',
        referrer: 'https://accounts.google.com/',
        resourceType: 'mainFrame',
        webContents: { getURL: () => 'https://accounts.google.com/v3/signin/challenge' },
    });
    assert.equal(postLoginMainHeaders['User-Agent'], chromiumHeaders['User-Agent']);
    assert.equal(postLoginMainHeaders['sec-ch-ua'], chromiumHeaders['sec-ch-ua']);

    // 4. 在 gemini.google.com 后台每 10 分钟发往 accounts.google.com/RotateCookies 及 accounts.youtube.com 的跨站续期请求 -> 恒等 Firefox 身份！
    for (const rotateUrl of [
        'https://accounts.google.com/RotateCookies',
        'https://accounts.youtube.com/RotateCookiesPage?origin=https://www.youtube.com',
    ]) {
        const rotateHeaders = sendHeaders({
            url: rotateUrl,
            referrer: 'https://gemini.google.com/',
            resourceType: 'xhr',
            webContents: { getURL: () => 'https://gemini.google.com/app' },
        });
        assert.equal(rotateHeaders['User-Agent'], expectedFirefoxUa, rotateUrl);
        assert.equal(Object.keys(rotateHeaders).some((k) => /^sec-ch-ua/i.test(k)), false, rotateUrl);
    }

    // 5. 普通学术站点（如 ScienceDirect）保持净化后的 Chrome/<major>.0.0.0，而 Cloudflare Turnstile 挑战子帧恢复诚实的原生 Electron UA
    const scholarHeaders = sendHeaders({
        url: 'https://www.sciencedirect.com/science/article/pii/S000437022400001X',
        resourceType: 'mainFrame',
    });
    assert.equal(scholarHeaders['User-Agent'], chromiumHeaders['User-Agent']);
    assert.equal(scholarHeaders['sec-ch-ua'], chromiumHeaders['sec-ch-ua']);

    const turnstileHeaders = sendHeaders({
        url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch/new/flexible',
        resourceType: 'subFrame',
    });
    assert.match(turnstileHeaders['User-Agent'], /\bElectron\//, 'Cloudflare Turnstile receives declared Electron UA to avoid error 600010');
    assert.doesNotMatch(turnstileHeaders['User-Agent'], /vcp-chat-desktop/i, 'app product token stays stripped from Turnstile UA');
    assert.match(browserHandlers.resolveFallbackNativeElectronUserAgent('', 'darwin'), /Macintosh.*Electron\//);
    assert.match(browserHandlers.resolveFallbackNativeElectronUserAgent('', 'linux'), /X11; Linux x86_64.*Electron\//);

    // 5b. 进出 Google 认证域（含直达与服务端 302 跳出/跳入，不触发二次 did-start-navigation）均双向对齐并干净恢复 Chromium UA
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.send = () => {};
    browserHandlers.attachToWindow({ webContents: host });
    const navGuest = new EventEmitter();
    let guestUa = guestSession.userAgent;
    let currentNavUrl = '';
    navGuest.getURL = () => currentNavUrl;
    navGuest.getUserAgent = () => guestUa;
    navGuest.setUserAgent = (ua) => { guestUa = ua; };
    navGuest.setWindowOpenHandler = () => {};
    host.emit('did-attach-webview', {}, navGuest);

    // 直达 accounts.google.com
    currentNavUrl = 'https://accounts.google.com/v3/signin/identifier';
    navGuest.emit('did-start-navigation', {}, currentNavUrl, false, true);
    assert.equal(guestUa, expectedFirefoxUa, 'direct navigation to Google auth host aligns WebContents navigator.userAgent to Firefox');

    // 模拟登录成功 302 重定向跳回 gemini.google.com（Chromium 对 302 不再触发 did-start-navigation；onBeforeSendHeaders 先清洗请求头，流结束后 did-stop-loading 零断流恢复 WebContents UA）
    let redirectBackOut = null;
    guestSession.beforeSendHeaders({
        url: 'https://gemini.google.com/app',
        referrer: 'https://accounts.google.com/',
        resourceType: 'mainFrame',
        requestHeaders: { ...chromiumHeaders, 'User-Agent': guestUa },
        webContents: { getURL: () => 'https://accounts.google.com/v3/signin/challenge' },
    }, (res) => { redirectBackOut = res; });
    assert.equal(
        redirectBackOut.requestHeaders['User-Agent'],
        guestSession.userAgent,
        '302 redirect out of Google auth host immediately scrubs Firefox UA back to clean Chromium UA in HTTP headers'
    );
    currentNavUrl = 'https://gemini.google.com/app';
    navGuest.emit('did-navigate', {}, currentNavUrl);
    navGuest.emit('did-stop-loading');
    assert.equal(guestUa, guestSession.userAgent, 'did-stop-loading after 302 redirect restores WebContents UA without aborting streaming body');

    // 模拟从业务站 302 重定向跳入 accounts.google.com：流结束后 did-stop-loading 同步为 Firefox，且动态关闭网关时立即复位活跃标签
    currentNavUrl = 'https://accounts.google.com/ServiceLogin';
    navGuest.emit('did-navigate', {}, currentNavUrl);
    navGuest.emit('did-stop-loading');
    assert.equal(guestUa, expectedFirefoxUa);

    // 6. 正交开关可一键关闭回退纯白透传，并当场复位仍在认证域的活跃 WebContents UA
    browserHandlers.initialize({ googleAuthGateway: false, cloudflareChallengeGateway: false });
    assert.equal(guestUa, guestSession.userAgent, 'disabling googleAuthGateway immediately resets active auth-overridden guests');
    const bypassedHeaders = sendHeaders({
        url: 'https://accounts.google.com/v3/signin/identifier',
        resourceType: 'mainFrame',
    });
    assert.equal(bypassedHeaders['User-Agent'], chromiumHeaders['User-Agent']);
    assert.equal(bypassedHeaders['sec-ch-ua'], chromiumHeaders['sec-ch-ua']);
    const bypassedTurnstile = sendHeaders({
        url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile',
        resourceType: 'subFrame',
    });
    assert.equal(bypassedTurnstile['User-Agent'], chromiumHeaders['User-Agent']);

    // 恢复默认开启状态
    browserHandlers.initialize();
    browserHandlers.dispose();
});

test('opaque-origin blob:null resources and downloads pass while file-backed blobs stay blocked', () => {
    browserHandlers.initialize();
    const decide = (url) => {
        let result = null;
        guestSession.beforeRequest({ url }, (value) => { result = value; });
        return result.cancel;
    };
    assert.equal(decide('blob:null/2f1e-worker'), false, 'sandboxed iframe / data: document blobs keep working');
    assert.equal(decide('blob:file:///C:/secret'), true);
    assert.equal(browserHandlers.isAllowedDownloadUrl('blob:null/export-1'), true);
    assert.equal(browserHandlers.isAllowedDownloadUrl('blob:file:///C:/x'), false);
    browserHandlers.dispose();
});

test('storage-access covers top-level visits, 302 SSO redirects, and persisted cookies across restarts while rejecting unknown trackers', async () => {
    browserHandlers.initialize();
    assert.equal(browserHandlers.siteOf('https://a.b.example.co.uk/x'), 'example.co.uk');
    assert.equal(browserHandlers.siteOf('https://login.tracker.example/'), 'tracker.example');
    assert.equal(browserHandlers.siteOf('http://127.0.0.1:8188/'), '127.0.0.1');
    assert.equal(browserHandlers.siteOf('file:///C:/x'), '');
    assert.equal(browserHandlers.isAllowedGuestPermission('storage-access', 'https://cdn.never-visited-tracker.example'), false,
        'an embedded third party the user never opened cannot lift cookie partitioning');
    // 用户在侧栏标签里顶层打开或经过 302 SSO 重定向（子域名不同也算同一站点）
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.send = () => {};
    browserHandlers.attachToWindow({ webContents: host });
    const guest = new EventEmitter();
    guest.setWindowOpenHandler = () => {};
    host.emit('did-attach-webview', {}, guest);
    guest.emit('did-navigate', {}, 'https://www.visited-sso.example/home');
    guest.emit('will-redirect', { preventDefault() {} }, 'https://idp.redirect-sso.example/oauth/authorize');
    assert.equal(browserHandlers.isAllowedGuestPermission('storage-access', 'https://auth.visited-sso.example'), true);
    assert.equal(browserHandlers.isAllowedGuestPermission('top-level-storage-access', 'https://auth.visited-sso.example'), true);
    assert.equal(browserHandlers.isAllowedGuestPermission('storage-access', 'https://silent.redirect-sso.example'), true,
        '302 SSO provider in redirect chain is recorded as top-level visited');
    assert.equal(browserHandlers.isAllowedGuestPermission('storage-access', 'http://auth.visited-sso.example'), false, 'plain HTTP still denied');
    // 持久存储不受顶层访问限制
    assert.equal(browserHandlers.isAllowedGuestPermission('persistent-storage', 'https://cdn.never-visited-tracker.example'), true);

    // 模拟重启后持久分区磁盘中已有兄弟子域 Host-Only Cookie：会话初始化预热后同步 checkHandler 与异步 requestHandler 均命中
    guestSession.cookies = {
        get: async (filter = {}) => {
            if (Object.keys(filter).length === 0) {
                return [{ name: 'HOST_SID', value: '1', domain: 'login.corp-sibling.example' }];
            }
            return filter.url === 'https://persisted-login.example' ? [{ name: 'SID', value: '1' }] : [];
        },
    };
    await browserHandlers.warmTopLevelSitesFromCookies(guestSession);
    assert.equal(
        guestSession.checkHandler(null, 'storage-access', 'https://embed.corp-sibling.example'),
        true,
        'synchronous permission check succeeds across sibling subdomains after cookie warmup'
    );
    const askStorageAccess = (requestingUrl) => new Promise((resolve) => {
        guestSession.requestHandler({}, 'storage-access', resolve, { requestingUrl });
    });
    assert.equal(await askStorageAccess('https://persisted-login.example/embed'), true, 'persisted session cookie restores storage-access');
    assert.equal(browserHandlers.isAllowedGuestPermission('storage-access', 'https://sub.persisted-login.example'), true, 'warmed into topLevelSites');
    assert.equal(await askStorageAccess('https://ad-tracker-no-cookie.example/pixel'), false, 'unknown tracker without cookies stays denied');

    // 网络层 onBeforeRequest 在 mainFrame 首跳或早于 did-create-window 的 302 链中同样零遗漏登记顶层站点
    guestSession.beforeRequest({ url: 'https://early-302-idp.example/authorize', resourceType: 'mainFrame' }, () => {});
    guestSession.beforeRequest({ url: 'https://subresource-only.example/pixel.png', resourceType: 'image' }, () => {});
    assert.equal(guestSession.checkHandler(null, 'storage-access', 'https://iframe.early-302-idp.example'), true);
    assert.equal(guestSession.checkHandler(null, 'storage-access', 'https://subresource-only.example'), false);

    delete guestSession.cookies;
    browserHandlers.dispose();
});

test('authenticated HTTP downloads and blob code exports stay in-session while inline-forged binaries are blocked', () => {
    browserHandlers.initialize();
    const host = new EventEmitter();
    host.isDestroyed = () => false;
    host.sent = [];
    host.send = (channel, payload) => host.sent.push([channel, payload]);
    browserHandlers.attachToWindow({ webContents: host });
    const guest = new EventEmitter();
    guest.setWindowOpenHandler = () => {};
    guest.hostWebContents = host;
    host.emit('did-attach-webview', {}, guest);
    const download = (url, filename) => {
        let prevented = false;
        const item = new EventEmitter();
        Object.assign(item, {
            getURL: () => url,
            getFilename: () => filename,
            getSavePath: () => `C:\\Users\\me\\Downloads\\${filename}`,
            setSaveDialogOptions: () => {},
        });
        guestSession.emit('will-download', { preventDefault: () => { prevented = true; } }, item, guest);
        return { prevented, item };
    };
    opened.length = 0;

    // 1. 需 Cookie 鉴权的私有构建包与前端 blob: 导出的 .js/.sh 代码文件均允许在会话内另存为（Chromium 自动打 MOTW）
    guest.emit('input-event', {}, { type: 'mouseDown' });
    const releaseExe = download('https://private-repo.example/releases/app-setup.exe', 'app-setup.exe');
    assert.equal(releaseExe.prevented, false, 'authenticated HTTP binary download stays in-session behind save-as');
    assert.deepEqual(opened, []);

    guest.emit('input-event', {}, { type: 'mouseDown' });
    const exportedJs = download('blob:https://playground.example/1', 'userscript.user.js');
    assert.equal(exportedJs.prevented, false, 'blob: .js code export must not be blocked');

    // 2. 页面用 blob:/data: 在内存中凭空捏造的宿主二进制/脚本木马载体（如 .exe/.hta/.lnk/.vbs）被拦截
    guest.emit('input-event', {}, { type: 'mouseDown' });
    assert.equal(download('blob:https://evil.example/1', 'payload.hta').prevented, true);
    assert.equal(host.sent.at(-1)[1].state, 'blocked');

    // 3. 下载完成后结果回传侧栏；默认保存路径锚定在系统 downloads 目录并剥离跨平台路径穿越
    const path = require('node:path');
    assert.equal(
        browserHandlers.resolveSafeDownloadDefaultPath('../../Startup/evil\\..\\report.pdf', {
            getPath: (key) => (key === 'downloads' ? 'C:\\Users\\me\\Downloads' : ''),
        }),
        path.join('C:\\Users\\me\\Downloads', 'report.pdf'),
        'save-as defaultPath anchors to user Downloads folder and strips traversal segments'
    );
    assert.equal(browserHandlers.sanitizeDownloadFilename('..\\..'), '');

    guest.emit('input-event', {}, { type: 'mouseDown' });
    const ok = download('https://dl.example/report.pdf', 'report.pdf');
    assert.equal(ok.prevented, false);
    ok.item.emit('done', {}, 'completed');
    assert.deepEqual(host.sent.at(-1), ['browser:download-state', { state: 'completed', filename: 'report.pdf' }]);

    // 4. 受控 OAuth 子窗内触发下载时，通过 popupOwnerHosts 精确路由回父标签宿主窗口（即使未注入全局 getMainWindow）
    guest.setWindowOpenHandler = (fn) => { guest.openHandler = fn; };
    host.emit('did-attach-webview', {}, guest);
    const childContents = new EventEmitter();
    const childWindow = Object.assign(new EventEmitter(), {
        webContents: childContents,
        isDestroyed: () => false,
    });
    guest.emit('did-create-window', childWindow);
    childContents.emit('input-event', {}, { type: 'mouseDown' });
    let childPrevented = false;
    const childItem = Object.assign(new EventEmitter(), {
        getURL: () => 'https://idp.example/backup-codes.txt',
        getFilename: () => '../backup-codes.txt',
        getSavePath: () => '',
        setSaveDialogOptions: () => {},
    });
    guestSession.emit('will-download', { preventDefault: () => { childPrevented = true; } }, childItem, childContents);
    assert.equal(childPrevented, false);
    childItem.emit('done', {}, 'completed');
    assert.deepEqual(host.sent.at(-1), ['browser:download-state', { state: 'completed', filename: 'backup-codes.txt' }]);

    browserHandlers.dispose();
});

test('handlers always call back even when Electron objects throw', () => {
    browserHandlers.initialize();
    const throwingContents = {
        isDestroyed: () => false,
        getURL: () => { throw new Error('Render frame was disposed'); },
    };
    let granted = 'not-called';
    guestSession.requestHandler(throwingContents, 'persistent-storage', (value) => { granted = value; }, {});
    assert.equal(granted, false);
    assert.equal(guestSession.checkHandler(throwingContents, 'persistent-storage', '', {}), false);

    const headers = { 'User-Agent': 'Chrome-UA', 'sec-ch-ua': '"Chromium"' };
    const frame = {};
    Object.defineProperty(frame, 'url', { get() { throw new Error('Render frame was disposed'); } });
    let out = null;
    guestSession.beforeSendHeaders({
        url: 'https://www.gstatic.com/x.js',
        resourceType: 'script',
        requestHeaders: headers,
        frame,
        webContents: throwingContents,
    }, (res) => { out = res; });
    assert.deepEqual(out, { requestHeaders: headers }, 'disposed frame falls back to the untouched request');
    browserHandlers.dispose();
});

test('main.js global window-open hook can recognize side-browser popup windows', () => {
    browserHandlers.initialize();
    const make = (props) => ({ isDestroyed: () => false, getType: () => 'window', ...props });
    assert.equal(browserHandlers.isSideBrowserPopupContents(make({ session: guestSession })), true);
    assert.equal(browserHandlers.isSideBrowserPopupContents(make({ session: guestSession, getType: () => 'webview' })), false);
    assert.equal(browserHandlers.isSideBrowserPopupContents(make({ session: {} })), false);
    assert.equal(browserHandlers.isSideBrowserPopupContents(make({ session: guestSession, isDestroyed: () => true })), false);
    assert.equal(browserHandlers.isSideBrowserPopupContents(null), false);
    const fs = require('node:fs');
    const mainSource = fs.readFileSync(require.resolve('../main.js'), 'utf8');
    const hook = mainSource.slice(mainSource.indexOf("app.on('web-contents-created'"), mainSource.indexOf('contents.setWindowOpenHandler(({ url })'));
    assert.match(hook, /browserHandlers\.isSideBrowserPopupContents\(contents\)\) return;/);
    browserHandlers.dispose();
});
