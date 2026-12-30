'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '../TopicLibrarymodules');

test('window shows real speaker avatar, follows sidebar, and submits frozen cross-page IDs', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);
    const calls = [];
    let publishSort;
    const preferences = { current: 'group:g1', mode: 'manual', preferred: 'created', pins: [['t1', 0]], overrides: [] };
    let started;
    const previewTitle = '<img src=x>';
    const stickerText = `AI only <img src="http://example.test/images/小克表情包/害羞捂脸.png" width="125"> <IMG alt="src='fake'" SRC='http://example.test/images/%E8%A1%A8%E6%83%85%E5%8C%85/%E8%B4%B4%E8%B4%B4.gif?v=2'> <img src="/photos/cat.png">`;
    const displayedText = 'AI only [表情:害羞捂脸] [表情:贴贴] <img src="/photos/cat.png">';
    const rows = [{ role: 'assistant', speakerId: 'a1', text: stickerText }, { role: 'user', text: 'first real user' }];
    window.topicLibrary = {
        owners: async () => ({ owners: [{ itemType: 'agent', itemId: 'a1', name: 'Kerr', avatar: 'file:///avatars/kerr.png' },
            { itemType: 'group', itemId: 'g1', name: 'Test Group' }],
        initialScope: { itemType: 'group', itemId: 'g1' }, sortPreferences: preferences, userAvatar: 'file:///avatars/user.png' }),
        onSortChanged: cb => { publishSort = cb; },
        onOwnerChanged() {},
        categories: async () => [],
        classificationStatus: async () => null,
        query: async request => { calls.push(request); return { page: request.page, total: 100,
            items: [{ id: `t${request.page}`, title: previewTitle, status: 'ready', rows }] }; },
        preview: async () => ({ status: 'ready', rows }),
        select: async () => ['t1', 't2', 't3'],
        startBatch: async request => { started = request; return null; },
        batchStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    assert.equal(calls.at(-1).itemType, 'group');
    assert.equal(calls.at(-1).sortMode, 'manual');
    assert.equal(calls.at(-1).pins[0][0], 't1');
    assert.equal($('cards').querySelector('.card strong').textContent, previewTitle);
    assert.deepEqual([...$('cards').querySelectorAll('img')].map(img => img.src), ['file:///avatars/kerr.png', 'file:///avatars/user.png']);
    $('cards').querySelector('.card').click();
    await tick();
    assert.equal($('cards').querySelector('.floor-text').textContent, displayedText);
    assert.equal($('preview').querySelector('.floor-text').textContent, displayedText);
    assert.equal(rows[0].text, stickerText);
    publishSort({ ...preferences, mode: 'activity' });
    await tick();
    assert.equal(calls.at(-1).sortMode, 'activity');
    $('sort').value = 'created';
    $('sort').dispatchEvent(new window.Event('change'));
    await tick();
    publishSort({ ...preferences, mode: 'manual' });
    await tick();
    assert.equal(calls.at(-1).sortMode, 'created');
    $('select-page').click();
    $('next').click();
    await tick();
    assert.match($('selection-count').textContent, /已选 1/);
    $('select-page').click();
    $('generate').click();
    await tick();
    assert.deepEqual(Array.from(started.topicIds), ['t1', 't2']);
    $('select-all').click();
    await tick();
    assert.match($('selection-count').textContent, /已选 3/);
    $('owner').value = '0';
    $('owner').dispatchEvent(new window.Event('change'));
    await tick();
    assert.match($('selection-count').textContent, /已选 0/);
    assert.equal(calls.at(-1).sortMode, 'created');
});

