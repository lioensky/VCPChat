'use strict';

const windowBounds = require('../musicWindowBounds');

const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 3;
const ZOOM_STEP = 0.1;
const DEFAULT_BOUNDS_DEBOUNCE_MS = 250;
const DEFAULT_BOUNDS_SETTLE_MS = 250;

function getLiveWebContents(win) {
    if (!win || win.isDestroyed?.()) return null;
    const contents = win.webContents;
    if (!contents || contents.isDestroyed?.()) return null;
    return contents;
}

function clampZoomFactor(factor, { minZoom = MIN_ZOOM_FACTOR, maxZoom = MAX_ZOOM_FACTOR } = {}) {
    if (!Number.isFinite(factor) || factor <= 0) return null;
    return Math.min(maxZoom, Math.max(minZoom, Math.round(factor * 100) / 100));
}

function readWindowZoomFactor(getSourceWindow, limits) {
    const source = typeof getSourceWindow === 'function' ? getSourceWindow() : null;
    const contents = getLiveWebContents(source);
    if (!contents || typeof contents.getZoomFactor !== 'function') return null;
    return clampZoomFactor(contents.getZoomFactor(), limits);
}

function buildTitleBarOverlay({ isDark, height = 36 } = {}) {
    return {
        color: '#00000000',
        symbolColor: isDark ? '#eeeeee' : '#343941',
        height,
    };
}

function attachThemeTitleBarOverlay(win, { height = 36, platform = process.platform, nativeTheme } = {}) {
    if (platform === 'darwin' || !win || win.isDestroyed?.()) return () => {};
    const theme = nativeTheme ?? require('electron').nativeTheme;
    if (!theme || typeof theme.on !== 'function') return () => {};

    let detached = false;
    const updateOverlay = () => {
        if (win.isDestroyed?.() || typeof win.setTitleBarOverlay !== 'function') return;
        try {
            win.setTitleBarOverlay(buildTitleBarOverlay({ isDark: Boolean(theme.shouldUseDarkColors), height }));
        } catch {
            // Window may not have titleBarOverlay enabled; keep nativeTheme broadcast chain intact.
        }
    };
    const detach = () => {
        if (detached) return;
        detached = true;
        theme.removeListener?.('updated', updateOverlay);
    };

    theme.on('updated', updateOverlay);
    win.once?.('closed', detach);
    return detach;
}

function matchZoomShortcut(input, { platform = process.platform } = {}) {
    if (!input || input.type !== 'keyDown' || input.isComposing) return null;
    const isMac = platform === 'darwin';
    const primary = isMac ? Boolean(input.meta && !input.control) : Boolean(input.control && !input.meta);
    if (!primary || input.alt) return null;

    const key = String(input.key || '');
    const code = String(input.code || '');
    if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') return 'in';
    if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return 'out';
    // Intentionally omit code === 'Numpad0': with NumLock on, key === '0' matches;
    // with NumLock off, Ctrl+Numpad0 emits key === 'Insert' (copy) and must not be hijacked.
    if (!input.shift && (key === '0' || code === 'Digit0')) return 'reset';
    return null;
}

function computeNextZoomFactor(current, action, { baseline = 1, minZoom = MIN_ZOOM_FACTOR, maxZoom = MAX_ZOOM_FACTOR, step = ZOOM_STEP } = {}) {
    const limits = { minZoom, maxZoom };
    if (action === 'reset') {
        return clampZoomFactor(baseline, limits) ?? clampZoomFactor(1, limits) ?? 1;
    }
    const safeCurrent = clampZoomFactor(current, limits) ?? clampZoomFactor(1, limits) ?? 1;
    const delta = action === 'in' ? step : -step;
    return clampZoomFactor(safeCurrent + delta, limits) ?? safeCurrent;
}

