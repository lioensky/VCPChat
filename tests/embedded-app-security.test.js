const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const {
    MAX_DETACH_COORDINATE,
    normalizeEmbeddedAction,
    normalizeDetachPoint,
} = require('../modules/services/embeddedAppSessionManager.js');

test('embedded actions are restricted to the local application allowlist', () => {
    assert.equal(normalizeEmbeddedAction('open-notes-window'), 'open-notes-window');
    assert.equal(normalizeEmbeddedAction(null, { optional: true }), null);
    assert.throws(() => normalizeEmbeddedAction('open-arbitrary-window'), /无效/);
    assert.throws(() => normalizeEmbeddedAction({ action: 'open-notes-window' }), /无效/);
});

test('detach coordinates are finite, rounded and bounded', () => {
    assert.deepEqual(normalizeDetachPoint({ x: 10.4, y: -20.6 }), { x: 10, y: -21 });
    assert.equal(normalizeDetachPoint({ x: Infinity, y: 0 }), null);
    assert.equal(normalizeDetachPoint({ x: MAX_DETACH_COORDINATE + 1, y: 0 }), null);
    assert.equal(normalizeDetachPoint(null), null);
});

test('embedded sessions keep child presentation policy independent from main settings', () => {
    const source = fs.readFileSync(require.resolve('../modules/services/embeddedAppSessionManager.js'), 'utf8');
    assert.doesNotMatch(source, /settings-updated|ui-mode-updated/,
        'canonical main settings must not change the presentation of existing child sessions');
    assert.match(source, /const uiMode = 'classic'/,
        'unmigrated embedded business pages must keep their explicit Classic policy');
});

test('embedded session manager bounds its view pool and preserves the active native view', async () => {
    const originalLoad = Module._load;
    const nativeCalls = [];
    class FakeWebContents extends EventEmitter {
        constructor() { super(); this.destroyed = false; }
        isDestroyed() { return this.destroyed; }
        isCrashed() { return false; }
        setWindowOpenHandler() {}
        async loadURL() {}
        send() {}
        close() { this.destroyed = true; queueMicrotask(() => this.emit('destroyed')); }
        stop() {}
    }
    class FakeView {
        static instances = [];
        constructor(options) { this.prefs = options.webPreferences; this.webContents = new FakeWebContents(); this.visible = false; FakeView.instances.push(this); }
        setBackgroundColor() {}
        setVisible(value) { this.visible = value; nativeCalls.push(['visible', this, value]); }
        setBounds(bounds) { this.bounds = { ...bounds }; }
    }
    Module._load = function loadWithElectronMock(request, parent, isMain) {
        if (request === 'electron') return {
            WebContentsView: FakeView,
            app: { getAppPath: () => process.cwd() },
            shell: { openExternal: async () => {} },
            screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 900 } }) },
        };
        return originalLoad.call(this, request, parent, isMain);
    };
    const modulePath = require.resolve('../modules/services/embeddedAppSessionManager.js');
    delete require.cache[modulePath];
    let manager;
    let mainWindow;
    try {
        let contentBounds = { width: 1200, height: 900 };
        mainWindow = new EventEmitter();
        mainWindow.isDestroyed = () => false;
        mainWindow.getContentBounds = () => ({ ...contentBounds });
        mainWindow.webContents = new FakeWebContents();
        mainWindow.webContents.getZoomFactor = () => 1.25;
        mainWindow.contentView = {
            addChildView(view) { nativeCalls.push(['add', view]); },
            removeChildView(view) { nativeCalls.push(['remove', view]); },
        };
        const { createEmbeddedAppSessionManager, MAX_EMBEDDED_SESSIONS } = require(modulePath);
        const powerMonitor = new EventEmitter();
        const embeddedPlugins = new Map();
        manager = createEmbeddedAppSessionManager({
            embeddedPlugins,
            mainWindow,
            powerMonitor,
            launchStandalone: async () => ({ success: true }),
        });
        const actions = [
            'open-notes-window', 'open-note-mini-window', 'open-translator-window',
            'open-memo-window', 'open-forum-window', 'open-log-window',
            'open-themes-window',
        ];
        for (const action of actions.slice(0, MAX_EMBEDDED_SESSIONS)) {
            assert.equal((await manager.create(action)).success, true);
        }
        const overflow = await manager.create(actions[MAX_EMBEDDED_SESSIONS]);
        assert.equal(overflow.success, false);
        assert.match(overflow.error, /最多同时打开/);
        assert.equal((await manager.create(actions[0])).reused, true);
        assert.equal(manager.activate(actions[0]).success, true);
        assert.equal(FakeView.instances[0].visible, true);
        nativeCalls.length = 0;
        assert.equal(manager.activate(actions[0]).success, true);
        assert.deepEqual(nativeCalls.filter(([, view]) => view === FakeView.instances[0]), [
            ['visible', FakeView.instances[0], true],
        ], 'repeated activation must neither hide nor detach/re-add the target view');
        assert.ok(FakeView.instances.slice(1).every(view => view.visible === false));
        nativeCalls.length = 0;
        assert.equal(manager.activate(actions[1]).success, true);
        assert.equal(FakeView.instances[0].visible, false);
        assert.deepEqual(nativeCalls.filter(([, view]) => view === FakeView.instances[1]), [
            ['remove', FakeView.instances[1]],
            ['add', FakeView.instances[1]],
            ['visible', FakeView.instances[1], true],
        ], 'switching sessions must reorder the new target without first hiding it');
        assert.equal(manager.activate(actions[0]).success, true);
        assert.equal(manager.setBounds(actions[0], { x: 0, y: 35.2, width: 960, height: 684.8 }).success, true);
        assert.deepEqual(FakeView.instances[0].bounds, { x: 0, y: 44, width: 1200, height: 856 });
        contentBounds = { width: 1600, height: 1000 };
        mainWindow.emit('resize');
        assert.deepEqual(FakeView.instances[0].bounds, { x: 0, y: 44, width: 1600, height: 956 });
        powerMonitor.emit('suspend');
        assert.equal(FakeView.instances[0].visible, false);
        powerMonitor.emit('resume');
        assert.equal(FakeView.instances[0].visible, true);
        await manager.closeAll();
        let released = 0;
        const key = 'plugin-sample';
        const entry = { url: 'file:///sample.html', preload: 'sample.js', attach: () => () => released++ };
        embeddedPlugins.set(key, entry);
        assert.equal((await manager.create(key)).success, true);
        assert.equal(FakeView.instances.at(-1).prefs.sandbox, true);
        assert.equal((await manager.create(key)).reused, true);
        assert.equal((await manager.detach(key, { x: 1, y: 2 })).success, false);
        assert.equal(released, 0);
        entry.open = () => true;
        assert.equal((await manager.detach(key, { x: 1, y: 2 })).success, true);
        assert.equal(released, 1);
    } finally {
        mainWindow?.emit('closed');
        await manager?.closeAll();
        Module._load = originalLoad;
        delete require.cache[modulePath];
    }
});

