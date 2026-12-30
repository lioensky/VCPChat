'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const {
    MIN_ZOOM_FACTOR,
    MAX_ZOOM_FACTOR,
    buildTitleBarOverlay,
    attachThemeTitleBarOverlay,
    clampZoomFactor,
    matchZoomShortcut,
    computeNextZoomFactor,
    attachChildWindowZoom,
    restoreChildWindowBounds,
    attachChildWindowBoundsPersistence,
} = require('../modules/services/childWindowSupport');

function createFakeWindow({ initialZoom = 1, destroyed = false, contentsDestroyed = false } = {}) {
    const win = new EventEmitter();
    const contents = new EventEmitter();
    let zoom = initialZoom;
    let isWinDestroyed = destroyed;
    let isContentsDestroyed = contentsDestroyed;
    const zoomHistory = [];
    const overlays = [];

    contents.getZoomFactor = () => zoom;
    contents.setZoomFactor = value => {
        zoom = value;
        zoomHistory.push(value);
    };
    contents.isDestroyed = () => isContentsDestroyed;

    win.webContents = contents;
    win.isDestroyed = () => isWinDestroyed;
    win.setTitleBarOverlay = config => overlays.push(config);
    win.markDestroyed = () => {
        isWinDestroyed = true;
        isContentsDestroyed = true;
    };

    return { win, contents, zoomHistory, overlays, getZoom: () => zoom };
}

test('matchZoomShortcut enforces platform modifiers and never hijacks Ctrl+Insert or Linux Super', () => {
    // Windows / Linux: Ctrl only
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '=', code: 'Equal' }, { platform: 'linux' }), 'in');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, shift: true, key: '+', code: 'Equal' }, { platform: 'linux' }), 'in');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '+', code: 'NumpadAdd' }, { platform: 'linux' }), 'in');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '-', code: 'Minus' }, { platform: 'linux' }), 'out');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '-', code: 'NumpadSubtract' }, { platform: 'linux' }), 'out');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '0', code: 'Digit0' }, { platform: 'linux' }), 'reset');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '0', code: 'Numpad0' }, { platform: 'linux' }), 'reset');

    // Ctrl+Insert (Numpad0 with NumLock off) must pass through untouched
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: 'Insert', code: 'Numpad0' }, { platform: 'linux' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: 'Insert', code: 'Numpad0' }, { platform: 'win32' }), null);

    // Super/Meta or mixed Ctrl+Meta on Linux/Windows must not trigger zoom
    assert.equal(matchZoomShortcut({ type: 'keyDown', meta: true, key: '=', code: 'Equal' }, { platform: 'linux' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', meta: true, key: '-', code: 'Minus' }, { platform: 'win32' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', meta: true, key: '0', code: 'Digit0' }, { platform: 'linux' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, meta: true, key: '=', code: 'Equal' }, { platform: 'linux' }), null);

    // macOS: Meta only, Control ignored
    assert.equal(matchZoomShortcut({ type: 'keyDown', meta: true, key: '=', code: 'Equal' }, { platform: 'darwin' }), 'in');
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, key: '=', code: 'Equal' }, { platform: 'darwin' }), null);

    // Alt / IME composition / Shift+0 ignored
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, alt: true, key: '=', code: 'Equal' }, { platform: 'linux' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, isComposing: true, key: '=', code: 'Equal' }, { platform: 'linux' }), null);
    assert.equal(matchZoomShortcut({ type: 'keyDown', control: true, shift: true, key: ')', code: 'Digit0' }, { platform: 'linux' }), null);
});

test('computeNextZoomFactor stays monotonic across the shared zoom bounds without drift', () => {
    assert.equal(clampZoomFactor(0.3), MIN_ZOOM_FACTOR);
    assert.equal(clampZoomFactor(4.2), MAX_ZOOM_FACTOR);
    assert.equal(clampZoomFactor(Number.NaN), null);

    let zoom = 1;
    for (let i = 0; i < 30; i += 1) {
        const next = computeNextZoomFactor(zoom, 'in', { baseline: 1.2 });
        assert.ok(next >= zoom, `expected zoom-in monotonicity: ${zoom} -> ${next}`);
        zoom = next;
    }
    assert.equal(zoom, MAX_ZOOM_FACTOR);

    for (let i = 0; i < 40; i += 1) {
        const next = computeNextZoomFactor(zoom, 'out', { baseline: 1.2 });
        assert.ok(next <= zoom, `expected zoom-out monotonicity: ${zoom} -> ${next}`);
        zoom = next;
    }
    assert.equal(zoom, MIN_ZOOM_FACTOR);

    // Reset uses the same clamped bounds
    assert.equal(computeNextZoomFactor(1.5, 'reset', { baseline: 1.2 }), 1.2);
    assert.equal(computeNextZoomFactor(1.5, 'reset', { baseline: 0.3 }), MIN_ZOOM_FACTOR);
    assert.equal(computeNextZoomFactor(1.5, 'reset', { baseline: 4.5 }), MAX_ZOOM_FACTOR);
});