function attachChildWindowZoom(win, {
    getZoomSource,
    platform = process.platform,
    minZoom = MIN_ZOOM_FACTOR,
    maxZoom = MAX_ZOOM_FACTOR,
    step = ZOOM_STEP,
} = {}) {
    const limits = { minZoom, maxZoom };
    const contents = getLiveWebContents(win);
    if (!contents) return;

    const syncInitialZoom = () => {
        const live = getLiveWebContents(win);
        if (!live || typeof live.setZoomFactor !== 'function') return;
        const target = readWindowZoomFactor(getZoomSource, limits);
        if (target !== null) live.setZoomFactor(target);
    };

    const applyZoomAction = action => {
        const live = getLiveWebContents(win);
        if (!live || typeof live.setZoomFactor !== 'function') return;
        const baseline = readWindowZoomFactor(getZoomSource, limits) ?? 1;
        const current = typeof live.getZoomFactor === 'function' ? live.getZoomFactor() : baseline;
        live.setZoomFactor(computeNextZoomFactor(current, action, { baseline, minZoom, maxZoom, step }));
    };

    contents.once?.('dom-ready', syncInitialZoom);

    // On Windows/Linux, child windows remove their native menu bar (win.setMenu(null)),
    // so register keyboard zoom shortcuts explicitly. On macOS the global View menu handles Cmd+=/-/0.
    if (platform !== 'darwin') {
        contents.on?.('before-input-event', (inputEvent, input) => {
            const action = matchZoomShortcut(input, { platform });
            if (!action) return;
            inputEvent.preventDefault();
            applyZoomAction(action);
        });
    }

    // Layout zoom via Ctrl+wheel; visual pinch zoom limits are intentionally left untouched.
    contents.on?.('zoom-changed', (_zoomEvent, direction) => {
        if (direction === 'in' || direction === 'out') applyZoomAction(direction);
    });
}

function restoreChildWindowBounds(boundsFile, limits, { screen } = {}) {
    if (!boundsFile) return null;
    const saved = windowBounds.readSavedBounds(boundsFile);
    if (!saved) return null;
    let workAreas = [];
    try {
        const displayApi = screen ?? require('electron').screen;
        workAreas = (displayApi?.getAllDisplays?.() || []).map(display => display?.workArea).filter(Boolean);
    } catch {
        // Fallback to default window geometry when display geometry cannot be queried.
    }
    return windowBounds.restoreBounds(saved, workAreas, limits);
}

function attachChildWindowBoundsPersistence(win, boundsFile, {
    label = 'ChildWindow',
    debounceMs = DEFAULT_BOUNDS_DEBOUNCE_MS,
    settleMs = DEFAULT_BOUNDS_SETTLE_MS,
} = {}) {
    if (!win || win.isDestroyed?.() || !boundsFile) return () => {};

    let saveTimer = null;
    let settleTimer = null;
    let trackingReady = settleMs <= 0;
    let detached = false;

    const clearTimers = () => {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
        }
    };

    const persistNow = () => {
        if (!trackingReady || win.isDestroyed?.()) return;
        if (typeof win.isVisible === 'function' && !win.isVisible()) return;
        windowBounds.writeSavedBounds(boundsFile, win, label);
    };

    const scheduleSave = () => {
        if (!trackingReady || win.isDestroyed?.()) return;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            persistNow();
        }, debounceMs);
    };

    const onReadyToShow = () => {
        if (detached || win.isDestroyed?.() || trackingReady) return;
        settleTimer = setTimeout(() => {
            settleTimer = null;
            if (!detached && !win.isDestroyed?.()) trackingReady = true;
        }, settleMs);
    };

    const onClose = () => {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        persistNow();
    };

    const detach = () => {
        if (detached) return;
        detached = true;
        clearTimers();
        win.removeListener?.('ready-to-show', onReadyToShow);
        win.removeListener?.('resize', scheduleSave);
        win.removeListener?.('move', scheduleSave);
        win.removeListener?.('maximize', scheduleSave);
        win.removeListener?.('unmaximize', scheduleSave);
        win.removeListener?.('close', onClose);
        win.removeListener?.('closed', detach);
    };

    if (!trackingReady) win.once?.('ready-to-show', onReadyToShow);
    win.on?.('resize', scheduleSave);
    win.on?.('move', scheduleSave);
    win.on?.('maximize', scheduleSave);
    win.on?.('unmaximize', scheduleSave);
    win.on?.('close', onClose);
    win.once?.('closed', detach);
    return detach;
}

module.exports = {
    MIN_ZOOM_FACTOR,
    MAX_ZOOM_FACTOR,
    ZOOM_STEP,
    buildTitleBarOverlay,
    attachThemeTitleBarOverlay,
    clampZoomFactor,
    matchZoomShortcut,
    computeNextZoomFactor,
    attachChildWindowZoom,
    restoreChildWindowBounds,
    attachChildWindowBoundsPersistence,
};
