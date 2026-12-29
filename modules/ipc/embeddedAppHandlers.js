'use strict';

function registerEmbeddedAppHandlers({ ipcMain, embeddedAppSessions, embeddedAppTasks }) {
    [
        'embedded-vchat-app:create',
        'embedded-vchat-app:list',
        'embedded-vchat-app:activate',
        'embedded-vchat-app:set-bounds',
        'embedded-vchat-app:close',
        'embedded-vchat-app:detach',
        'embedded-vchat-app:close-all',
        'embedded-vchat-app:cancel',
    ].forEach(channel => ipcMain.removeHandler(channel));
    const normalizeEmbeddedRequest = (payload, fallbackPoint = undefined) => (
        payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { requestId: String(payload.requestId || ''), action: payload.action, point: payload.point }
            : { requestId: '', action: payload, point: fallbackPoint }
    );
    const runEmbeddedTask = async (event, request, operation, execute) => {
        if (!request.requestId) return execute(null);
        try {
            return await embeddedAppTasks.run(event.sender, request.requestId, operation, execute);
        } catch (error) {
            return { success: false, error: error.message };
        }
    };
    ipcMain.handle('embedded-vchat-app:create', (event, payload) => {
        embeddedAppSessions.assertMainRenderer(event);
        const request = normalizeEmbeddedRequest(payload);
        return runEmbeddedTask(event, request, 'embedded:create', signal => (
            embeddedAppSessions.create(request.action, { signal })
        ));
    });
    ipcMain.handle('embedded-vchat-app:list', event => {
        embeddedAppSessions.assertMainRenderer(event);
        return embeddedAppSessions.list();
    });
    ipcMain.handle('embedded-vchat-app:activate', (event, appAction) => {
        embeddedAppSessions.assertMainRenderer(event);
        return embeddedAppSessions.activate(appAction || null);
    });
    ipcMain.handle('embedded-vchat-app:set-bounds', (event, appAction, bounds) => {
        embeddedAppSessions.assertMainRenderer(event);
        return embeddedAppSessions.setBounds(appAction, bounds);
    });
    ipcMain.handle('embedded-vchat-app:close', (event, payload) => {
        embeddedAppSessions.assertMainRenderer(event);
        const request = normalizeEmbeddedRequest(payload);
        return runEmbeddedTask(event, request, 'embedded:close', () => embeddedAppSessions.close(request.action));
    });
    ipcMain.handle('embedded-vchat-app:detach', (event, payload, legacyPoint) => {
        embeddedAppSessions.assertMainRenderer(event);
        const request = normalizeEmbeddedRequest(payload, legacyPoint);
        return runEmbeddedTask(event, request, 'embedded:detach', signal => (
            embeddedAppSessions.detach(request.action, request.point, { signal })
        ));
    });
    ipcMain.handle('embedded-vchat-app:cancel', (event, requestId) => {
        embeddedAppSessions.assertMainRenderer(event);
        return { success: true, cancelled: embeddedAppTasks.cancel(event.sender, requestId, 'renderer-cancelled') };
    });
    ipcMain.handle('embedded-vchat-app:close-all', async event => {
        embeddedAppSessions.assertMainRenderer(event);
        await embeddedAppSessions.closeAll();
        return { success: true };
    });
    ipcMain.removeAllListeners('embedded-vchat-app:request-close');
    ipcMain.on('embedded-vchat-app:request-close', async event => {
        const result = await embeddedAppSessions?.closeBySender(event.sender);
        if (!result?.success) {
            console.warn('[EmbeddedApps] Rejected child close request:', result?.error || 'unknown sender');
        }
    });
}

module.exports = { registerEmbeddedAppHandlers };
