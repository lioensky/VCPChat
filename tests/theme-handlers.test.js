const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

function loadThemeHandlers() {
    const originalLoad = Module._load;
    const handles = new Map();
    const listeners = new Map();
    const createdWindows = [];
    const ipcMain = {
        on(channel, fn) { listeners.set(channel, fn); },
        handle(channel, fn) { handles.set(channel, fn); },
    };
    const nativeTheme = { shouldUseDarkColors: false, themeSource: 'light', on() {} };
    class BrowserWindow extends EventEmitter {
        constructor() {
            super();
            this.destroyed = false;
            this.webContents = makeContents(`themes-${createdWindows.length}`);
            createdWindows.push(this);
        }
        loadFile() {}
        setMenu() {}
        show() {}
        focus() {}
        isDestroyed() { return this.destroyed; }
    }
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return { ipcMain, BrowserWindow, nativeTheme };
        if (request.endsWith('../services/preloadPaths')) {
            return { PRELOAD_ROLES: { UTILITY: 'utility' }, resolveProjectPreload: () => '/tmp/utility-preload.js' };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const modulePath = require.resolve('../modules/ipc/themeHandlers.js');
        delete require.cache[modulePath];
        return { handlers: require(modulePath), handles, listeners, createdWindows };
    } finally {
        Module._load = originalLoad;
    }
}

function makeContents(name, { destroyed = false, crashed = false, throwOnSend = false } = {}) {
    const sent = [];
    return {
        name, sent,
        isDestroyed: () => destroyed,
        isCrashed: () => crashed,
        send(channel, value) {
            if (throwOnSend) throw new Error(`${name} send failed`);
            sent.push({ channel, value });
        },
    };
}

function makeWindow(contents, { destroyed = false } = {}) {
    return { webContents: contents, isDestroyed: () => destroyed };
}