test('window distinguishes classified vs unmatched JEV counts, preview hints, and unmatched card badges', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);
    window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.open = true; };
    window.HTMLDialogElement.prototype.close ??= function close() { this.open = false; };
    window.topicLibrary = {
        owners: async () => ({ owners: [{ itemType: 'agent', itemId: 'a1', name: '星阑' }],
            initialScope: { itemType: 'agent', itemId: 'a1' }, sortPreferences: null, userAvatar: null }),
        onSortChanged() {},
        onOwnerChanged() {},
        categories: async () => [{ id: 'c1', name: '华空城工程', color: '#4f86f7' }],
        classificationStatus: async () => ({
            id: 'job-1',
            state: 'finished',
            scope: { itemType: 'agent', itemId: 'a1' },
            counts: { pending: 0, done: 5, classified: 3, unmatched: 2, skipped: 1, failed: 0 },
            failures: [],
        }),
        classificationPreview: async () => ({
            options: ['华空城工程'],
            counts: { ready: 2, needsOutline: 0, empty: 1, classified: 0, missing: 0 },
            previouslyUnmatched: 2,
            samples: ['### 用户\n> 示例'],
            token: 'tok-1',
        }),
        query: async () => ({
            page: 1,
            total: 3,
            items: [
                { id: 't1', title: '已分话题', status: 'ready', categoryId: 'c1', jevUnmatched: false, rows: [] },
                { id: 't2', title: '跨界话题', status: 'ready', categoryId: null, jevUnmatched: true, rows: [] },
                { id: 't3', title: '新建话题', status: 'empty', categoryId: null, jevUnmatched: false, rows: [] },
            ],
        }),
        preview: async () => ({ status: 'ready', rows: [] }),
        select: async () => ['t2', 't3'],
        batchStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    await tick();
    assert.match($('jev-status').textContent, /归入分类 3，判为无匹配 2，待处理 0，跳过 1，失败 0/);
    const cards = [...$('cards').querySelectorAll('.card')];
    assert.equal(cards[0].querySelector('.category-badge')?.textContent, '华空城工程');
    assert.equal(cards[0].querySelector('.category-badge-unmatched'), null);
    assert.equal(cards[1].querySelector('.category-badge-unmatched')?.textContent, 'JEV 判无匹配');
    assert.equal(cards[2].querySelector('.category-badge'), null);

    $('select-page').click();
    $('jev-preview').click();
    await tick();
    assert.match($('jev-counts').textContent, /就绪 2；待补 0（其中 2 项曾判无匹配）；空摘要 1/);
});

test('window applies query theme/fontScale immediately, guards against stale owners() race, and validates stylesheet revisions', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
        url: 'file:///TopicLibrarymodules/index.html?theme=light&fontScale=large',
        runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);
    let pushTheme;
    let pushStylesheet;
    let pushFontScale;
    let resolveOwners;
    window.topicLibrary = {
        isMac: true,
        owners: () => new Promise(resolve => { resolveOwners = resolve; }),
        onThemeUpdated: cb => { pushTheme = cb; },
        onThemeStylesheetUpdated: cb => { pushStylesheet = cb; },
        onFontScaleUpdated: cb => { pushFontScale = cb; },
        onSortChanged() {},
        onOwnerChanged() {},
        batchStatus: async () => null,
        classificationStatus: async () => null,
    };

    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    // Applied synchronously before owners() resolves (prevents FOUC)
    assert.equal(window.document.body.classList.contains('light-theme'), true);
    assert.equal(window.document.body.classList.contains('mac-titlebar'), true);
    assert.equal(window.document.documentElement.dataset.vcpFontScale, 'large');

    // Live updates arriving while owners() is in flight must win over stale owners() payload
    pushTheme('dark');
    pushFontScale('small');
    resolveOwners({
        owners: [],
        initialScope: null,
        sortPreferences: null,
        userAvatar: null,
        themeMode: 'light',
        fontScale: 'large',
    });
    await tick();
    assert.equal(window.document.body.classList.contains('light-theme'), false);
    assert.equal(window.document.documentElement.dataset.vcpFontScale, 'small');

    // Stylesheet hot-reload accepts only positive safe integers
    const baseHref = $('topic-theme').getAttribute('href');
    pushStylesheet('42;injected');
    assert.equal($('topic-theme').getAttribute('href'), baseHref);
    pushStylesheet(0);
    assert.equal($('topic-theme').getAttribute('href'), baseHref);
    pushStylesheet(-5);
    assert.equal($('topic-theme').getAttribute('href'), baseHref);
    pushStylesheet(123456);
    assert.equal($('topic-theme').getAttribute('href'), '../styles/themes.css?v=123456');
});

