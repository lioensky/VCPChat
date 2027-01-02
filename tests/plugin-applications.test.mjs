import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from '../modules/pluginApplications/index.js';
import { install } from '../modules/pluginApplications/renderer/index.js';

test('local window: late registration, main frame only, open and revoke', async () => {
    const url = new URL('../main.html', import.meta.url).href;
    const handlers = new Map(), apps = new Map();
    let add, changed, calls = 0;
    const sender = { mainFrame: { url }, getURL: () => url, getType: () => 'window', isDestroyed: () => false, send: () => changed() };
    const event = { sender, senderFrame: sender.mainFrame };
    const handle = register({ getMainWindow: () => ({ webContents: sender }), setApplicationRegistrar: fn => { add = fn; } }, {
        handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key),
    });
    const win = new EventTarget();
    win.nextUiApps = { get: id => apps.get(id), register: app => apps.set(app.id, app).get(app.id),
        unregister: (id, app) => apps.get(id) === app && apps.delete(id) };
    const open = handlers.get('plugin-apps:open');
    install({ chatAPI: { listPluginApplications: () => handlers.get('plugin-apps:list')(event),
        onPluginApplicationsChanged: fn => { changed = fn; }, openPluginApplication: id => open(event, id) } }, win);
    const meta = { id: 'sample', title: 'Sample', mode: 'window' };
    const revoke = add(meta, () => { calls++; return true; });
    assert.equal(add(meta, () => true), undefined);
    assert.equal(await open({ sender, senderFrame: { url } }, meta.id), false);
    const app = apps.get('plugin-sample');
    assert.equal(app.windowOnly, true);
    assert.equal(await app.openWindow(), true);
    revoke();
    assert.equal(await app.openWindow(), false);
    assert.equal(apps.size, 0);
    assert.equal(calls, 1);
    handle.dispose();
    assert.equal(handlers.size, 0);
});
