'use strict';

// 验证 Scriptorium 8 区域独立像素字号与性能开关设置存储（归一化、步进钳位、防抖落盘与 dispose 兜底）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const plain = (value) => ({ ...value });

function loadSettingsApi() {
    const code = fs.readFileSync(
        path.resolve(__dirname, '..', 'ScriptoriumModules', 'scriptorium-settings.js'),
        'utf8'
    );
    const sandbox = { window: {}, console, setTimeout, clearTimeout };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    return sandbox.window.ScriptoriumSettings;
}

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
    };
}

test('defaults preserve original pixel baseline and ignore legacy scale fields cleanly', () => {
    const api = loadSettingsApi();
    assert.deepEqual(plain(api.DEFAULTS), {
        trustNetworkFonts: false,
        reduceBlur: false,
        fsToolbar: 11,
        fsSidebar: 12,
        fsInspector: 11,
        fsPopup: 12,
        fsMicro: 7,
        fsReading: 14,
        fsCode: 12,
        fsHeading: 22,
        fontUi: '',
        fontSerif: '',
        fontMono: '',
    });

    const storage = createMemoryStorage({
        [api.STORAGE_KEY]: JSON.stringify({
            trustNetworkFonts: true,
            reduceBlur: true,
            uiScale: 1.5,
            headingScale: 1.4,
        }),
    });
    const store = api.createSettingsStore({ storage });
    assert.deepEqual(plain(store.snapshot()), {
        trustNetworkFonts: true,
        reduceBlur: true,
        fsToolbar: 11,
        fsSidebar: 12,
        fsInspector: 11,
        fsPopup: 12,
        fsMicro: 7,
        fsReading: 14,
        fsCode: 12,
        fsHeading: 22,
        fontUi: '',
        fontSerif: '',
        fontMono: '',
    });
    store.dispose();
});

test('normalizes out-of-range, stepSetting clamping, font stack sanitization, and corrupted values safely', () => {
    const api = loadSettingsApi();
    const storage = createMemoryStorage({
        [api.STORAGE_KEY]: JSON.stringify({
            fsToolbar: 99,
            fsSidebar: '2',
            fsPopup: 99,
            fsReading: 'bad',
            fsMicro: null,
            fsCode: 15.6,
        }),
    });
    const store = api.createSettingsStore({ storage });
    assert.deepEqual(plain(store.snapshot()), {
        trustNetworkFonts: false,
        reduceBlur: false,
        fsToolbar: 18,
        fsSidebar: 10,
        fsInspector: 11,
        fsPopup: 20,
        fsMicro: 7,
        fsReading: 14,
        fsCode: 16,
        fsHeading: 22,
        fontUi: '',
        fontSerif: '',
        fontMono: '',
    });

    assert.equal(
        store.set('fontUi', ' "Cascadia Mono", "Noto Sans CJK SC";{}<> '),
        '"Cascadia Mono", "Noto Sans CJK SC"'
    );
    assert.equal(store.set('fontSerif', 123), '');

    assert.equal(store.set('fsInspector', 14.2), 14);
    assert.equal(store.set('fsHeading', 3), 16);
    assert.equal(store.set('fsHeading', 99), 36);
    assert.equal(store.stepSetting('fsToolbar', -1), 17);
    assert.equal(store.stepSetting('fsToolbar', 5), 18);
    assert.equal(store.stepSetting('fsSidebar', -5), 10);
    assert.equal(store.stepSetting('unknownKey', 1), undefined);
    assert.throws(() => store.set('unknownKey', 1), { name: 'TypeError' });
    store.dispose();
});