test('window ignores invalid query and invalid live payloads so authoritative owners() still applies', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
        url: 'file:///TopicLibrarymodules/index.html?theme=invalid&fontScale=huge',
        runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    let pushTheme;
    let pushFontScale;
    let resolveOwners;
    window.topicLibrary = {
        owners: () => new Promise(resolve => { resolveOwners = resolve; }),
        onThemeUpdated: cb => { pushTheme = cb; },
        onFontScaleUpdated: cb => { pushFontScale = cb; },
        onSortChanged() {},
        onOwnerChanged() {},
        batchStatus: async () => null,
        classificationStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    assert.equal(window.document.body.classList.contains('light-theme'), false);
    assert.equal(window.document.documentElement.dataset.vcpFontScale, undefined);

    // Invalid live payloads while owners() is pending must not block owners() authority
    pushTheme('sepia');
    pushFontScale('giant');
    resolveOwners({
        owners: [],
        initialScope: null,
        sortPreferences: null,
        userAvatar: null,
        themeMode: 'light',
        fontScale: 'large',
    });
    await tick();
    assert.equal(window.document.body.classList.contains('light-theme'), true);
    assert.equal(window.document.documentElement.dataset.vcpFontScale, 'large');
});

test('window preserves initial query theme and fontScale even when owners() fails', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
        url: 'file:///TopicLibrarymodules/index.html?theme=light&fontScale=large',
        runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    window.topicLibrary = {
        owners: async () => { throw new Error('owners scan failed'); },
        onThemeUpdated() {},
        onFontScaleUpdated() {},
        onSortChanged() {},
        onOwnerChanged() {},
        batchStatus: async () => null,
        classificationStatus: async () => null,
    };
    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    assert.equal(window.document.body.classList.contains('light-theme'), true);
    assert.equal(window.document.documentElement.dataset.vcpFontScale, 'large');
    assert.equal(window.document.getElementById('status').textContent, 'owners scan failed');
});

test('topic-library preload binds shared font-scale channel and returns working disposers', () => {
    const { EventEmitter } = require('node:events');
    const Module = require('node:module');
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = async () => null;
    let exposedApi = null;

    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
            return {
                contextBridge: { exposeInMainWorld: (_name, api) => { exposedApi = api; } },
                ipcRenderer,
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const preloadPath = require.resolve('../preloads/topic-library.js');
        delete require.cache[preloadPath];
        require(preloadPath);
    } finally {
        Module._load = originalLoad;
    }

    assert.ok(exposedApi);
    assert.equal(typeof exposedApi.isMac, 'boolean');
    const seen = [];
    const unsubscribe = exposedApi.onFontScaleUpdated(scale => seen.push(scale));
    assert.equal(typeof unsubscribe, 'function');
    ipcRenderer.emit('appearance-font-scale-updated', {}, 'large');
    unsubscribe();
    ipcRenderer.emit('appearance-font-scale-updated', {}, 'small');
    assert.deepEqual(seen, ['large']);
    assert.equal(ipcRenderer.listenerCount('appearance-font-scale-updated'), 0);
    assert.doesNotThrow(() => exposedApi.onThemeUpdated(null)());
});

