'use strict';

const { vcpServerEndpoint } = require('../utils/vcpServerRoutes');

function registerModelCatalog({ ipcMain, settingsManager, getMainWindow, request = fetch }) {
    let models = [];
    let configuration;
    let generation = 0;

    function publish(sender, channel, payload) {
        const win = getMainWindow();
        const main = win && !win.isDestroyed() ? win.webContents : null;
        for (const target of new Set([sender, main])) {
            if (target && !target.isDestroyed()) target.send(channel, payload);
        }
    }

    async function refresh(sender) {
        const ticket = ++generation;
        const stale = () => ticket !== generation;
        const superseded = { success: false, superseded: true, models: [], count: 0 };
        let error = '读取模型配置失败';
        try {
            const { vcpServerUrl, vcpApiKey } = await settingsManager.readSettings();
            if (stale()) return superseded;
            if (configuration?.url !== vcpServerUrl || configuration?.key !== vcpApiKey) {
                models = [];
                configuration = { url: vcpServerUrl, key: vcpApiKey };
            }
            if (!vcpServerUrl) {
                error = '未配置模型服务器地址';
                throw new Error(error);
            }
            error = '请求模型列表失败';
            const response = await request(vcpServerEndpoint(vcpServerUrl, 'models'), {
                headers: { Authorization: `Bearer ${vcpApiKey}` },
                signal: AbortSignal.timeout(30000),
            });
            if (!response.ok) {
                error = `请求模型列表失败 (HTTP ${response.status})`;
                throw new Error(error);
            }
            error = '模型列表格式无效';
            const body = await response.json();
            if (stale()) return superseded;
            if (!Array.isArray(body?.data)) throw new Error(error);
            models = body.data;
        } catch {
            if (stale()) return superseded;
            publish(sender, 'models-update-failed', error);
            return { success: false, error, models, count: models.length };
        }
        publish(sender, 'models-updated', models);
        return { success: true, models, count: models.length };
    }

    ipcMain.handle('get-cached-models', () => models);
    ipcMain.handle('refresh-models', event => refresh(event.sender));
    for (const [channel, method, args, fallback] of [
        ['get-hot-models', 'getHotModels', () => [10], []],
        ['get-favorite-models', 'getFavoriteModels', () => [], []],
        ['toggle-favorite-model', 'toggleFavoriteModel', id => [id], { favorited: false }],
    ]) {
        ipcMain.handle(channel, async (_event, id) => {
            try {
                return await require('../modelUsageTracker')[method](...args(id));
            } catch (error) {
                console.warn(`[Models] ${channel} failed`, error);
                return fallback;
            }
        });
    }
    return { refresh };
}

module.exports = { registerModelCatalog };