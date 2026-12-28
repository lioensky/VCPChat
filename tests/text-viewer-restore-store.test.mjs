import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    SCHEMA_VERSION,
    DEFAULT_FILE_NAME,
    MAX_RESTORE_WINDOWS,
    MAX_SCROLL_Y,
    CASCADE_OFFSET_PX,
    sanitizeScrollY,
    sanitizeBounds,
    sanitizeRestoreEntry,
    sanitizeRestoreEntries,
    parseRestorePayload,
    resolveRestoredWindowBounds,
    createTextViewerRestoreStore,
} = require('../modules/services/textViewerRestoreStore.js');

function makeTempDir(prefix = 'vcp-tv-restore-store-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('sanitizeRestoreEntry & sanitizeRestoreEntries validate fields, preserve duplicate scopes, clamp scrollY, and enforce MAX_RESTORE_WINDOWS', () => {
    assert.equal(sanitizeScrollY(-10), 0);
    assert.equal(sanitizeScrollY(NaN), 0);
    assert.equal(sanitizeScrollY(Infinity), 0);
    assert.equal(sanitizeScrollY('640'), 0);
    assert.equal(sanitizeScrollY(640.6), 641);
    assert.equal(sanitizeScrollY(MAX_SCROLL_Y + 500), MAX_SCROLL_Y);

    assert.equal(sanitizeBounds(null), null);
    assert.equal(sanitizeBounds({ x: 0, y: 0, width: 0, height: 500 }), null);
    assert.equal(sanitizeBounds({ x: NaN, y: 10, width: 800, height: 600 }), null);
    assert.deepEqual(
        sanitizeBounds({ x: 10.4, y: 20.6, width: 900.2, height: 700.8, maximized: true }),
        { x: 10, y: 21, width: 900, height: 701, maximized: true },
    );

    // Reject path traversal & unknown itemType & non-object inputs
    assert.equal(sanitizeRestoreEntry(null), null);
    assert.equal(sanitizeRestoreEntry({ scope: { itemType: 'unknown', itemId: 'nova', topicId: 't1' } }), null);
    assert.equal(sanitizeRestoreEntry({ scope: { itemType: 'agent', itemId: '../etc', topicId: 't1' } }), null);
    assert.equal(sanitizeRestoreEntry({ scope: { itemType: 'agent', itemId: 'nova', topicId: 'a/b' } }), null);

    // Valid entry strips derived fields (isSideChat, theme) and normalizes anchorMessageId / cursorIndex
    const clean = sanitizeRestoreEntry({
        scope: { itemType: 'group', itemId: 'grp1', topicId: 'sidechat_123_abc', isSideChat: true },
        anchorMessageId: '',
        cursorIndex: -3,
        scrollY: 320.2,
        theme: 'light',
        bounds: { x: 100, y: 50, width: 820, height: 680, maximized: false },
    });
    assert.deepEqual(clean, {
        scope: { itemType: 'group', itemId: 'grp1', topicId: 'sidechat_123_abc' },
        anchorMessageId: null,
        cursorIndex: 0,
        scrollY: 320,
        bounds: { x: 100, y: 50, width: 820, height: 680, maximized: false },
    });
    assert.equal('isSideChat' in clean.scope, false);
    assert.equal('theme' in clean, false);

    // Duplicate scopes are preserved; capped at MAX_RESTORE_WINDOWS
    const many = Array.from({ length: MAX_RESTORE_WINDOWS + 5 }, (_, i) => ({
        scope: { itemType: 'agent', itemId: 'nova', topicId: 'same_topic' },
        anchorMessageId: `m${i}`,
        cursorIndex: i,
        scrollY: i * 10,
    }));
    const cleanedList = sanitizeRestoreEntries(many);
    assert.equal(cleanedList.length, MAX_RESTORE_WINDOWS);
    assert.equal(cleanedList[0].anchorMessageId, 'm0');
    assert.equal(cleanedList[MAX_RESTORE_WINDOWS - 1].anchorMessageId, `m${MAX_RESTORE_WINDOWS - 1}`);

    // Wrong schema version rejected
    assert.deepEqual(parseRestorePayload({ version: 2, windows: many }), []);
    assert.deepEqual(parseRestorePayload({ version: SCHEMA_VERSION, windows: 'bad' }), []);
});

