import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { FLOOR_SHIFT_NOTICE } = require('../modules/services/textViewerSession.js');
const { DEFAULT_FILE_NAME, CASCADE_OFFSET_PX } = require('../modules/services/textViewerRestoreStore.js');

async function makeTempDir(prefix = 'vcp-tv-restore-e2e-') {
    return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeJson(filePath, data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function createHarness({
    userDataDir,
    agentDir,
    appDataRoot,
    settingsRef,
    queue,
    isQuittingRef,
    displaysRef,
    nativeThemeState = { shouldUseDarkColors: true },
    autoInitialize = true,
}) {
    const handlers = new Map();
    const listeners = new Map();
    const createdWindows = [];
    const nativeTheme = new EventEmitter();
    Object.defineProperty(nativeTheme, 'shouldUseDarkColors', {
        get: () => nativeThemeState.shouldUseDarkColors,
        set: (v) => { nativeThemeState.shouldUseDarkColors = Boolean(v); },
    });

    class RichFakeBrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this._destroyed = false;
            this._visible = false;
            this._maximized = false;
            this._bounds = {
                x: Number.isFinite(options?.x) ? options.x : 100,
                y: Number.isFinite(options?.y) ? options.y : 100,
                width: options?.width || 800,
                height: options?.height || 700,
            };
            this.callLog = [];
            this.webContents = new EventEmitter();
            this.webContents._crashed = false;
            this.webContents._loading = false;
            this.webContents._execHandler = async () => null;
            this.webContents.isDestroyed = () => this._destroyed;
            this.webContents.isCrashed = () => this.webContents._crashed;
            this.webContents.isLoadingMainFrame = () => this.webContents._loading;
            this.webContents.executeJavaScript = (code, userGesture) => this.webContents._execHandler(code, userGesture);
            this.webContents.mainFrame = { detached: false, url: '' };
            this.webContents.getType = () => 'window';
            this.webContents.getURL = () => this.webContents.mainFrame.url;
            this.webContents.getZoomFactor = () => 1;
            this.webContents.setZoomFactor = () => {};
            this.webContents.setWindowOpenHandler = (fn) => { this.webContents._windowOpenHandler = fn; };
            createdWindows.push(this);
        }
        isDestroyed() { return this._destroyed; }
        isVisible() { return this._visible; }
        isMaximized() { return this._maximized; }
        getNormalBounds() { return { ...this._bounds }; }
        getBounds() { return { ...this._bounds }; }
        setMenu() {}
        show() { this._visible = true; this.callLog.push('show'); }
        showInactive() { this._visible = true; this.callLog.push('showInactive'); }
        hide() { this._visible = false; this.callLog.push('hide'); }
        maximize() { this.callLog.push('maximize'); }
        focus() { this.callLog.push('focus'); }
        close() {
            this._destroyed = true;
            this._visible = false;
            this.emit('close');
            this.emit('closed');
            this.webContents.emit('destroyed');
        }
        loadFile(filePath, options) {
            this.loadedOptions = options;
            const url = pathToFileURL(filePath).href;
            this.webContents.mainFrame.url = url;
            this.webContents.emit('did-navigate', {}, url);
            return Promise.resolve();
        }
    }
    RichFakeBrowserWindow.fromWebContents = (wc) => createdWindows.find(w => w.webContents === wc) || null;

    const fakeElectron = {
        ipcMain: {
            handle: (channel, fn) => handlers.set(channel, fn),
            on: (channel, fn) => listeners.set(channel, fn),
        },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showErrorBox: () => {} },
        shell: { openExternal: async () => {} },
        clipboard: { readImage: () => null, readText: () => '', writeImage: () => {} },
        net: { request: () => { throw new Error('unused'); } },
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) },
        BrowserWindow: RichFakeBrowserWindow,
        Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
        app: {
            isQuitting: false,
            getAppPath: () => ROOT,
            getPath: () => appDataRoot,
        },
        screen: {
            getAllDisplays: () => displaysRef.current,
            getPrimaryDisplay: () => displaysRef.current[0] || null,
        },
        nativeTheme,
    };

    const targetPath = require.resolve('../modules/ipc/fileDialogHandlers.js');
    const prevCache = require.cache[targetPath];
    const electronId = require.resolve('electron');
    const prevElectron = require.cache[electronId];
    require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: fakeElectron };
    delete require.cache[targetPath];

    let mod;
    try {
        mod = require(targetPath);
    } finally {
        if (prevElectron) require.cache[electronId] = prevElectron;
        else delete require.cache[electronId];
        if (prevCache) require.cache[targetPath] = prevCache;
    }

    const mainWin = new RichFakeBrowserWindow({});
    mainWin.webContents.mainFrame.url = pathToFileURL(path.join(ROOT, 'main.html')).href;
    const openChildWindows = [];
    const context = {
        getSelectionListenerStatus: () => false,
        stopSelectionListener: () => {},
        startSelectionListener: () => {},
        openChildWindows,
        APP_DATA_ROOT_IN_PROJECT: appDataRoot,
        getMainWindow: () => mainWin,
        getHistoryMutationQueue: () => queue,
        isQuitting: () => Boolean(isQuittingRef.current),
        USER_DATA_DIR: userDataDir,
        AGENT_DIR: agentDir,
        USER_AVATAR_FILE: path.join(userDataDir, 'user_avatar.png'),
        settingsManager: { readSettings: async () => settingsRef.current },
        agentConfigManager: {
            getAgentPaths: (id) => ({ configPath: path.join(agentDir, id, 'config.json') }),
            readAgentConfig: async (id) => ({ name: id }),
        },
    };

    if (autoInitialize) {
        mod.initialize(mainWin, context);
    }

    const makeEvent = (wc) => ({ sender: wc, senderFrame: wc.mainFrame });
    return { mod, handlers, createdWindows, openChildWindows, mainWin, nativeTheme, makeEvent, context };
}