test('attachChildWindowZoom inherits clamped source zoom once, handles shortcuts/wheel, and stays monotonic when source zoom is extreme', () => {
    const source = createFakeWindow({ initialZoom: 0.3 });
    const child = createFakeWindow({ initialZoom: 1 });

    attachChildWindowZoom(child.win, { getZoomSource: () => source.win, platform: 'linux' });
    child.contents.emit('dom-ready');
    assert.equal(child.getZoom(), MIN_ZOOM_FACTOR);

    // Zooming out from clamped minimum must not jump upward
    let prevented = false;
    child.contents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
        type: 'keyDown', control: true, key: '-', code: 'Minus',
    });
    assert.equal(prevented, true);
    assert.equal(child.getZoom(), MIN_ZOOM_FACTOR);

    // Ctrl+Insert must not be prevented
    let insertPrevented = false;
    child.contents.emit('before-input-event', { preventDefault: () => { insertPrevented = true; } }, {
        type: 'keyDown', control: true, key: 'Insert', code: 'Numpad0',
    });
    assert.equal(insertPrevented, false);

    // Wheel zoom in and reset to current source baseline
    source.contents.setZoomFactor(1.2);
    child.contents.emit('zoom-changed', {}, 'in');
    assert.equal(child.getZoom(), 0.6);
    child.contents.emit('before-input-event', { preventDefault() {} }, {
        type: 'keyDown', control: true, key: '0', code: 'Digit0',
    });
    assert.equal(child.getZoom(), 1.2);
});

test('attachChildWindowZoom skips keyboard hijacking on macOS so global View menu shortcuts stay authoritative', () => {
    const source = createFakeWindow({ initialZoom: 1.2 });
    const child = createFakeWindow({ initialZoom: 1 });

    attachChildWindowZoom(child.win, { getZoomSource: () => source.win, platform: 'darwin' });
    child.contents.emit('dom-ready');
    assert.equal(child.getZoom(), 1.2);
    assert.equal(child.contents.listenerCount('before-input-event'), 0);

    // Wheel zoom still works on macOS
    child.contents.emit('zoom-changed', {}, 'in');
    assert.equal(child.getZoom(), 1.3);
});

test('attachChildWindowZoom tolerates destroyed or invalid source windows', () => {
    const brokenSource = createFakeWindow({ initialZoom: Number.NaN, destroyed: true });
    const child = createFakeWindow({ initialZoom: 1 });
    assert.doesNotThrow(() => {
        attachChildWindowZoom(child.win, { getZoomSource: () => brokenSource.win, platform: 'linux' });
        child.contents.emit('dom-ready');
        child.contents.emit('zoom-changed', {}, 'in');
    });
    assert.equal(child.getZoom(), 1.1);
});

test('attachThemeTitleBarOverlay tracks nativeTheme updates and detaches on window close', () => {
    const nativeTheme = new EventEmitter();
    nativeTheme.shouldUseDarkColors = false;
    const child = createFakeWindow();

    attachThemeTitleBarOverlay(child.win, { height: 36, platform: 'linux', nativeTheme });
    assert.equal(nativeTheme.listenerCount('updated'), 1);

    nativeTheme.shouldUseDarkColors = true;
    nativeTheme.emit('updated');
    assert.deepEqual(child.overlays.at(-1), buildTitleBarOverlay({ isDark: true, height: 36 }));

    nativeTheme.shouldUseDarkColors = false;
    nativeTheme.emit('updated');
    assert.deepEqual(child.overlays.at(-1), buildTitleBarOverlay({ isDark: false, height: 36 }));

    child.win.emit('closed');
    assert.equal(nativeTheme.listenerCount('updated'), 0);

    // macOS does not bind nativeTheme overlay listeners
    const macChild = createFakeWindow();
    attachThemeTitleBarOverlay(macChild.win, { height: 36, platform: 'darwin', nativeTheme });
    assert.equal(nativeTheme.listenerCount('updated'), 0);

    // Already-destroyed window must not leak a nativeTheme listener
    const deadChild = createFakeWindow({ destroyed: true });
    attachThemeTitleBarOverlay(deadChild.win, { height: 36, platform: 'linux', nativeTheme });
    assert.equal(nativeTheme.listenerCount('updated'), 0);

    // Throwing setTitleBarOverlay must not break downstream nativeTheme listeners
    const flakyChild = createFakeWindow();
    flakyChild.win.setTitleBarOverlay = () => { throw new TypeError('Titlebar overlay is not enabled'); };
    attachThemeTitleBarOverlay(flakyChild.win, { height: 36, platform: 'linux', nativeTheme });
    let downstreamRan = false;
    nativeTheme.on('updated', () => { downstreamRan = true; });
    assert.doesNotThrow(() => nativeTheme.emit('updated'));
    assert.equal(downstreamRan, true);
    flakyChild.win.emit('closed');
});