test('resolveRestoredWindowBounds keeps on-screen bounds, clamps oversized windows, and cascades disconnected secondary display onto primary with +28px offsets', () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1080 };
    const secondary = { x: 1920, y: 0, width: 2560, height: 1440 };

    // On-screen window preserves exact bounds
    const onScreen = resolveRestoredWindowBounds(
        { x: 200, y: 120, width: 920, height: 760, maximized: false },
        [primary, secondary],
        { primaryWorkArea: primary, fallbackIndex: 0 },
    );
    assert.deepEqual(onScreen, { x: 200, y: 120, width: 920, height: 760, maximized: false, usedFallback: false });

    // Window previously on disconnected secondary display falls back to primary with +28px cascade
    const lost0 = resolveRestoredWindowBounds(
        { x: 2200, y: 100, width: 920, height: 760, maximized: false },
        [primary],
        { primaryWorkArea: primary, fallbackIndex: 0 },
    );
    const lost1 = resolveRestoredWindowBounds(
        { x: 2400, y: 140, width: 920, height: 760, maximized: true },
        [primary],
        { primaryWorkArea: primary, fallbackIndex: 1 },
    );
    assert.equal(lost0.usedFallback, true);
    assert.equal(lost1.usedFallback, true);
    assert.equal(lost1.x - lost0.x, CASCADE_OFFSET_PX);
    assert.equal(lost1.y - lost0.y, CASCADE_OFFSET_PX);
    assert.equal(lost1.maximized, true);
    assert.ok(lost0.x >= primary.x && lost0.x + lost0.width <= primary.x + primary.width);
    assert.ok(lost1.y >= primary.y && lost1.y + lost1.height <= primary.y + primary.height);

    // Small screen clamps width/height and wraps cascade cleanly within bounds
    const tiny = { x: 0, y: 0, width: 640, height: 480 };
    const wrapped = resolveRestoredWindowBounds(
        { x: 3000, y: 3000, width: 1200, height: 900, maximized: false },
        [tiny],
        { primaryWorkArea: tiny, fallbackIndex: 9 },
    );
    assert.equal(wrapped.usedFallback, true);
    assert.equal(wrapped.width, 640);
    assert.equal(wrapped.height, 480);
    assert.equal(wrapped.x, 0);
    assert.equal(wrapped.y, 0);

    // Empty workAreas gracefully omits x/y
    const headless = resolveRestoredWindowBounds(null, [], { fallbackIndex: 0 });
    assert.equal(headless.usedFallback, true);
    assert.equal('x' in headless, false);
    assert.ok(headless.width > 0 && headless.height > 0);
});

