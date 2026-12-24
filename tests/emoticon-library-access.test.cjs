const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const modulePath = require.resolve('../modules/ipc/emoticonHandlers.js');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

/** 真实的清单生成与缓存，只替换 Electron 的 IPC 和表情列表接口。 */
async function setup(t, { settings, cache, online = true }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-emoticon-'));
    const settingsFile = path.join(dir, 'settings.json');
    const write = value => fs.writeFileSync(settingsFile, JSON.stringify(value));
    write(settings);
    if (cache) fs.writeFileSync(path.join(dir, 'emoticon_library.json'), JSON.stringify(cache));
    const ipc = {}, sent = [], settingsManager = new EventEmitter();
    const load = Module._load, realFetch = globalThis.fetch;
    Module._load = function (request, ...rest) {
        return request === 'electron'
            ? { ipcMain: { handle: (name, fn) => { ipc[name] = fn; }, on: (name, fn) => { ipc[name] = fn; } } }
            : load.call(this, request, ...rest);
    };
    globalThis.fetch = async () => {
        if (!online) throw new Error('offline');
        return { ok: true, json: async () => ({ success: true, data: { '通用表情包': ['开心.png'] } }) };
    };
    delete require.cache[modulePath];
    const handlers = require(modulePath);
    t.after(() => {
        Module._load = load;
        globalThis.fetch = realFetch;
        delete require.cache[modulePath];
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await handlers.initialize({
        SETTINGS_FILE: settingsFile, APP_DATA_ROOT_IN_PROJECT: dir, settingsManager,
        mainWindow: { isDestroyed: () => false, webContents: { send: channel => sent.push(channel) } },
    });
    handlers.setupEmoticonHandlers();
    for (let i = 0; i < 10; i++) await tick();
    return {
        sent,
        urls: async () => (await ipc['get-emoticon-library']()).map(item => decodeURIComponent(item.url)),
        async change(value) {
            write(value);
            settingsManager.emit('settings-updated', value);
            for (let i = 0; i < 10; i++) await tick();
        },
    };
}

const settings = { vcpServerUrl: 'http://old:6005/v1/chat/completions', fileKey: 'old-key' };
const url = (host, key) => `http://${host}:6005/pw=${key}/images/通用表情包/开心.png`;

test('emoticon addresses follow a changed key or server without a restart', async t => {
    const f = await setup(t, { settings });
    assert.deepEqual(await f.urls(), [url('old', 'old-key')]);
    await f.change({ ...settings, fileKey: 'new-key' });
    assert.deepEqual(await f.urls(), [url('old', 'new-key')]);
    await f.change({ vcpServerUrl: 'http://new:6005/v1/chat/completions', fileKey: 'new-key' });
    assert.deepEqual(await f.urls(), [url('new', 'new-key')]);
});

test('a cached list saved with an old key is readdressed when the server cannot be reached', async t => {
    const f = await setup(t, {
        settings: { ...settings, fileKey: 'new-key' }, online: false,
        cache: [{ category: '通用表情包', filename: '开心.png', url: encodeURI(url('old', 'old-key')) }],
    });
    assert.deepEqual(await f.urls(), [url('old', 'new-key')]);
});

test('the window is told to reload only when the address or key changes', async t => {
    const f = await setup(t, { settings });
    await f.change({ ...settings, userName: 'someone' });
    assert.deepEqual(f.sent, []);
    await f.change({ ...settings, fileKey: 'new-key' });
    assert.deepEqual(f.sent, ['emoticon-library-updated']);
});

test('the chat preload exposes the reload event the URL fixer listens for', () => {
    const { api } = require('../preloads/api/emoticons.js');
    assert.equal(api.onEmoticonLibraryUpdated?.channel, 'emoticon-library-updated');
    assert.equal(api.onEmoticonLibraryUpdated.kind, 'subscription');
});