test('attachChildWindowZoom syncs only on first dom-ready and safely no-ops after child destruction', () => {
    const source = createFakeWindow({ initialZoom: 1.2 });
    const child = createFakeWindow({ initialZoom: 1 });
    attachChildWindowZoom(child.win, { getZoomSource: () => source.win, platform: 'linux' });

    child.contents.emit('dom-ready');
    assert.equal(child.getZoom(), 1.2);
    source.contents.setZoomFactor(1.5);
    // Subsequent dom-ready must not override user's window zoom
    child.contents.emit('dom-ready');
    assert.equal(child.getZoom(), 1.2);

    child.win.markDestroyed();
    assert.doesNotThrow(() => {
        child.contents.emit('before-input-event', { preventDefault() {} }, {
            type: 'keyDown', control: true, key: '=', code: 'Equal',
        });
        child.contents.emit('zoom-changed', {}, 'in');
    });
    assert.equal(child.getZoom(), 1.2);
});

test('restoreChildWindowBounds and attachChildWindowBoundsPersistence filter startup churn, persist on resize/close, and skip hidden windows', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-bounds-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const boundsFile = path.join(tmpDir, 'window-bounds.json');
    const fakeScreen = {
        getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    };

    assert.equal(restoreChildWindowBounds(boundsFile, { minWidth: 660, minHeight: 450 }, { screen: fakeScreen }), null);

    let currentBounds = { x: 80, y: 90, width: 1000, height: 700 };
    let maximized = false;
    let visible = true;
    const child = createFakeWindow();
    child.win.getNormalBounds = () => ({ ...currentBounds });
    child.win.getBounds = () => ({ ...currentBounds });
    child.win.isMaximized = () => maximized;
    child.win.isVisible = () => visible;

    attachChildWindowBoundsPersistence(child.win, boundsFile, {
        label: 'TestChild',
        settleMs: 30,
        debounceMs: 20,
    });

    // Transient resize before ready-to-show / during startup settle must not persist
    child.win.emit('resize');
    child.win.emit('ready-to-show');
    child.win.emit('resize');
    await delay(10);
    assert.equal(fs.existsSync(boundsFile), false);

    // Wait for settle window to finish, then resize persists after debounce
    await delay(40);
    currentBounds = { x: 140, y: 120, width: 1240, height: 820 };
    child.win.emit('resize');
    await delay(40);
    assert.deepEqual(
        restoreChildWindowBounds(boundsFile, { minWidth: 660, minHeight: 450 }, { screen: fakeScreen }),
        { x: 140, y: 120, width: 1240, height: 820, maximized: false },
    );

    // Close flushes immediately while visible
    currentBounds = { x: 200, y: 150, width: 1320, height: 860 };
    maximized = true;
    child.win.emit('close');
    assert.deepEqual(
        restoreChildWindowBounds(boundsFile, { minWidth: 660, minHeight: 450 }, { screen: fakeScreen }),
        { x: 200, y: 150, width: 1320, height: 860, maximized: true },
    );

    // Hidden window on close must not overwrite valid saved geometry
    visible = false;
    currentBounds = { x: 0, y: 0, width: 660, height: 450 };
    maximized = false;
    child.win.emit('close');
    assert.deepEqual(
        restoreChildWindowBounds(boundsFile, { minWidth: 660, minHeight: 450 }, { screen: fakeScreen }),
        { x: 200, y: 150, width: 1320, height: 860, maximized: true },
    );

    // Closed cleans up all listeners
    child.win.emit('closed');
    assert.equal(child.win.listenerCount('resize'), 0);
    assert.equal(child.win.listenerCount('close'), 0);
});
