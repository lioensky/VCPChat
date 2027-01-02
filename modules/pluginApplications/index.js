'use strict';
const { createApplicationSenderGuard, resolveWindowWebContents } = require('../ipc/applicationSender');

function register(host, ipcMain = require('electron').ipcMain) {
    const apps = new Map();
    const contents = () => resolveWindowWebContents(host.getMainWindow);
    const allowed = createApplicationSenderGuard({ getWebContents: contents });
    function notify() {
        try { contents()?.send('plugin-apps:changed'); } catch { /* window closing */ }
    }
    function add(meta, open) {
        const { id, title, icon = 'plugin', mode } = meta;
        if (mode !== 'window' || typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,79}$/.test(id)
            || typeof title !== 'string' || !title.trim() || title.length > 64 || /[<>]/.test(title)
            || !['plugin', 'widgets'].includes(icon) || apps.has(id) || typeof open !== 'function') return;
        const item = { info: { id, title: title.trim(), icon }, open };
        apps.set(id, item);
        notify();
        return () => {
            if (apps.get(id) !== item) return;
            apps.delete(id);
            notify();
        };
    }
    ipcMain.handle('plugin-apps:list', event => allowed(event) ? Array.from(apps.values(), item => item.info) : []);
    ipcMain.handle('plugin-apps:open', async (event, id) => {
        if (!allowed(event)) return false;
        try { return (await apps.get(id)?.open()) === true; } catch { return false; }
    });
    host.setApplicationRegistrar(add);
    return { dispose() {
        host.setApplicationRegistrar(null);
        apps.clear();
        ipcMain.removeHandler('plugin-apps:list');
        ipcMain.removeHandler('plugin-apps:open');
    } };
}
module.exports = { register };