test('early exit without hydration or touch never erases existing persisted session file', () => {
    const tmp = makeTempDir();
    try {
        const filePath = path.join(tmp, DEFAULT_FILE_NAME);
        const original = JSON.stringify({
            version: 1,
            savedAt: 1700000000000,
            windows: [{ scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 420 }],
        }, null, 2);
        fs.writeFileSync(filePath, original, 'utf8');

        const store = createTextViewerRestoreStore({ appDataRoot: tmp });
        const result = store.persistOnExitSync([]);
        assert.equal(result.skipped, true);
        assert.equal(result.wrote, false);
        assert.equal(fs.readFileSync(filePath, 'utf8'), original, 'persisted file must remain untouched on early exit');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('consumePersisted burns file + stale tmp synchronously, preserves duplicate entries by object identity, and merges live + pending on mid-restore exit', () => {
    const tmp = makeTempDir();
    try {
        const filePath = path.join(tmp, DEFAULT_FILE_NAME);
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(filePath, JSON.stringify({
            version: 1,
            savedAt: 1700000000000,
            windows: [
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 100 },
                { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 100 },
                { scope: { itemType: 'group', itemId: 'g1', topicId: 't2' }, anchorMessageId: 'm5', cursorIndex: 4, scrollY: 850 },
            ],
        }), 'utf8');
        fs.writeFileSync(tmpPath, 'stale tmp', 'utf8');

        const store = createTextViewerRestoreStore({ appDataRoot: tmp });
        const consumed = store.consumePersisted();
        assert.equal(consumed.alreadyConsumed, false);
        assert.equal(consumed.entries.length, 3);
        assert.equal(fs.existsSync(filePath), false, 'file must be burned immediately on consume');
        assert.equal(fs.existsSync(tmpPath), false, 'stale .tmp must be burned on consume');

        // Second consumePersisted is idempotent and does not clear pending queue
        const second = store.consumePersisted();
        assert.equal(second.alreadyConsumed, true);
        assert.equal(second.entries.length, 3);

        // Completing the first identical entry removes only that reference, preserving the second duplicate
        assert.equal(store.completePendingEntry(consumed.entries[0]), true);
        assert.equal(store.completePendingEntry(consumed.entries[0]), false);
        assert.equal(store.getPendingEntries().length, 2);

        // Mid-restore quit merges 1 already-live window + 2 remaining pending windows
        const live = [{
            scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' },
            anchorMessageId: 'm1',
            cursorIndex: 0,
            scrollY: 250,
            bounds: { x: 10, y: 20, width: 900, height: 700, maximized: false },
        }];
        const res = store.persistOnExitSync(live);
        assert.equal(res.wrote, true);
        assert.equal(res.count, 3);
        assert.equal(fs.existsSync(tmpPath), false);

        const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        assert.equal(persisted.version, 1);
        assert.equal(persisted.windows.length, 3);
        assert.equal(persisted.windows[0].scrollY, 250);
        assert.equal(persisted.windows[1].scrollY, 100);
        assert.equal(persisted.windows[2].scope.topicId, 't2');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('corrupt JSON on disk is burned gracefully, and empty exit cleans up old persisted file & tmp', () => {
    const tmp = makeTempDir();
    try {
        const filePath = path.join(tmp, DEFAULT_FILE_NAME);
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(filePath, '{corrupt json', 'utf8');
        fs.writeFileSync(tmpPath, 'leftover', 'utf8');

        const store = createTextViewerRestoreStore({ appDataRoot: tmp });
        const consumed = store.consumePersisted();
        assert.deepEqual(consumed.entries, []);
        assert.equal(fs.existsSync(filePath), false);
        assert.equal(fs.existsSync(tmpPath), false);

        // Write a session, then exit with zero open windows -> file must be deleted
        const w1 = store.persistOnExitSync([
            { scope: { itemType: 'agent', itemId: 'nova', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 50 },
        ]);
        assert.equal(w1.wrote, true);
        assert.equal(fs.existsSync(filePath), true);

        fs.writeFileSync(tmpPath, 'orphan tmp', 'utf8');
        const w2 = store.persistOnExitSync([]);
        assert.equal(w2.wrote, false);
        assert.equal(w2.skipped, false);
        assert.equal(fs.existsSync(filePath), false);
        assert.equal(fs.existsSync(tmpPath), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('markTouched enables persistence even if consumePersisted was never called, and respects maxWindows on write', () => {
    const tmp = makeTempDir();
    try {
        const store = createTextViewerRestoreStore({ appDataRoot: tmp, maxWindows: 2 });
        store.markTouched();
        const res = store.persistOnExitSync([
            { scope: { itemType: 'agent', itemId: 'a', topicId: 't1' }, anchorMessageId: 'm1', cursorIndex: 0, scrollY: 1 },
            { scope: { itemType: 'agent', itemId: 'a', topicId: 't2' }, anchorMessageId: 'm2', cursorIndex: 1, scrollY: 2 },
            { scope: { itemType: 'agent', itemId: 'a', topicId: 't3' }, anchorMessageId: 'm3', cursorIndex: 2, scrollY: 3 },
        ]);
        assert.equal(res.wrote, true);
        assert.equal(res.count, 2);
        const persisted = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.deepEqual(persisted.windows.map(w => w.scope.topicId), ['t1', 't2']);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('textViewerRestoreStore has zero Electron dependency', () => {
    const src = fs.readFileSync(new URL('../modules/services/textViewerRestoreStore.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /require\(['"]electron['"]\)/);
});
