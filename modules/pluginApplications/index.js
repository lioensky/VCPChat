'use strict';
const { createApplicationSenderGuard, resolveWindowWebContents } = require('../ipc/applicationSender');

function register(host, ipcMain = require('electron').ipcMain) {
    const apps = new Map();
    const contents = () => resolveWindowWebContents(host.getMainWindow);
    const allowed = createApplicationSenderGuard({ getWebContents: contents });
    function notify() {
        try { contents()?.send('plugin-apps:changed'); } catch { /* window closing */ }
    }
    function add(meta, open, base, attach) {
        const { id, title, icon = 'plugin', mode } = meta;
        if (!['window','tab','hybrid'].includes(mode) || typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,79}$/.test(id)
            || typeof title !== 'string' || !title.trim() || title.length > 64 || /[<>]/.test(title)
            || !['plugin', 'widgets'].includes(icon) || apps.has(id) || (mode !== 'tab' && typeof open !== 'function')) return;
        const action = `plugin-${id}`;
        if (mode !== 'window') {
            if (!host.embeddedPlugins || typeof attach !== 'function') return;
            const path = require('node:path');
            const { realpathSync } = require('node:fs');
            try {
                const root = realpathSync(path.join(host.projectRoot, 'VCPDistributedServer/Plugin'));
                const dir = realpathSync(base);
                if (path.dirname(dir) !== root) return;
                const page = path.join(dir, 'ui/index.html');
                const preload = path.join(dir, 'preload.js');
                if (realpathSync(page) !== page || realpathSync(preload) !== preload) return;
                host.embeddedPlugins.set(action, { url: require('node:url').pathToFileURL(page).href + '?vcpEmbedded=1',
                    preload, attach, open: mode === 'hybrid' ? open : null });
            } catch { return; }
        }
        const item = { info: { id, title: title.trim(), icon, mode }, open: mode === 'tab' ? null : open };
        apps.set(id, item);
        notify();
        return item.revoke = () => {
            if (apps.get(id) !== item) return;
            apps.delete(id);
            if (mode !== 'window') {
                void host.closePluginTab(action);
                host.embeddedPlugins.delete(action);
            }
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
        for (const item of apps.values()) item.revoke();
        ipcMain.removeHandler('plugin-apps:list');
        ipcMain.removeHandler('plugin-apps:open');
    } };
}
module.exports = { register };