test('theme broadcast reaches windows and embedded views exactly once', () => {
    const { handlers } = loadThemeHandlers();
    const main = makeContents('main');
    const child = makeContents('child');
    const embedded = makeContents('embedded');
    const destroyed = makeContents('destroyed', { destroyed: true });
    const mainWindow = makeWindow(main);
    mainWindow.contentView = { children: [{ webContents: embedded }, { webContents: embedded }, { webContents: destroyed }] };
    handlers.initialize({ mainWindow, openChildWindows: [makeWindow(child), makeWindow(embedded), makeWindow(destroyed)], projectRoot: '/tmp/vcpchat', APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data', settingsManager: null });
    handlers.broadcastThemeUpdate('dark');
    for (const contents of [main, child, embedded]) assert.deepEqual(contents.sent, [{ channel: 'theme-updated', value: 'dark' }], contents.name);
    assert.deepEqual(destroyed.sent, []);
});

test('theme broadcast tolerates destroyed windows and send failures', () => {
    const { handlers } = loadThemeHandlers();
    const main = makeContents('main', { throwOnSend: true });
    const crashed = makeContents('crashed', { crashed: true });
    const destroyed = makeContents('destroyed-window');
    const mainWindow = makeWindow(main);
    mainWindow.contentView = { children: [{ webContents: crashed }] };
    assert.doesNotThrow(() => {
        handlers.initialize({ mainWindow, openChildWindows: [makeWindow(crashed), makeWindow(destroyed, { destroyed: true })], projectRoot: '/tmp/vcpchat', APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data', settingsManager: null });
        handlers.broadcastThemeUpdate('light');
    });
    assert.deepEqual(crashed.sent, []);
    assert.deepEqual(destroyed.sent, []);
});

test('font scale updates deduplicate unrelated setting writes and broadcast across all windows', async () => {
    const { handlers, handles } = loadThemeHandlers();
    const main = makeContents('main');
    const child = makeContents('child');
    const mainWindow = makeWindow(main);
    const settingsManager = new EventEmitter();
    settingsManager.readSettings = async () => ({ appearanceProfile: { fontScale: 'large' } });

    handlers.initialize({
        mainWindow,
        openChildWindows: [makeWindow(child)],
        projectRoot: '/tmp/vcpchat',
        APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data',
        settingsManager,
    });

    assert.equal(handles.has('get-current-font-scale'), false);
    assert.equal(await handlers.getCurrentFontScale(), 'large');
    assert.equal(handlers.getCachedFontScale(), 'large');

    // Saving an unrelated setting with the same fontScale must not emit redundant IPC noise
    settingsManager.emit('settings-updated', { appearanceProfile: { fontScale: 'large' }, sidebarWidth: 320 });
    assert.deepEqual(child.sent, []);

    // Actual change broadcasts once to every live window
    settingsManager.emit('settings-updated', { appearanceProfile: { fontScale: 'small' } });
    assert.equal(handlers.getCachedFontScale(), 'small');
    assert.deepEqual(main.sent, [{ channel: 'appearance-font-scale-updated', value: 'small' }]);
    assert.deepEqual(child.sent, [{ channel: 'appearance-font-scale-updated', value: 'small' }]);

    // External notification without full settings payload must NOT reset fontScale to 'normal'
    settingsManager.readSettings = async () => ({ appearanceProfile: { fontScale: 'small' } });
    settingsManager.emit('settings-external-updated', { source: 'disk', changed: true });
    assert.equal(handlers.getCachedFontScale(), 'small');
    assert.equal(child.sent.length, 1);

    // External settings updates with full settings payload follow the same deduplicated channel
    settingsManager.emit('settings-external-updated', { settings: { appearanceProfile: { fontScale: 'normal' } } });
    assert.equal(handlers.getCachedFontScale(), 'normal');
    assert.deepEqual(child.sent.at(-1), { channel: 'appearance-font-scale-updated', value: 'normal' });

    // Unknown or broken settings gracefully normalize to 'normal'
    assert.equal(handlers.resolveFontScale({ appearanceProfile: { fontScale: 'huge' } }), 'normal');
    settingsManager.readSettings = async () => { throw new Error('disk read failed'); };
    assert.equal(await handlers.getCurrentFontScale(), 'normal');
});

test('closing themes window preserves shared openChildWindows reference for subsequent child windows', () => {
    const { handlers, listeners, createdWindows } = loadThemeHandlers();
    const mainWindow = makeWindow(makeContents('main'));
    const sharedChildWindows = [];
    handlers.initialize({
        mainWindow,
        openChildWindows: sharedChildWindows,
        projectRoot: '/tmp/vcpchat',
        APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data',
        settingsManager: null,
    });

    listeners.get('open-themes-window')();
    assert.equal(createdWindows.length, 1);
    assert.equal(sharedChildWindows.length, 1);

    createdWindows[0].destroyed = true;
    createdWindows[0].emit('closed');
    assert.equal(sharedChildWindows.length, 0);

    // Child window opened AFTER themesWindow closed must still receive broadcasts
    const laterChild = makeContents('topic-library');
    sharedChildWindows.push(makeWindow(laterChild));
    handlers.broadcastThemeUpdate('large', 'appearance-font-scale-updated');
    assert.deepEqual(laterChild.sent, [{ channel: 'appearance-font-scale-updated', value: 'large' }]);
});

test('font scale reads resist concurrent slow-read rollback and re-bind cleanly on re-initialize', async () => {
    const { handlers } = loadThemeHandlers();
    const mainWindow = makeWindow(makeContents('main'));
    const sm1 = new EventEmitter();
    const resolvers = [];
    sm1.readSettings = () => new Promise(resolve => { resolvers.push(resolve); });

    handlers.initialize({
        mainWindow,
        openChildWindows: [],
        projectRoot: '/tmp/vcpchat',
        APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data',
        settingsManager: sm1,
    });

    // Trigger a second concurrent read (fast) while initial warm-up read (slow) is still pending
    const fastRead = handlers.getCurrentFontScale();
    assert.equal(resolvers.length, 2);
    resolvers[1]({ appearanceProfile: { fontScale: 'large' } });
    assert.equal(await fastRead, 'large');
    // Stale slow read resolving later must not roll back 'large' to 'small'
    resolvers[0]({ appearanceProfile: { fontScale: 'small' } });
    await Promise.resolve();
    assert.equal(handlers.getCachedFontScale(), 'large');

    // A pending read must also yield to a live settings-updated event
    const slowRead = handlers.getCurrentFontScale();
    sm1.emit('settings-updated', { appearanceProfile: { fontScale: 'small' } });
    resolvers[2]({ appearanceProfile: { fontScale: 'large' } });
    assert.equal(await slowRead, 'small');
    assert.equal(handlers.getCachedFontScale(), 'small');

    // Re-initializing with a new settingsManager detaches old listeners and binds the new one
    const sm2 = new EventEmitter();
    sm2.readSettings = async () => ({ appearanceProfile: { fontScale: 'small' } });
    handlers.initialize({
        mainWindow,
        openChildWindows: [],
        projectRoot: '/tmp/vcpchat',
        APP_DATA_ROOT_IN_PROJECT: '/tmp/vcpchat-data',
        settingsManager: sm2,
    });
    assert.equal(sm1.listenerCount('settings-updated'), 0);
    assert.equal(sm1.listenerCount('settings-external-updated'), 0);
    sm1.emit('settings-updated', { appearanceProfile: { fontScale: 'large' } });
    assert.equal(handlers.getCachedFontScale(), 'small');
    sm2.emit('settings-updated', { appearanceProfile: { fontScale: 'large' } });
    assert.equal(handlers.getCachedFontScale(), 'large');
});