test('uninitialized fileDialogHandlers lifecycle methods are safe no-ops', async () => {
    const tmp = await makeTempDir();
    try {
        const env = createHarness({
            userDataDir: path.join(tmp, 'UserData'),
            agentDir: path.join(tmp, 'Agents'),
            appDataRoot: tmp,
            settingsRef: { current: { currentThemeMode: 'dark' } },
            queue: null,
            isQuittingRef: { current: false },
            displaysRef: { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
            autoInitialize: false,
        });
        const launchRes = await env.mod.restoreTextViewersOnLaunch();
        const quitRes = await env.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(launchRes.uninitialized, true);
        assert.equal(launchRes.restored, 0);
        assert.equal(quitRes.uninitialized, true);
        assert.equal(quitRes.skipped, true);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('full quit->relaunch restore round-trip covers agent/group/side-chat/duplicate-scope, excludes legacy/fallback/closed, protects global bounds on quit, and handles Linux maximize + display loss cascade', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't_single', 'history.json'), [
            { id: 'm1', role: 'user', content: 'u1' },
            { id: 'm2', role: 'assistant', content: 'a2' },
        ]);
        await writeJson(path.join(userDataDir, 'grp1', 'topics', 't_group', 'history.json'), [
            { id: 'g1', role: 'user', content: 'gu1' },
            { id: 'g2', role: 'assistant', content: 'ga2' },
        ]);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 'sidechat_100_abc', 'history.json'), [
            { id: 's1', role: 'user', content: 'su1' },
            { id: 's2', role: 'assistant', content: 'sa2' },
        ]);

        // Seed legacy global bounds file to prove quitting never clobbers it and restore never falls back to it
        const legacyBoundsFile = path.join(appDataRoot, 'text-viewer-window-bounds.json');
        const sentinelLegacyBounds = JSON.stringify({ x: 777, y: 333, width: 612, height: 512, maximized: false });
        await fs.writeFile(legacyBoundsFile, sentinelLegacyBounds, 'utf8');

        const queue = new HistoryMutationQueue({ userDataDir });
        const settingsRef = { current: { userName: 'Spike', currentThemeMode: 'system' } };
        const isQuittingRef = { current: false };
        const displaysRef = {
            current: [
                { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
                { workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
            ],
        };

        // --- Session 1: open windows, simulate live bounds/scroll, then quit ---
        const env1 = createHarness({
            userDataDir, agentDir, appDataRoot, settingsRef, queue, isQuittingRef, displaysRef,
            nativeThemeState: { shouldUseDarkColors: false },
        });
        await env1.mod.restoreTextViewersOnLaunch(); // cold launch with no session file

        const openMsg = env1.handlers.get('text-viewer:open-message');
        const openLegacy = env1.handlers.get('display-text-content-in-viewer');

        // 1. Agent single chat (maximized, on primary)
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't_single', messageId: 'm2', theme: 'dark',
        })).ok, true);
        const wSingle = env1.openChildWindows.at(-1);
        wSingle._bounds = { x: 140, y: 90, width: 920, height: 760 };
        wSingle._maximized = true;
        wSingle.emit('maximize');
        wSingle.webContents._execHandler = async () => ({ messageId: 'm2', cursorIndex: 1, scrollY: 640 });

        // 2. Duplicate window on same topic (placed on secondary display -> will cascade on relaunch!)
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't_single', messageId: 'm1', theme: 'dark',
        })).ok, true);
        const wDup = env1.openChildWindows.at(-1);
        wDup._bounds = { x: 2100, y: 120, width: 860, height: 720 };
        wDup.emit('ready-to-show');
        wDup.webContents._execHandler = async () => ({ messageId: 'm1', cursorIndex: 0, scrollY: 220 });

        // 3. Group chat (also on secondary display -> second cascade step +28px)
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'grp1', itemType: 'group', topicId: 't_group', messageId: 'g2', theme: 'dark',
        })).ok, true);
        const wGroup = env1.openChildWindows.at(-1);
        wGroup._bounds = { x: 2300, y: 180, width: 880, height: 700 };
        wGroup.emit('ready-to-show');
        wGroup.webContents._execHandler = async () => ({ messageId: 'g2', cursorIndex: 1, scrollY: 510 });

        // 4. Side chat
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 'sidechat_100_abc', messageId: 's2', theme: 'dark',
        })).ok, true);
        const wSide = env1.openChildWindows.at(-1);
        wSide._bounds = { x: 300, y: 150, width: 820, height: 680 };
        wSide.emit('ready-to-show');
        wSide.webContents._execHandler = async () => ({ messageId: 's2', cursorIndex: 1, scrollY: 0 });

        // 5. Explicitly closed window -> must NOT be restored
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't_single', messageId: 'm1', theme: 'dark',
        })).ok, true);
        const wClosed = env1.openChildWindows.at(-1);
        wClosed.close();

        // 6. Legacy non-chat viewer -> must NOT be restored
        await openLegacy(env1.makeEvent(env1.mainWin.webContents), 'plain legacy', 'Legacy', 'dark');

        // 7. Fallback-only chat viewer -> must NOT be restored
        assert.equal((await openMsg(env1.makeEvent(env1.mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 'missing_topic', messageId: 'draft1',
            fallback: { text: 'draft body', role: 'assistant' },
        })).ok, true);

        // Simulate before-quit: set quitting flag BEFORE hiding all windows, then flush & persist
        isQuittingRef.current = true;
        for (const w of env1.openChildWindows) w.hide();

        const persist1 = await env1.mod.flushAndPersistTextViewersBeforeQuit();
        const persist2 = await env1.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(persist1.wrote, true);
        assert.equal(persist1.count, 4);
        assert.deepEqual(persist2, persist1, 'second flush call must reuse frozen promise');

        // Close all child windows during quit: legacy global bounds file must remain untouched
        for (const w of env1.openChildWindows.slice()) w.close();
        assert.equal(await fs.readFile(legacyBoundsFile, 'utf8'), sentinelLegacyBounds);

        const sessionFile = path.join(appDataRoot, DEFAULT_FILE_NAME);
        const saved = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
        assert.equal(saved.version, 1);
        assert.equal(saved.windows.length, 4);
        assert.equal(saved.windows[0].bounds.maximized, true);
        assert.equal(saved.windows[0].scrollY, 640);
        assert.equal('isSideChat' in saved.windows[3].scope, false);
        assert.equal('theme' in saved.windows[0], false);

        // --- Session 2: relaunch with secondary display disconnected, system theme = light ---
        isQuittingRef.current = false;
        displaysRef.current = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
        const env2 = createHarness({
            userDataDir, agentDir, appDataRoot, settingsRef, queue, isQuittingRef, displaysRef,
            nativeThemeState: { shouldUseDarkColors: false },
        });
        const r1 = await env2.mod.restoreTextViewersOnLaunch();
        assert.equal(r1.restored, 4);
        assert.equal(r1.skipped, 0);
        assert.equal(fsSync.existsSync(sessionFile), false, 'session file must be burned synchronously on consume');

        // Second restore call (e.g. mainWindow.reload() or renderer crash recovery) is idempotent
        const r2 = await env2.mod.restoreTextViewersOnLaunch();
        assert.equal(r2.alreadyRan, true);
        assert.equal(env2.openChildWindows.length, 4);

        const [rw0, rw1, rw2, rw3] = env2.openChildWindows;
        const consume2 = env2.handlers.get('text-viewer:consume-payload');

        // Verify live theme = 'light' (resolved from currentThemeMode='system' + shouldUseDarkColors=false)
        // and initialScrollY is passed only when > 0
        const dto0 = consume2(env2.makeEvent(rw0.webContents));
        const dto1 = consume2(env2.makeEvent(rw1.webContents));
        const dto2 = consume2(env2.makeEvent(rw2.webContents));
        const dto3 = consume2(env2.makeEvent(rw3.webContents));
        assert.equal(dto0.theme, 'light');
        assert.equal(dto0.initialScrollY, 640);
        assert.equal(dto1.initialScrollY, 220);
        assert.equal(dto2.initialScrollY, 510);
        assert.equal('initialScrollY' in dto3, false, 'scrollY=0 must omit initialScrollY');
        assert.equal(dto3.navigation.isSideChat, true);

        // Verify showInactive() + Linux/X11 maximize sequence (showInactive BEFORE maximize, never steals focus)
        rw0.emit('ready-to-show');
        assert.deepEqual(rw0.callLog, ['showInactive', 'maximize']);
        rw1.emit('ready-to-show');
        assert.deepEqual(rw1.callLog, ['showInactive']);

        // Verify off-screen secondary display windows cascaded by +28px and NEVER used legacy sentinel (777, 333)
        assert.notEqual(rw1.options.x, 777);
        assert.notEqual(rw1.options.y, 333);
        assert.equal(rw2.options.x - rw1.options.x, CASCADE_OFFSET_PX);
        assert.equal(rw2.options.y - rw1.options.y, CASCADE_OFFSET_PX);

        // Linux/X11 async maximize round-trip protection: quitting immediately while win.isMaximized() is still false
        // must preserve the seeded maximized: true instead of clobbering it to false
        rw0._maximized = false;
        isQuittingRef.current = true;
        const persistAgain = await env2.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(persistAgain.wrote, true);
        const saved2 = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
        assert.equal(saved2.windows[0].bounds.maximized, true);
        assert.equal(saved2.windows[0].scrollY, 640, 'unresponsive/unloaded renderer falls back to lastKnownScrollY');

        for (const w of env2.openChildWindows.slice()) w.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('in-flight theme switch updates consume-payload synchronously, deleted floor forces initialScrollY=0, and quit capture handles timeout/mismatch/crash/navigate reset', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't1', 'history.json'), [
            { id: 'm1', role: 'user', content: 'floor 1' },
            { id: 'm2', role: 'assistant', content: 'floor 2' },
        ]);

        // Persisted session references a deleted floor 'm_deleted' with scrollY=999, plus an exact 'm2' with scrollY=450
        await writeJson(path.join(appDataRoot, DEFAULT_FILE_NAME), {
            version: 1,
            savedAt: Date.now(),
            windows: [
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm_deleted', cursorIndex: 1, scrollY: 999 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm2', cursorIndex: 1, scrollY: 450 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 310 },
            ],
        });

        const queue = new HistoryMutationQueue({ userDataDir });
        const settingsRef = { current: { userName: 'Spike', currentThemeMode: 'dark' } };
        const isQuittingRef = { current: false };
        const displaysRef = { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] };
        const env = createHarness({
            userDataDir, agentDir, appDataRoot, settingsRef, queue, isQuittingRef, displaysRef,
            nativeThemeState: { shouldUseDarkColors: true },
        });

        const res = await env.mod.restoreTextViewersOnLaunch();
        assert.equal(res.restored, 3);
        const [wShifted, wExact, wMismatch] = env.openChildWindows;
        const consume = env.handlers.get('text-viewer:consume-payload');
        const navFloor = env.handlers.get('text-viewer:navigate-floor');

        // Simulate user toggling theme to light BEFORE windows call consume-payload
        env.nativeTheme.shouldUseDarkColors = false;
        env.nativeTheme.emit('updated');

        const dtoShifted = consume(env.makeEvent(wShifted.webContents));
        const dtoExact = consume(env.makeEvent(wExact.webContents));
        const dtoMismatch = consume(env.makeEvent(wMismatch.webContents));

        assert.equal(dtoShifted.theme, 'light', 'consume-payload must refresh live theme synchronously');
        assert.equal(dtoShifted.navigation.notice, FLOOR_SHIFT_NOTICE);
        assert.equal('initialScrollY' in dtoShifted, false, 'FLOOR_SHIFT_NOTICE must suppress initialScrollY');
        assert.equal(dtoExact.initialScrollY, 450);
        assert.equal(dtoMismatch.theme, 'light');
        assert.equal(dtoMismatch.initialScrollY, 310);

        // Navigate wExact by delta=0 (same floor) -> keeps lastKnownScrollY=450; then step to m1 -> resets to 0
        await navFloor(env.makeEvent(wExact.webContents), { delta: 0 });
        wExact.webContents._crashed = true; // will skip executeJavaScript and fall back to lastKnownScrollY

        // wMismatch: simulate mismatched cursorIndex (stale async render) -> must fall back to 310
        wMismatch.webContents._execHandler = async () => ({ messageId: 'm1', cursorIndex: 99, scrollY: 888 });

        // wShifted: simulate hanging executeJavaScript (>150ms) -> must timeout cleanly and fall back to 0
        let hangTimer = null;
        wShifted.webContents._execHandler = () => new Promise((resolve) => {
            hangTimer = setTimeout(() => resolve({ messageId: 'm2', cursorIndex: 1, scrollY: 777 }), 2000);
        });

        isQuittingRef.current = true;
        const t0 = Date.now();
        const quitRes = await env.mod.flushAndPersistTextViewersBeforeQuit();
        const elapsed = Date.now() - t0;
        if (hangTimer) clearTimeout(hangTimer);
        assert.equal(quitRes.wrote, true);
        assert.ok(elapsed < 1000, `capture timeout should bound exit wait (took ${elapsed}ms)`);

        const saved = JSON.parse(await fs.readFile(path.join(appDataRoot, DEFAULT_FILE_NAME), 'utf8'));
        assert.equal(saved.windows[0].scrollY, 0, 'timed out shifted window falls back to 0');
        assert.equal(saved.windows[1].scrollY, 450, 'delta:0 same floor keeps lastKnownScrollY=450');
        assert.equal(saved.windows[2].scrollY, 310, 'cursorIndex mismatch falls back to 310');

        // Also test real floor change resets lastKnownScrollY to 0
        const envB = createHarness({
            userDataDir, agentDir, appDataRoot, settingsRef, queue,
            isQuittingRef: { current: false }, displaysRef,
        });
        await envB.mod.restoreTextViewersOnLaunch();
        const navB = envB.handlers.get('text-viewer:navigate-floor');
        const wB = envB.openChildWindows[1]; // m2 with initialScrollY=450
        await navB(envB.makeEvent(wB.webContents), { delta: -1 }); // real floor change m2 -> m1
        wB.webContents._loading = true; // force fallback to lastKnownScrollY
        const quitB = await envB.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(quitB.wrote, true);
        const savedB = JSON.parse(await fs.readFile(path.join(appDataRoot, DEFAULT_FILE_NAME), 'utf8'));
        assert.equal(savedB.windows[1].anchorMessageId, 'm1');
        assert.equal(savedB.windows[1].scrollY, 0, 'real floor navigation must reset lastKnownScrollY to 0');

        for (const w of [...env.openChildWindows, ...envB.openChildWindows]) {
            if (!w.isDestroyed()) w.close();
        }
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('mid-restore quit merges live + remaining pending without loss or duplication, and invalid/deleted topics are pruned cleanly', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't1', 'history.json'), [{ id: 'a1', role: 'user', content: '1' }]);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't2', 'history.json'), [{ id: 'a2', role: 'user', content: '2' }]);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't3', 'history.json'), [{ id: 'a3', role: 'user', content: '3' }]);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 'empty_t', 'history.json'), []);

        const sessionFile = path.join(appDataRoot, DEFAULT_FILE_NAME);
        await writeJson(sessionFile, {
            version: 1,
            savedAt: Date.now(),
            windows: [
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 'deleted_topic' }, anchorMessageId: 'x', cursorIndex: 0, scrollY: 10 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 'empty_t' }, anchorMessageId: 'x', cursorIndex: 0, scrollY: 10 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'a1', cursorIndex: 0, scrollY: 111 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't2' }, anchorMessageId: 'a2', cursorIndex: 0, scrollY: 222 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't3' }, anchorMessageId: 'a3', cursorIndex: 0, scrollY: 333 },
            ],
        });

        // Early exit before restoreTextViewersOnLaunch must NOT touch disk
        const queue = new HistoryMutationQueue({ userDataDir });
        const earlyEnv = createHarness({
            userDataDir, agentDir, appDataRoot,
            settingsRef: { current: { currentThemeMode: 'dark' } },
            queue,
            isQuittingRef: { current: true },
            displaysRef: { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
        });
        const earlyQuit = await earlyEnv.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(earlyQuit.skipped, true);
        assert.equal(fsSync.existsSync(sessionFile), true, 'early exit must not erase persisted file');

        // Intercept readCached for t2 so we can trigger quit mid-restore
        const isQuittingRef = { current: false };
        let releaseT2;
        const origReadCached = queue.readCached.bind(queue);
        queue.readCached = async (scope, opts) => {
            if (scope.topicId === 't2') {
                await new Promise((resolve) => { releaseT2 = resolve; });
            }
            return origReadCached(scope, opts);
        };

        const env = createHarness({
            userDataDir, agentDir, appDataRoot,
            settingsRef: { current: { currentThemeMode: 'dark' } },
            queue,
            isQuittingRef,
            displaysRef: { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
        });

        const restorePromise = env.mod.restoreTextViewersOnLaunch();
        // Wait until t1 is restored and t2 is awaiting readCached
        while (!releaseT2) {
            await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(env.openChildWindows.length, 1, 't1 created, deleted_topic & empty_t pruned');

        // Signal quit mid-restore and unblock t2
        isQuittingRef.current = true;
        releaseT2();
        const restoreRes = await restorePromise;
        assert.equal(restoreRes.aborted, true);
        assert.equal(restoreRes.restored, 1);
        assert.equal(restoreRes.skipped, 2);

        // Flush on quit: merges 1 live window (t1) + 2 pending windows (t2, t3), dead topics remain pruned
        const flushRes = await env.mod.flushAndPersistTextViewersBeforeQuit();
        assert.equal(flushRes.wrote, true);
        assert.equal(flushRes.count, 3);
        const persisted = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
        assert.deepEqual(
            persisted.windows.map((w) => [w.scope.topicId, w.scrollY]),
            [['t1', 111], ['t2', 222], ['t3', 333]],
        );

        for (const w of env.openChildWindows.slice()) w.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('frontend text-viewer scroll state reader, initialScrollY async growth watcher, edit-mode preservation, and main/windowHandlers wiring', async () => {
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    const mainSrc = fsSync.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const winSrc = fsSync.readFileSync(path.join(ROOT, 'modules/ipc/windowHandlers.js'), 'utf8');

    // Static contract checks for main.js & windowHandlers.js ordering
    const winQuitAnchor = winSrc.indexOf('const quitFromMainWindow') !== -1
        ? winSrc.indexOf('const quitFromMainWindow')
        : winSrc.indexOf("ipcMain.on('close-window'");
    const winQuittingIdx = winSrc.indexOf('app.isQuitting = true;', winQuitAnchor);
    const winHideIdx = winSrc.indexOf('BrowserWindow.getAllWindows().forEach', winQuitAnchor);
    assert.ok(winQuittingIdx > winQuitAnchor && winHideIdx > winQuittingIdx, 'windowHandlers must set app.isQuitting before hiding windows');

    const beforeQuitIdx = mainSrc.indexOf("app.on('before-quit'");
    const finalizingIdx = mainSrc.indexOf('isFinalizingQuit = true;', beforeQuitIdx);
    const mainHideIdx = mainSrc.indexOf('BrowserWindow.getAllWindows().forEach', beforeQuitIdx);
    assert.ok(finalizingIdx > beforeQuitIdx && mainHideIdx > finalizingIdx, 'main.js before-quit must set isFinalizingQuit before hiding windows');
    assert.match(mainSrc, /fileDialogHandlers\.restoreTextViewersOnLaunch\?\.\(\)/);
    assert.match(mainSrc, /fileDialogHandlers\.flushAndPersistTextViewersBeforeQuit\?\.\(\)/);

    // Frontend scroll state & watcher behavior via real sliced functions
    const scrollStart = jsSrc.indexOf('const MAX_FLOOR_SCROLL_CACHE =');
    const scrollEnd = jsSrc.indexOf('function closeCustomContextMenu(', scrollStart);
    const sStart = jsSrc.indexOf('function isSameFloorDto(');
    const sEnd = jsSrc.indexOf('async function renderDecodedContent(', sStart);

    let maxScrollHeight = 400; // starts shorter than target initialScrollY=900 (simulates 1px animation iframe)
    let currentScrollY = 0;
    let editingOpen = false;
    let releaseSettings;
    let settingsGate = new Promise((r) => { releaseSettings = r; });
    const resizeCallbacks = [];
    const winListeners = new Map();
    const docListeners = new Map();
    const docElStyle = { overflowAnchor: '' };
    const topBarMaximizeBtn = { id: 'maximize-btn', closest: (sel) => (sel.includes('button') ? topBarMaximizeBtn : null) };
    const inContentToolCard = { id: 'tool-card', closest: (sel) => (sel.includes('.vcp-tool-use-bubble') ? inContentToolCard : null) };

    const fakeDocument = {
        querySelector: (sel) => (sel === '.global-edit-textarea' && editingOpen ? {} : null),
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, new Set());
            docListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            docListeners.get(type)?.delete(fn);
        },
        documentElement: {
            style: docElStyle,
            get scrollTop() { return currentScrollY; },
            get scrollHeight() { return maxScrollHeight + 600; },
            clientHeight: 600,
        },
        body: { get scrollHeight() { return maxScrollHeight + 600; } },
    };
    const fakeWindow = {
        innerHeight: 600,
        get scrollY() { return currentScrollY; },
        scrollTo(_x, y) { currentScrollY = Math.max(0, Math.min(maxScrollHeight, y)); },
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, new Set());
            winListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            winListeners.get(type)?.delete(fn);
        },
        ResizeObserver: class FakeResizeObserver {
            constructor(cb) { this.cb = cb; resizeCallbacks.push(cb); }
            observe() {}
            disconnect() { this.disconnected = true; }
        },
    };
    const fakeContentDiv = {
        isConnected: true,
        clientWidth: 800,
        textContent: '',
        contains: (node) => node === inContentToolCard,
        querySelectorAll: (sel) => (sel === '.vcp-document-animation-frame' ? [{}] : []),
    };
    const fakeAttachmentsEl = { hidden: true, replaceChildren() {}, contains: () => false, querySelectorAll: () => [] };

    const api = new Function(
        'document', 'window', 'contentDiv', 'attachmentsEl', 'sandboxToggleContainer', 'scopeId',
        'summaryViewer', 'messageShellEl',
        'closeCustomContextMenu', 'cancelPendingImageWait', 'stopMediaPlayback', 'renderAttachments',
        'resetEditAllUI', 'updateHeaderAndNav', 'waitSettingsReady', 'ensureSurface',
        'renderCheckpointContent', 'mountUserContent', 'mountReadingContent', 'waitForImages',
        `let renderSeq = 0; let activeRenderCompleted = true; let currentDto = null; let viewMode = 'legacy';
        let originalRawContent = ''; let assistantSegments; let activeSurface = null;
        ${jsSrc.slice(scrollStart, scrollEnd).replace("const userPurifier = typeof window.DOMPurify === 'function' ? window.DOMPurify(window) : null;", '')}
        ${jsSrc.slice(sStart, sEnd)}
        return {
            renderFloorDTO,
            readTextViewerScrollState,
            cancelActiveScrollRestore,
            simulateEnterEdit() {
                scrollYBeforeEdit = (activeRenderCompleted && currentDto?.mode === 'chat') ? readEffectiveScrollY() : null;
                cancelActiveScrollRestore();
            },
            simulateExitEdit() { scrollYBeforeEdit = null; },
        };`
    )(
        fakeDocument,
        fakeWindow,
        fakeContentDiv,
        fakeAttachmentsEl,
        { style: { display: '' } },
        'scope-1',
        { closeAll() {} },
        { dataset: {} },
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
        () => settingsGate,
        () => ({ clear() {} }),
        () => {},
        async () => {},
        async () => {},
        async () => {},
    );

    // 1. Mid-render of restored floor with initialScrollY=900 -> reports target 900 immediately
    const restoreRender = api.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'long floor',
        initialScrollY: 900,
        speaker: { name: 'Nova', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm10', floorNumber: 10, position: 10, total: 20, canNavigate: true },
    }, { scrollToTop: true, useInitialScroll: true });

    assert.deepEqual(api.readTextViewerScrollState(), { messageId: 'm10', cursorIndex: 9, scrollY: 900 });

    releaseSettings();
    await restoreRender;

    // Document is still only 400px tall -> scrollY clamped to 400, overflowAnchor disabled, reader still preserves target 900
    assert.equal(currentScrollY, 400);
    assert.equal(docElStyle.overflowAnchor, 'none');
    assert.deepEqual(api.readTextViewerScrollState(), { messageId: 'm10', cursorIndex: 9, scrollY: 900 });

    // Clicking a titlebar control button outside content/attachments must NOT kill the scroll restorer
    for (const fn of Array.from(docListeners.get('click') || [])) fn({ target: topBarMaximizeBtn });
    assert.equal(docElStyle.overflowAnchor, 'none', 'top bar button click must keep watcher alive');

    // Animation iframe expands document height to 2000px -> ResizeObserver re-applies scrollTo(0, 900)
    maxScrollHeight = 2000;
    resizeCallbacks.at(-1)();
    assert.equal(currentScrollY, 900);

    // Wait a microtask so programmaticScrollDepth drains, then simulate scrollbar drag via 'scroll' event
    await Promise.resolve();
    currentScrollY = 1250;
    for (const fn of Array.from(winListeners.get('scroll') || [])) fn({});
    assert.equal(docElStyle.overflowAnchor, '', 'scrollbar drag must dispose watcher and restore overflowAnchor');
    assert.equal(winListeners.get('scroll')?.size || 0, 0, 'scroll listener must be cleaned up on dispose');
    assert.equal(winListeners.get('wheel')?.size || 0, 0, 'wheel listener must be cleaned up on dispose');
    assert.equal(docListeners.get('click')?.size || 0, 0, 'document click listener must be cleaned up on dispose');
    assert.deepEqual(api.readTextViewerScrollState(), { messageId: 'm10', cursorIndex: 9, scrollY: 1250 });

    // Verify clicking a tool card INSIDE contentDiv immediately yields the scroll restorer
    maxScrollHeight = 400;
    currentScrollY = 0;
    settingsGate = Promise.resolve();
    await api.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'another long floor',
        initialScrollY: 800,
        speaker: { name: 'Nova', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm12', floorNumber: 12, position: 12, total: 20, canNavigate: true },
    }, { scrollToTop: true, useInitialScroll: true });
    assert.equal(docElStyle.overflowAnchor, 'none');
    for (const fn of Array.from(docListeners.get('click') || [])) fn({ target: inContentToolCard });
    assert.equal(docElStyle.overflowAnchor, '', 'clicking interactive tool card inside content must yield watcher');
    assert.equal(docListeners.get('click')?.size || 0, 0);
    // Restore m10 view with scrollY=1250 for edit-mode test below
    maxScrollHeight = 2000;
    await api.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'long floor',
        speaker: { name: 'Nova', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm10', floorNumber: 10, position: 10, total: 20, canNavigate: true },
    }, { scrollToTop: true });
    api.cancelActiveScrollRestore();
    currentScrollY = 1250;

    // 2. Entering edit mode collapses window.scrollY to 0, but reader preserves pre-edit scrollY=1250
    // Verify real text-viewer.js source contains the exact enter-edit capture + embedded isolation + theme anti-overwrite + pagehide cleanup
    assert.match(jsSrc, /if \(isEmbedded\) \{[\s\S]{0,120}\} else \{\s*window\.__vcpReadTextViewerScrollState = \(\) => readTextViewerScrollState\(\);/);
    assert.match(jsSrc, /if \(payload\.theme && !themeUpdatedFromHost\) applyTheme\(payload\.theme\);/);
    assert.match(jsSrc, /if \(typeof disposeThemeListener === 'function'\) \{\s*disposeThemeListener\(\);/);
    assert.match(jsSrc, /\/\/ === Entering edit mode ===[\s\S]{0,260}scrollYBeforeEdit =/);

    api.simulateEnterEdit();
    editingOpen = true;
    currentScrollY = 0;
    assert.deepEqual(api.readTextViewerScrollState(), { messageId: 'm10', cursorIndex: 9, scrollY: 1250 });
    editingOpen = false;
    api.simulateExitEdit();

    // 3. Mid-render flip to a new floor (no restore target) returns null so old floor's scrollY never bleeds
    currentScrollY = 1250;
    settingsGate = new Promise((r) => { releaseSettings = r; });
    const flipRender = api.renderFloorDTO({
        mode: 'chat', role: 'user', isCheckpoint: false, text: 'next floor',
        speaker: { name: 'Spike', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm11', floorNumber: 11, position: 11, total: 20, canNavigate: true },
    }, { scrollToTop: true });
    assert.equal(api.readTextViewerScrollState(), null, 'mid-render flip without target must return null');
    releaseSettings();
    await flipRender;
    assert.deepEqual(api.readTextViewerScrollState(), { messageId: 'm11', cursorIndex: 10, scrollY: 0 });

    api.cancelActiveScrollRestore();
});

test('three-state currentThemeMode respects explicit light despite earlier OS dark update, and null-id clamped cursorIndex suppresses initialScrollY', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't_noid', 'history.json'), [
            { role: 'user', content: 'only floor 0 without id' },
        ]);

        // Saved entry has anchorMessageId: null and cursorIndex: 5 (beyond current length 1 -> clamps to 0)
        await writeJson(path.join(appDataRoot, DEFAULT_FILE_NAME), {
            version: 1,
            savedAt: Date.now(),
            windows: [
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't_noid' }, anchorMessageId: null, cursorIndex: 5, scrollY: 777 },
            ],
        });

        const queue = new HistoryMutationQueue({ userDataDir });
        const settingsRef = { current: { userName: 'Spike', currentThemeMode: 'light' } };
        const env = createHarness({
            userDataDir, agentDir, appDataRoot, settingsRef, queue,
            isQuittingRef: { current: false },
            displaysRef: { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
            nativeThemeState: { shouldUseDarkColors: true },
        });

        // Fire an early OS-level dark nativeTheme update BEFORE restore starts; explicit settings.currentThemeMode='light' must still win
        env.nativeTheme.emit('updated');

        const res = await env.mod.restoreTextViewersOnLaunch();
        assert.equal(res.restored, 1);
        const rw = env.openChildWindows[0];
        const dto = env.handlers.get('text-viewer:consume-payload')(env.makeEvent(rw.webContents));
        assert.equal(dto.theme, 'light', 'explicit currentThemeMode=light must not be overridden by pre-restore OS dark event');
        assert.equal('initialScrollY' in dto, false, 'null-id out-of-range cursorIndex clamped to last floor must suppress initialScrollY');

        rw.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('ready-to-show while quitting must not show or maximize unrendered restored windows', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't_quit', 'history.json'), [
            { id: 'q1', role: 'assistant', content: 'body' },
        ]);
        await writeJson(path.join(appDataRoot, DEFAULT_FILE_NAME), {
            version: 1,
            savedAt: Date.now(),
            windows: [{
                scope: { itemType: 'agent', itemId: 'nova', topicId: 't_quit' },
                anchorMessageId: 'q1',
                cursorIndex: 0,
                scrollY: 120,
                bounds: { x: 100, y: 100, width: 900, height: 700, maximized: true },
            }],
        });

        const queue = new HistoryMutationQueue({ userDataDir });
        const isQuittingRef = { current: false };
        const env = createHarness({
            userDataDir, agentDir, appDataRoot,
            settingsRef: { current: { userName: 'Spike', currentThemeMode: 'dark' } },
            queue,
            isQuittingRef,
            displaysRef: { current: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
        });

        const res = await env.mod.restoreTextViewersOnLaunch();
        assert.equal(res.restored, 1);
        const rw = env.openChildWindows[0];

        // Quit begins before ready-to-show fires -> late ready-to-show must be ignored completely
        isQuittingRef.current = true;
        rw.emit('ready-to-show');
        assert.deepEqual(rw.callLog, [], 'ready-to-show during quit must not call showInactive/show/maximize');
        assert.equal(rw.isVisible(), false);

        rw.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('waitForImages skips loading=lazy images, watcher waits past 350ms while settings/1px animation frame pending, and mid-render edit blocks trailing scroll/watcher', async () => {
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');

    // --- 1. waitForImages skips loading="lazy" without blocking 1800ms, while still waiting for eager images ---
    const waitStart = jsSrc.indexOf('function waitForImages(');
    const waitEnd = jsSrc.indexOf('async function waitSettingsReady(', waitStart);
    const runWaitForImages = new Function(
        `let pendingImageWaitCancel = null;
        function cancelPendingImageWait() { if (pendingImageWaitCancel) { const fn = pendingImageWaitCancel; pendingImageWaitCancel = null; fn(); } }
        ${jsSrc.slice(waitStart, waitEnd)}
        return { waitForImages };`
    )();

    const makeFakeImg = ({ complete = false, loading = '', attrLoading = null } = {}) => {
        const listeners = new Map();
        return {
            complete,
            loading,
            getAttribute: (k) => (k === 'loading' ? attrLoading : null),
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type).add(fn);
            },
            removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
            fire(type) {
                this.complete = true;
                for (const fn of Array.from(listeners.get(type) || [])) fn();
            },
        };
    };

    const lazyPropImg = makeFakeImg({ complete: false, loading: 'lazy' });
    const lazyAttrImg = makeFakeImg({ complete: false, attrLoading: 'lazy' });
    const lazyContainer = { querySelectorAll: () => [lazyPropImg, lazyAttrImg] };
    const t0 = Date.now();
    await runWaitForImages.waitForImages([lazyContainer], 1800);
    assert.ok(Date.now() - t0 < 200, 'lazy-only images must resolve immediately without waiting for timeout');

    const eagerImg = makeFakeImg({ complete: false, loading: 'eager' });
    let eagerDone = false;
    const eagerPromise = runWaitForImages.waitForImages([{ querySelectorAll: () => [eagerImg] }], 1800).then(() => {
        eagerDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(eagerDone, false, 'incomplete eager image must still be awaited');
    eagerImg.fire('load');
    await eagerPromise;
    assert.equal(eagerDone, true);

    // --- 2 & 3. Watcher settle deferral under !settingsSettled / 1px animation frame & mid-render edit guard ---
    const scrollStart = jsSrc.indexOf('const MAX_FLOOR_SCROLL_CACHE =');
    const scrollEnd = jsSrc.indexOf('function closeCustomContextMenu(', scrollStart);
    const sStart = jsSrc.indexOf('function isSameFloorDto(');
    const sEnd = jsSrc.indexOf('async function renderDecodedContent(', sStart);

    let maxScrollHeight = 2000;
    let currentScrollY = 0;
    let editingOpen = false;
    let frameHeight = 1; // 1px unexpanded animation frame
    let scrollToCalls = 0;
    let releaseSettingsGate;
    let settingsGate = Promise.resolve();
    const resizeCallbacks = [];
    const docElStyle = { overflowAnchor: '' };

    const fakeAnimFrame = {
        getClientRects: () => [{ width: 600, height: frameHeight }],
        getBoundingClientRect: () => ({ height: frameHeight }),
    };
    const fakeDocument = {
        querySelector: (sel) => (sel === '.global-edit-textarea' && editingOpen ? {} : null),
        addEventListener() {},
        removeEventListener() {},
        documentElement: {
            style: docElStyle,
            get scrollTop() { return currentScrollY; },
            get scrollHeight() { return maxScrollHeight + 600; },
            clientHeight: 600,
        },
        body: { get scrollHeight() { return maxScrollHeight + 600; } },
    };
    const fakeWindow = {
        innerHeight: 600,
        get scrollY() { return currentScrollY; },
        scrollTo(_x, y) {
            scrollToCalls += 1;
            currentScrollY = Math.max(0, Math.min(maxScrollHeight, y));
        },
        addEventListener() {},
        removeEventListener() {},
        ResizeObserver: class FakeResizeObserver {
            constructor(cb) { this.cb = cb; resizeCallbacks.push(cb); }
            observe() {}
            disconnect() {}
        },
    };
    const fakeContentDiv = {
        isConnected: true,
        clientWidth: 800,
        textContent: '',
        contains: () => false,
        querySelectorAll: (sel) => {
            if (sel === '.vcp-document-animation-frame') return [fakeAnimFrame];
            if (sel === 'img') return [lazyPropImg];
            return [];
        },
    };
    const fakeAttachmentsEl = {
        hidden: true,
        replaceChildren() {},
        contains: () => false,
        querySelectorAll: (sel) => (sel === 'img' ? [lazyAttrImg] : []),
    };

    const api = new Function(
        'document', 'window', 'contentDiv', 'attachmentsEl', 'sandboxToggleContainer', 'scopeId',
        'summaryViewer', 'messageShellEl',
        'closeCustomContextMenu', 'cancelPendingImageWait', 'stopMediaPlayback', 'renderAttachments',
        'resetEditAllUI', 'updateHeaderAndNav', 'waitSettingsReady', 'ensureSurface',
        'renderCheckpointContent', 'mountUserContent', 'mountReadingContent', 'waitForImages',
        `let renderSeq = 0; let activeRenderCompleted = true; let currentDto = null; let viewMode = 'legacy';
        let originalRawContent = ''; let assistantSegments; let activeSurface = null;
        ${jsSrc.slice(scrollStart, scrollEnd).replace("const userPurifier = typeof window.DOMPurify === 'function' ? window.DOMPurify(window) : null;", '')}
        ${jsSrc.slice(sStart, sEnd)}
        return {
            renderFloorDTO,
            readTextViewerScrollState,
            cancelActiveScrollRestore,
            setSettingsSettled(v) {
                settingsSettled = v;
                if (v) onSettingsSettledScrollRetry?.();
            },
            enterEditUsingRealLogic() {
                if (currentDto?.mode === 'chat') {
                    if (activeRenderCompleted) {
                        scrollYBeforeEdit = readEffectiveScrollY();
                    } else if (typeof pendingRenderScrollTargetY === 'number' && Number.isFinite(pendingRenderScrollTargetY)) {
                        scrollYBeforeEdit = Math.max(0, Math.round(pendingRenderScrollTargetY));
                    } else {
                        scrollYBeforeEdit = null;
                    }
                } else {
                    scrollYBeforeEdit = null;
                }
                cancelActiveScrollRestore();
            },
        };`
    )(
        fakeDocument, fakeWindow, fakeContentDiv, fakeAttachmentsEl, { style: { display: '' } }, 'scope-2',
        { closeAll() {} }, { dataset: {} },
        () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
        () => settingsGate,
        () => ({ clear() {} }), () => {}, async () => {}, async () => {}, async () => {},
    );

    // 2. Document is already tall enough (2000px >= target 700px), but settingsSettled=false AND animation frame is 1px.
    // Watcher must stay alive past 420ms (> 350ms settle timer) and still re-apply targetY once both settle!
    api.setSettingsSettled(false);
    await api.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'floor with slow settings & 1px frame',
        initialScrollY: 700,
        speaker: { name: 'Nova', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm20', floorNumber: 20, position: 20, total: 30, canNavigate: true },
    }, { scrollToTop: true, useInitialScroll: true });

    assert.equal(currentScrollY, 700);
    assert.equal(docElStyle.overflowAnchor, 'none');

    await new Promise((r) => setTimeout(r, 420));
    assert.equal(docElStyle.overflowAnchor, 'none', 'watcher must NOT auto-dispose at 350ms while settings/1px frame pending');

    // Simulate frame expanding above target causing drift, then settings & ResizeObserver firing
    currentScrollY = 480;
    frameHeight = 900;
    api.setSettingsSettled(true);
    resizeCallbacks.at(-1)();
    assert.equal(currentScrollY, 700, 'watcher must re-apply targetY once async layout settles');

    // Now that settingsSettled=true AND frameHeight>2 AND lazy imgs are ignored, 350ms settle timer cleanly disposes watcher
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(docElStyle.overflowAnchor, '', 'watcher must cleanly dispose ~350ms after all pending layout settles');

    // 3. Mid-render entry into edit mode must suppress trailing scrollTo/watcher AND preserve pendingRenderScrollTargetY
    frameHeight = 1;
    currentScrollY = 0;
    settingsGate = new Promise((r) => { releaseSettingsGate = r; });
    const midEditRender = api.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'edit mid render',
        initialScrollY: 640,
        speaker: { name: 'Nova', avatarUrl: '' },
        attachments: [],
        navigation: { messageId: 'm21', floorNumber: 21, position: 21, total: 30, canNavigate: true },
    }, { scrollToTop: true, useInitialScroll: true });

    // User clicks "编辑全文" while renderFloorDTO is awaiting waitSettingsReady()
    api.enterEditUsingRealLogic();
    editingOpen = true;
    scrollToCalls = 0;
    currentScrollY = 0;

    releaseSettingsGate();
    await midEditRender;

    assert.equal(scrollToCalls, 0, 'renderFloorDTO finishing while edit mode is active must not call window.scrollTo');
    assert.equal(docElStyle.overflowAnchor, '', 'renderFloorDTO finishing while edit mode is active must not start watcher');
    assert.deepEqual(
        api.readTextViewerScrollState(),
        { messageId: 'm21', cursorIndex: 20, scrollY: 640 },
        'edit mode entered mid-render must preserve pendingRenderScrollTargetY instead of collapsing to null/0',
    );
    api.cancelActiveScrollRestore();
});
