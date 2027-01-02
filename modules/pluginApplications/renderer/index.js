export function install({ chatAPI: api }, win = window) {
    const owned = new Map();
    let revision = 0;
    const sync = async () => {
        const apps = win.nextUiApps;
        if (!apps) return;
        const ticket = ++revision;
        try {
            const rows = await api.listPluginApplications();
            if (ticket !== revision) return;
            const next = new Map(rows.map(row => [`plugin-${row.id}`, row]));
            for (const [id, app] of owned) {
                const row = next.get(id);
                if (row && row.mode === app.pluginMode && row.title === app.title && row.icon === app.launchpadIcon) continue;
                apps.unregister(id, app);
                owned.delete(id);
            }
            for (const [id, row] of next) {
                if (apps.get(id)) continue;
                const openWindow = async () => {
                    try { return await api.openPluginApplication(row.id); } catch { return false; }
                };
                owned.set(id, apps.register({ id, title: row.title, launchpadIcon: row.icon,
                    kind: 'internal', pluginMode: row.mode, windowOnly: row.mode === 'window',
                    embeddedPlugin: row.mode === 'window' ? null : { id, name: row.title, icon: row.icon, action: id, embed: true, detachable: row.mode === 'hybrid' },
                    openWindow: row.mode === 'tab' ? undefined : openWindow, mount() {} }));
            }
        } catch { console.warn('[PluginApplications] Directory unavailable'); }
    };
    const off = api.onPluginApplicationsChanged(sync);
    win.addEventListener('next-ui-apps-ready', sync);
    win.addEventListener('pagehide', () => {
        ++revision;
        off?.();
        win.removeEventListener('next-ui-apps-ready', sync);
        for (const [id, app] of owned) win.nextUiApps.unregister(id, app);
        owned.clear();
    }, { once: true });
    void sync();
}
