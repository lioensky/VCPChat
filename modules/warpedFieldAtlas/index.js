'use strict';

// 双曲场图（应用功能模块，见 feature.json 和 docs/app-features.md）的主进程入口。
// - 开窗口：双曲场图与备忘、论坛一样，使用独立窗口。主窗口的应用入口只负责打开它。
// - 取数据：界面不直接碰后端的文件，也拿不到后端密钥。它把要读的路径交过来，这里带上设置里的地址和密钥去问后端插件
//   WarpedFieldAtlas（VCPToolBox 的 Plugin/WarpedFieldAtlas），只放行这几种只读路径。
// - 检索回放：只有双曲场图自己的窗口能用。查询文字和日记本名交到这里，由这里向后端插件发一次固定的请求，把回放记录交回界面。
// 删掉整个 modules/warpedFieldAtlas 目录，或在插件管理器里停用，Chat 照常运行。

const path = require('path');
const { pathToFileURL } = require('node:url');
const { normalizeVcpServerUrl } = require('../utils/vcpServerRoutes');

const CHANNEL = 'warped-field-atlas:get';
const OPEN = 'warped-field-atlas:open';
const REPLAY_DIARIES = 'warped-field-atlas:replay-diaries';
const REPLAY = 'warped-field-atlas:replay';
const WINDOW_FILE = path.join(__dirname, 'renderer', 'window.html');
const WINDOW_URL = pathToFileURL(WINDOW_FILE).href;
// 一次回放的输入上限：一行查询文字（后端同样限 500 字）、一个日记本名。
const REPLAY_TEXT_MAX = 500;
const REPLAY_FOLDER_MAX = 200;
// 场、节点详情、查询可以带 scope=diary（不含只属于思维簇的节点）；不带就是快照里的全部节点。
const ROUTE = /^\/(?:status|messages(?:\?q=[^&#\s]{0,600})?|field\/(?:tag|chunk)(?:(?:\/node\/\d{1,15})?(?:\?scope=diary)?|\/query\?(?:node=\d{1,15}|message=[A-Za-z0-9_-]{8,128}(?:&radius=0\.\d{1,4})?)(?:&scope=diary)?))$/;

/** allowed(event)：这次请求是不是来自允许的页面（主窗口，或双曲场图自己的窗口）。 */
function createHandler({ allowed, readSettings, fetchImpl = globalThis.fetch }) {
    return async (event, route) => {
        if (!allowed(event)) return { success: false, message: '此页面不能读取双曲场。' };
        if (typeof route !== 'string' || !ROUTE.test(route)) return { success: false, message: '请求不对。' };
        try {
            const settings = await readSettings();
            const origin = normalizeVcpServerUrl(settings.vcpServerUrl);
            if (!origin) throw new Error('invalid base');
            const response = await fetchImpl(new URL(`/api/plugins/WarpedFieldAtlas${route}`, origin), {
                headers: { Authorization: `Bearer ${settings.vcpApiKey}` },
                signal: AbortSignal.timeout(60000),
                redirect: 'error',
            });
            const body = await response.json().catch(() => null);
            if (!response.ok || body == null) {
                const fallback = response.status === 404 ? '后端的双曲场图插件尚未加载。' : '读取双曲场失败。';
                return { success: false, message: (body && typeof body.message === 'string' && body.message) || fallback };
            }
            return { success: true, data: body };
        } catch {
            return { success: false, message: '无法连接后端。' };
        }
    };
}

const isMainFrameOf = (win, event) => Boolean(win) && !win.isDestroyed()
    && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;

/** 检索回放只认双曲场图窗口里的原页面（window.html 的主框架）；主窗口和别的页面都不行。 */
function isAtlasSender(win, event) {
    return isMainFrameOf(win, event) && event.senderFrame.url === WINDOW_URL;
}

/**
 * 检索回放的两个入口共用这一个转发：query 为 false 时读日记本名单（GET /diaries），为 true 时做一次检索回放（POST /replay）。
 * 路径是固定的；查询文字和日记本名只进 JSON 正文，密钥只进请求头。失败时不读后端的正文，回给界面的只有这里写好的句子。
 */
function createReplayHandler({ allowed, readSettings, fetchImpl = globalThis.fetch, query = false }) {
    const route = query ? 'replay' : 'diaries';
    return async (event, text, folder) => {
        if (!allowed(event)) return { success: false, message: '此页面不能使用检索回放。' };
        if (query && (typeof text !== 'string' || !text.trim() || text.length > REPLAY_TEXT_MAX
            || typeof folder !== 'string' || !folder.trim() || folder.length > REPLAY_FOLDER_MAX)) {
            return { success: false, message: '请填写查询文字并选择日记本。' };
        }
        try {
            const settings = await readSettings();
            const origin = normalizeVcpServerUrl(settings.vcpServerUrl);
            if (!origin) throw new Error('invalid base');
            const headers = { Authorization: `Bearer ${settings.vcpApiKey}` };
            const init = {
                method: query ? 'POST' : 'GET', headers, redirect: 'error',
                // 后端给一次回放的时限是 75 秒，这里多等一会儿。
                signal: AbortSignal.timeout(query ? 90_000 : 60_000),
            };
            if (query) {
                headers['Content-Type'] = 'application/json';
                init.body = JSON.stringify({ text: text.trim(), folder });
            }
            const response = await fetchImpl(new URL(`/api/plugins/WarpedFieldAtlas/${route}`, origin), init);
            if (!response.ok) {
                const message = response.status === 404 ? '后端未提供检索回放接口。'
                    : response.status === 504 && query ? '检索回放超时，请稍后重试。'
                    : query ? '这次查询未能生成回放，请检查查询和日记本后重试。' : '无法读取日记本，请重试。';
                const timedOut = query && response.status === 504;
                return { success: false, message, ...(timedOut ? { code: 'REPLAY_TIMEOUT' } : {}) };
            }
            const data = await response.json().catch(() => null);
            if (query ? data?.schema !== 1 : !Array.isArray(data?.diaries)
                || data.diaries.some(name => typeof name !== 'string' || !name.trim())) {
                return { success: false, message: '后端返回的回放数据格式不受支持。' };
            }
            return { success: true, data: query ? data : { diaries: data.diaries } };
        } catch {
            return { success: false, message: '无法连接后端，请重试。' };
        }
    };
}

function register(host) {
    const { app, BrowserWindow, ipcMain } = require('electron');
    const { PRELOAD_ROLES, resolveAppPreload } = require('../services/preloadPaths');
    let atlasWindow = null;

    function openWindow() {
        if (atlasWindow && !atlasWindow.isDestroyed()) {
            if (atlasWindow.isMinimized()) atlasWindow.restore();
            atlasWindow.show();
            atlasWindow.focus();
            return;
        }
        const win = new BrowserWindow({
            width: 1440,
            height: 900,
            minWidth: 960,
            minHeight: 600,
            title: '双曲场图',
            frame: false,
            ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
            backgroundColor: '#14110e',
            show: false,
            icon: path.join(host.projectRoot, 'assets', 'icon.png'),
            webPreferences: {
                preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
                sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        atlasWindow = win;
        win.setMenu(null);
        win.loadFile(WINDOW_FILE);
        win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
        win.on('closed', () => { if (atlasWindow === win) atlasWindow = null; });
    }

    ipcMain.handle(CHANNEL, createHandler({
        allowed: event => isMainFrameOf(host.mainWindow, event) || isMainFrameOf(atlasWindow, event),
        readSettings: host.readSettings,
    }));
    const replayOptions = {
        allowed: event => isAtlasSender(atlasWindow, event),
        readSettings: host.readSettings,
    };
    ipcMain.handle(REPLAY_DIARIES, createReplayHandler(replayOptions));
    ipcMain.handle(REPLAY, createReplayHandler({ ...replayOptions, query: true }));
    ipcMain.handle(OPEN, event => {
        if (!isMainFrameOf(host.mainWindow, event)) return { success: false };
        openWindow();
        return { success: true };
    });
    return {
        dispose() {
            ipcMain.removeHandler(CHANNEL);
            ipcMain.removeHandler(OPEN);
            ipcMain.removeHandler(REPLAY_DIARIES);
            ipcMain.removeHandler(REPLAY);
            if (atlasWindow && !atlasWindow.isDestroyed()) atlasWindow.close();
        },
    };
}

module.exports = {
    register, createHandler, createReplayHandler, isMainFrameOf, isAtlasSender,
    CHANNEL, OPEN, REPLAY_DIARIES, REPLAY, ROUTE,
};