test('reactivating a hidden top-most embedded view skips redundant detach and refreshes composition next frame', async () => {
    const originalLoad = Module._load;
    const nativeCalls = [];
    class FakeWebContents extends EventEmitter {
        constructor() { super(); this.destroyed = false; this.invalidations = 0; }
        isDestroyed() { return this.destroyed; }
        isCrashed() { return false; }
        setWindowOpenHandler() {}
        async loadURL() {}
        send() {}
        focus() {}
        invalidate() { this.invalidations += 1; }
        close() { this.destroyed = true; queueMicrotask(() => this.emit('destroyed')); }
        stop() {}
    }
    class FakeView {
        static instances = [];
        constructor() { this.webContents = new FakeWebContents(); this.visible = false; FakeView.instances.push(this); }
        setBackgroundColor() {}
        setVisible(value) { this.visible = value; nativeCalls.push(['visible', this, value]); }
        setBounds(bounds) { this.bounds = { ...bounds }; nativeCalls.push(['bounds', this]); }
    }
    Module._load = function loadWithElectronMock(request, parent, isMain) {
        if (request === 'electron') return {
            WebContentsView: FakeView,
            app: { getAppPath: () => process.cwd() },
            shell: { openExternal: async () => {} },
            screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 900 } }) },
        };
        return originalLoad.call(this, request, parent, isMain);
    };
    const modulePath = require.resolve('../modules/services/embeddedAppSessionManager.js');
    delete require.cache[modulePath];
    let manager;
    let mainWindow;
    try {
        const children = [];
        mainWindow = new EventEmitter();
        mainWindow.isDestroyed = () => false;
        mainWindow.getContentBounds = () => ({ width: 1280, height: 800 });
        mainWindow.webContents = new FakeWebContents();
        mainWindow.contentView = {
            children,
            addChildView(view) { children.push(view); nativeCalls.push(['add', view]); },
            removeChildView(view) {
                const idx = children.indexOf(view);
                if (idx >= 0) children.splice(idx, 1);
                nativeCalls.push(['remove', view]);
            },
        };
        const { createEmbeddedAppSessionManager } = require(modulePath);
        manager = createEmbeddedAppSessionManager({
            mainWindow,
            launchStandalone: async () => ({ success: true }),
        });
        assert.equal((await manager.create('open-task-window')).success, true);
        const taskView = FakeView.instances[0];
        assert.equal(manager.activate('open-task-window').success, true);
        assert.equal(manager.activate(null).success, true);
        assert.equal(taskView.visible, false);

        nativeCalls.length = 0;
        const beforeInvalidate = taskView.webContents.invalidations;
        assert.equal(manager.activate('open-task-window').success, true);
        assert.equal(taskView.visible, true);
        assert.equal(nativeCalls.some(([op]) => op === 'remove' || op === 'add'), false,
            'already top-most child view should not be detached and re-added when returning from home');
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(taskView.webContents.invalidations >= beforeInvalidate + 2,
            'returning from hidden state must trigger immediate and next-frame compositor invalidation');
    } finally {
        mainWindow?.emit('closed');
        await manager?.closeAll();
        Module._load = originalLoad;
        delete require.cache[modulePath];
    }
});