test('debounced persist flushes synchronously on flush() and dispose(), and resetAppearance preserves trustNetworkFonts', async () => {
    const api = loadSettingsApi();
    let writes = 0;
    const rawMap = new Map();
    const storage = {
        getItem: (k) => (rawMap.has(k) ? rawMap.get(k) : null),
        setItem: (k, v) => { writes += 1; rawMap.set(k, String(v)); },
    };
    const store = api.createSettingsStore({ storage });
    const events = [];
    const trustChanges = [];
    store.subscribe('*', (snap, keys, meta) => events.push({ snap: plain(snap), keys: [...keys], meta: { ...meta } }));
    store.subscribe('trustNetworkFonts', (val, _snap, meta) => trustChanges.push({ val, meta: { ...meta } }));

    // preview-only set with persist: false does not touch storage
    assert.equal(store.set('fsToolbar', 14, { persist: false }), 14);
    assert.equal(writes, 0);
    store.persist();
    assert.equal(writes, 1);

    // debounced step does not write immediately, but dispose() flushes synchronously
    assert.equal(store.stepSetting('fsPopup', 2, { persist: 'debounced' }), 14);
    assert.equal(writes, 1);

    // external snapshot syncs memory and fires trustNetworkFonts listener without writing storage again
    store.applyExternalSnapshot({
        trustNetworkFonts: true,
        reduceBlur: true,
        fsSidebar: 16,
        unknownOldField: 999,
    });
    assert.equal(writes, 1);
    assert.equal(store.get('trustNetworkFonts'), true);
    assert.equal(store.get('reduceBlur'), true);
    assert.equal(store.get('fsSidebar'), 16);
    assert.equal(trustChanges.length, 1);
    assert.equal(trustChanges[0].val, true);
    assert.equal(trustChanges[0].meta.external, true);

    const resetSnap = store.resetAppearance();
    assert.equal(writes, 2);
    assert.equal(resetSnap.trustNetworkFonts, true);
    assert.equal(resetSnap.reduceBlur, false);
    assert.equal(resetSnap.fsToolbar, 11);
    assert.equal(resetSnap.fsSidebar, 12);
    assert.equal(resetSnap.fsPopup, 12);
    assert.equal(resetSnap.fsHeading, 22);
    assert.equal(resetSnap.fontUi, '');
    assert.equal(resetSnap.fontSerif, '');
    assert.equal(resetSnap.fontMono, '');

    // start another debounced write and dispose before timer fires
    assert.equal(store.set('fsCode', 18, { persist: 'debounced' }), 18);
    assert.equal(writes, 2);
    store.dispose();
    assert.equal(writes, 3);
    assert.equal(JSON.parse(rawMap.get(api.STORAGE_KEY)).fsCode, 18);
});

test('onPersist hook fires on real persists, skips silentRemote, and forwards startup meta', () => {
    const api = loadSettingsApi();
    const storage = createMemoryStorage();
    const remoteSaves = [];
    const trustMetas = [];
    const store = api.createSettingsStore({
        storage,
        onPersist: (snap) => remoteSaves.push(plain(snap)),
    });
    store.subscribe('trustNetworkFonts', (_val, _snap, meta) => trustMetas.push({ ...meta }));

    assert.equal(store.hasLocalChanges(), false);
    store.applyExternalSnapshot({ trustNetworkFonts: true, fsToolbar: 13 }, { startup: true });
    assert.equal(store.hasLocalChanges(), false);
    assert.equal(trustMetas.length, 1);
    assert.equal(trustMetas[0].startup, true);

    store.persist({ silentRemote: true });
    assert.equal(remoteSaves.length, 0);

    store.set('fsPopup', 15);
    assert.equal(store.hasLocalChanges(), true);
    assert.equal(remoteSaves.length, 1);
    assert.equal(remoteSaves[0].fsPopup, 15);
    store.dispose();
});

test('composePickedFontStack keeps CSS generic families after named fallback fonts', () => {
    const code = fs.readFileSync(
        path.resolve(__dirname, '..', 'ScriptoriumModules', 'scriptorium-settings-dialog.js'),
        'utf8'
    );
    const sandbox = { window: {}, console };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    const { composePickedFontStack } = sandbox.window.ScriptoriumSettingsDialog;

    assert.equal(
        composePickedFontStack('"Mono Sans", sans-serif', 'Noto Sans CJK SC', 'append'),
        '"Mono Sans", "Noto Sans CJK SC", sans-serif'
    );
    assert.equal(
        composePickedFontStack('"Old Primary", "Noto Sans CJK SC", sans-serif', 'New Primary', 'primary'),
        '"New Primary", "Noto Sans CJK SC", sans-serif'
    );
});
