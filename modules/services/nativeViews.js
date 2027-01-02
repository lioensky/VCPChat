'use strict';
const path = require('node:path');
const { realpathSync, statSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('../ipc/applicationSender');

// A service name selects a presentation, never a privileged caller or a resource path.
function createNativeViews({ projectRoot, getMainWindow, close }, ipcMain = require('electron').ipcMain) {
    const embedded = new Map(), windows = new Map();
    const contents = () => resolveWindowWebContents(getMainWindow);
    const allowed = createApplicationSenderGuard({ getWebContents: contents, projectRoot });
    function changed() {
        try { contents()?.send('native-view:changed'); } catch { /* window closing */ }
    }
    function bind(name, base, view) {
        if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name) || windows.has(name)) return;
        const action = `native-${name}`;
        const open = typeof view.open === 'function' ? () => view.open() : null;
        const attach = typeof view.attach === 'function' ? wc => view.attach(wc) : null;
        if (!open && !attach) return;
        try {
            const root = realpathSync(path.join(projectRoot, 'VCPDistributedServer/Plugin'));
            const dir = path.join(root, name);
            if (realpathSync(base) !== dir || path.resolve(base) !== dir) return;
            if (attach) {
                const page = path.join(dir, 'ui/index.html'), preload = path.join(dir, 'preload.js');
                if (![page, preload].every(file => realpathSync(file) === file && statSync(file).isFile())) return;
                embedded.set(action, { url: pathToFileURL(page).href + '?vcpEmbedded=1', preload, attach, open });
            }
        } catch { return; }
        const entry = { open };
        windows.set(name, entry);
        changed();
        return () => {
            if (windows.get(name) !== entry) return;
            windows.delete(name);
            if (attach) {
                void close(action);
                embedded.delete(action);
            }
            changed();
        };
    }
    ipcMain.handle('native-view:ready', (event, name) => allowed(event) && windows.has(name));
    ipcMain.handle('native-view:open', async (event, name) => {
        if (!allowed(event)) return false;
        try { return await windows.get(name)?.open?.() === true; } catch { return false; }
    });
    return { embedded, bind };
}
module.exports = { createNativeViews };