test('topicLibraryHandlers passes initial theme/fontScale query, restores minimized window, and re-inherits zoom after close/reopen', async t => {
    const { EventEmitter } = require('node:events');
    const Module = require('node:module');
    const os = require('node:os');

    const ipcOn = new Map();
    const ipcHandles = new Map();
    const nativeTheme = new EventEmitter();
    nativeTheme.shouldUseDarkColors = false;
    const createdWindows = [];

    let failNextLoad = false;
    class FakeBrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.destroyed = false;
            this.minimized = false;
            this.maximized = false;
            this.visible = true;
            this.bounds = {
                x: Number.isFinite(options.x) ? options.x : 100,
                y: Number.isFinite(options.y) ? options.y : 100,
                width: options.width,
                height: options.height,
            };
            this.restored = 0;
            this.shown = 0;
            this.focused = 0;
            this.maximizeCalls = 0;
            this.loadedFile = null;
            this.overlayUpdates = [];
            this.webContents = new EventEmitter();
            this.webContents.mainFrame = {};
            this.webContents.zoomFactor = 1;
            this.webContents.isDestroyed = () => this.destroyed;
            this.webContents.getZoomFactor = () => this.webContents.zoomFactor;
            this.webContents.setZoomFactor = value => { this.webContents.zoomFactor = value; };
            this.webContents.setWindowOpenHandler = () => {};
            this.webContents.send = () => {};
            createdWindows.push(this);
        }
        setMenu() {}
        setTitleBarOverlay(config) { this.overlayUpdates.push(config); }
        isDestroyed() { return this.destroyed; }
        isMinimized() { return this.minimized; }
        isMaximized() { return this.maximized; }
        isVisible() { return this.visible; }
        getNormalBounds() { return { ...this.bounds }; }
        getBounds() { return { ...this.bounds }; }
        maximize() { this.maximized = true; this.maximizeCalls += 1; }
        restore() { this.minimized = false; this.restored += 1; }
        show() { this.visible = true; this.shown += 1; }
        focus() { this.focused += 1; }
        destroy() {
            if (this.destroyed) return;
            this.destroyed = true;
            this.emit('closed');
        }
        loadFile(filePath, options) {
            this.loadedFile = { filePath, options };
            if (failNextLoad) {
                failNextLoad = false;
                return Promise.reject(new Error('load failed'));
            }
            return Promise.resolve();
        }
    }

    const mainWindow = {
        isDestroyed: () => false,
        webContents: {
            mainFrame: {},
            zoomFactor: 1.2,
            isDestroyed: () => false,
            getZoomFactor() { return this.zoomFactor; },
            send() {},
        },
    };

    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
            return {
                BrowserWindow: FakeBrowserWindow,
                nativeTheme,
                screen: {
                    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
                },
                ipcMain: {
                    on: (channel, fn) => ipcOn.set(channel, fn),
                    handle: (channel, fn) => ipcHandles.set(channel, fn),
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    const cachedModules = [
        '../modules/ipc/topicLibraryHandlers.js',
        '../modules/services/childWindowSupport.js',
        '../modules/ipc/themeHandlers.js',
    ].map(target => require.resolve(target));
    let initializeTopicLibrary;
    try {
        for (const resolved of cachedModules) delete require.cache[resolved];
        ({ initializeTopicLibrary } = require('../modules/ipc/topicLibraryHandlers.js'));
    } finally {
        Module._load = originalLoad;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-lib-window-'));
    t.after(() => {
        for (const resolved of cachedModules) delete require.cache[resolved];
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const openChildWindows = [];
    initializeTopicLibrary({
        getMainWindow: () => mainWindow,
        agentDir: path.join(tmpDir, 'Agents'),
        groupDir: path.join(tmpDir, 'Groups'),
        userAvatarFile: null,
        historyQueue: {},
        statePath: path.join(tmpDir, 'outline.json'),
        agentConfigManager: {},
        jev: null,
        archiveHost: {},
        openChildWindows,
        getFontScale: async () => 'large',
        getInitialFontScale: () => 'large',
    });

    const openHandler = ipcOn.get('open-topic-library');
    const mainEvent = { sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame };
    openHandler(mainEvent, { itemType: 'agent', itemId: 'a1' }, null);

    assert.equal(createdWindows.length, 1);
    const first = createdWindows[0];
    assert.deepEqual(first.loadedFile.options, { query: { theme: 'light', fontScale: 'large' } });
    first.webContents.emit('dom-ready');
    assert.equal(first.webContents.zoomFactor, 1.2);

    // owners() returns authoritative themeMode and fontScale
    const ownersHandler = ipcHandles.get('topic-library:owners');
    const payload = await ownersHandler({ sender: first.webContents, senderFrame: first.webContents.mainFrame });
    assert.equal(payload.themeMode, 'light');
    assert.equal(payload.fontScale, 'large');

    // Minimized window is restored when reopened from main window
    first.minimized = true;
    openHandler(mainEvent, { itemType: 'agent', itemId: 'a1' }, null);
    assert.equal(createdWindows.length, 1);
    assert.equal(first.restored, 1);
    assert.equal(first.focused, 1);

    // Closing cleans up listeners and reopening inherits latest main window zoom
    first.destroyed = true;
    first.emit('closed');
    assert.equal(openChildWindows.length, 0);
    if (process.platform !== 'darwin') {
        assert.equal(nativeTheme.listenerCount('updated'), 0);
    }

    mainWindow.webContents.zoomFactor = 1.4;
    openHandler(mainEvent, { itemType: 'agent', itemId: 'a1' }, null);
    assert.equal(createdWindows.length, 2);
    const second = createdWindows[1];
    second.webContents.emit('dom-ready');
    assert.equal(second.webContents.zoomFactor, 1.4);

    // Failed loadFile cleans up window and openChildWindows without leaking
    second.destroy();
    assert.equal(openChildWindows.length, 0);
    failNextLoad = true;
    const origError = console.error;
    console.error = () => {};
    try {
        openHandler(mainEvent, { itemType: 'agent', itemId: 'a1' }, null);
        await tick();
    } finally {
        console.error = origError;
    }
    assert.equal(createdWindows.length, 3);
    assert.equal(createdWindows[2].isDestroyed(), true);
    assert.equal(openChildWindows.length, 0);

    // Persisted window bounds are restored on next open (including maximized flag)
    fs.writeFileSync(
        path.join(tmpDir, 'window-bounds.json'),
        JSON.stringify({ x: 180, y: 120, width: 1280, height: 840, maximized: true }),
    );
    openHandler(mainEvent, { itemType: 'agent', itemId: 'a1' }, null);
    assert.equal(createdWindows.length, 4);
    const restoredWin = createdWindows[3];
    assert.equal(restoredWin.options.width, 1280);
    assert.equal(restoredWin.options.height, 840);
    assert.equal(restoredWin.options.x, 180);
    assert.equal(restoredWin.options.y, 120);
    restoredWin.emit('ready-to-show');
    assert.equal(restoredWin.maximizeCalls, 1);
    assert.equal(restoredWin.shown, 1);
    restoredWin.destroy();
});

test('pagination keeps cards mounted during fetch, anchors pagination viewport position, and rolls back page on error', async t => {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const $ = id => window.document.getElementById(id);

    const pageHeightByCardId = { 'p1-t1': 2000, 'p2-t1': 2450, 'p3-t1': 1800 };
    const currentCardsHeight = () => {
        const firstCardId = $('cards').querySelector('[data-topic]')?.dataset.topic;
        return firstCardId ? (pageHeightByCardId[firstCardId] ?? 0) : 0;
    };
    const pagination = window.document.querySelector('.pagination');
    window.document.body.scrollTop = 1800;
    pagination.getBoundingClientRect = () => {
        const height = currentCardsHeight();
        return {
            top: height - window.document.body.scrollTop,
            bottom: height - window.document.body.scrollTop + 40,
        };
    };

    let pendingResolve = null;
    let shouldFail = false;
    window.topicLibrary = {
        owners: async () => ({
            owners: [{ itemType: 'agent', itemId: 'a1', name: 'Nova' }],
            initialScope: { itemType: 'agent', itemId: 'a1' },
            sortPreferences: null,
            userAvatar: null,
        }),
        onSortChanged() {},
        onOwnerChanged() {},
        categories: async () => [],
        batchStatus: async () => null,
        classificationStatus: async () => null,
        query: request => new Promise((resolve, reject) => {
            if (shouldFail) {
                shouldFail = false;
                reject(new Error('disk busy'));
                return;
            }
            if (request.page === 1) {
                resolve({
                    page: 1,
                    total: 150,
                    items: [{ id: 'p1-t1', title: 'Page 1 Topic', status: 'ready', rows: [] }],
                });
                return;
            }
            pendingResolve = () => {
                resolve({
                    page: request.page,
                    total: 150,
                    items: [{ id: `p${request.page}-t1`, title: `Page ${request.page} Topic`, status: 'ready', rows: [] }],
                });
            };
        }),
    };

    window.eval(fs.readFileSync(path.join(root, 'library.js'), 'utf8'));
    await tick();
    await tick();
    assert.equal($('cards').children.length, 1);
    assert.equal($('page').textContent, '1 / 3');

    // Click next: cards must stay mounted while query is in flight (no height collapse to top)
    window.document.body.scrollTop = 1500;
    const beforeAnchorTop = pagination.getBoundingClientRect().top;
    $('next').click();
    assert.equal($('cards').children.length, 1);
    assert.equal($('cards').querySelector('strong').textContent, 'Page 1 Topic');
    assert.equal(window.document.body.scrollTop, 1500);

    // Resolve page 2 with taller list: scrollTop shifts by exact delta so pagination stays pinned
    pendingResolve();
    await tick();
    assert.equal($('page').textContent, '2 / 3');
    assert.equal($('cards').querySelector('strong').textContent, 'Page 2 Topic');
    assert.equal(pagination.getBoundingClientRect().top, beforeAnchorTop);
    assert.equal(window.document.body.scrollTop, 1950);

    // Failed next-page request rolls page back so subsequent click still targets page 3
    shouldFail = true;
    $('next').click();
    await tick();
    assert.equal($('status').textContent, 'disk busy');
    $('next').click();
    pendingResolve();
    await tick();
    assert.equal($('page').textContent, '3 / 3');
});
