// modules/ipc/modelTrajectoryHandlers.js
// 侧栏「调用轨迹」标签的主进程桥：把 modules/modelTrajectory.js 记录下来的每次模型调用交给渲染端展示。
// 对照 ZCode 的 model-io 轨迹（packages/services/src，Apache-2.0）：按会话（话题）读取、清空、打开记录目录、实时变更通知。
// - 仅放行主窗口（与终端侧栏同样校验：应用自己的 main.html 顶层页面，且就是当前主窗口）。
// - 渲染端只传 sessionKey，文件路径永远由主进程按净化后的 key 解析。
// - 变更通知按 (会话, 调用) 合并，100ms 一发，渲染端只需要知道「这条调用变了」。
'use strict';

const fs = require('fs');
const { ipcMain: defaultIpcMain, shell } = require('electron');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
const { onSenderGone } = require('./senderLifetime');
const { configureSharedRecorder, getSharedRecorder } = require('../modelTrajectory');
const { getToolRecordReader, isValidToolRecordId } = require('../toolRecordReader');
// initialize 可以传入领域激活器给的 ipcMain（见 domainActivator.js），不传就用 Electron 的
let ipcMain = defaultIpcMain;

const CHANNELS = [
    'model-trajectory:list',
    'model-trajectory:clear',
    'model-trajectory:open-directory',
    'model-trajectory:watch',
    'model-trajectory:unwatch',
    'model-trajectory:get-tool-records'
];
const NOTIFY_INTERVAL_MS = 100;
const MAX_LIST_LIMIT = 500;

/** @type {Map<Electron.WebContents, { refs: number, unsubscribe: Function, pending: Map<string, object>, timer: NodeJS.Timeout|null }>} */
const watchers = new Map();
const trackedSenders = new WeakMap(); // sender → 取消离开登记

let getMainWindow = () => null;
const isAllowedSender = createApplicationSenderGuard({ getMainWebContents: () => resolveWindowWebContents(getMainWindow) });

function sendChange(sender, payload) {
    if (!sender || sender.isDestroyed?.()) return;
    try {
        sender.send('model-trajectory:changed', payload);
    } catch (_error) {
        // 窗口正在销毁，忽略
    }
}

function stopWatcher(sender) {
    const watcher = watchers.get(sender);
    if (!watcher) return;
    watchers.delete(sender);
    if (watcher.timer) clearTimeout(watcher.timer);
    try {
        watcher.unsubscribe();
    } catch (_error) {
        // 已取消
    }
}

function trackSender(sender) {
    if (trackedSenders.has(sender)) return;
    trackedSenders.set(sender, onSenderGone(sender, () => {
        trackedSenders.delete(sender);
        stopWatcher(sender);
    }));
}

// 同一页面里可能开着几个轨迹标签，按次数计：最后一个 unwatch 才停止推送
function startWatcher(sender) {
    const existing = watchers.get(sender);
    if (existing) {
        existing.refs += 1;
        return;
    }
    const recorder = getSharedRecorder();
    if (!recorder) throw new Error('调用轨迹尚未启用。');
    const watcher = { refs: 1, unsubscribe: () => {}, pending: new Map(), timer: null };
    const flush = () => {
        watcher.timer = null;
        for (const change of watcher.pending.values()) sendChange(sender, change);
        watcher.pending.clear();
    };
    watcher.unsubscribe = recorder.subscribe((change) => {
        watcher.pending.set(`${change.sessionKey}/${change.id || ''}`, change);
        if (!watcher.timer) watcher.timer = setTimeout(flush, NOTIFY_INTERVAL_MS);
    });
    watchers.set(sender, watcher);
    trackSender(sender);
}

function releaseWatcher(sender) {
    const watcher = watchers.get(sender);
    if (!watcher) return;
    watcher.refs -= 1;
    if (watcher.refs <= 0) stopWatcher(sender);
}

function initialize({ rootDir, getMainWindow: getWindow = null, ipcMain: injectedIpcMain = null, toolRecordReader: injectedToolRecordReader = null } = {}) {
    ipcMain = injectedIpcMain || defaultIpcMain;
    getMainWindow = typeof getWindow === 'function' ? getWindow : () => null;
    CHANNELS.forEach((channel) => ipcMain.removeHandler(channel));
    if (rootDir) configureSharedRecorder({ rootDir });

    const denied = { success: false, error: '当前窗口无权查看调用轨迹。' };
    const failure = (error) => ({ success: false, error: error?.message || String(error) });
    const requireRecorder = () => {
        const recorder = getSharedRecorder();
        if (!recorder) throw new Error('调用轨迹尚未启用。');
        return recorder;
    };
    const validKey = (key) => typeof key === 'string' && key.length > 0 && key.length <= 300;

    ipcMain.handle('model-trajectory:list', async (event, sessionKey, options) => {
        if (!isAllowedSender(event)) return denied;
        if (!validKey(sessionKey)) return { success: false, error: '会话参数无效。' };
        try {
            const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(Number(options?.limit)) || 200));
            return { success: true, data: await requireRecorder().list(sessionKey, { limit }) };
        } catch (error) {
            return failure(error);
        }
    });

    ipcMain.handle('model-trajectory:clear', async (event, sessionKey) => {
        if (!isAllowedSender(event)) return denied;
        if (!validKey(sessionKey)) return { success: false, error: '会话参数无效。' };
        try {
            await requireRecorder().clear(sessionKey);
            return { success: true };
        } catch (error) {
            return failure(error);
        }
    });

    ipcMain.handle('model-trajectory:open-directory', async (event) => {
        if (!isAllowedSender(event)) return denied;
        try {
            const directory = requireRecorder().getDirectory();
            fs.mkdirSync(directory, { recursive: true });
            const problem = await shell.openPath(directory);
            return problem ? { success: false, error: problem } : { success: true, data: { directory } };
        } catch (error) {
            return failure(error);
        }
    });

    ipcMain.handle('model-trajectory:watch', (event) => {
        if (!isAllowedSender(event)) return denied;
        try {
            startWatcher(event.sender);
            return { success: true };
        } catch (error) {
            return failure(error);
        }
    });

    // 轨迹标签关掉（或视图休眠）就退掉自己那一份；只减本页面的计数
    ipcMain.handle('model-trajectory:unwatch', (event) => {
        if (!isAllowedSender(event)) return denied;
        releaseWatcher(event.sender);
        return { success: true };
    });

    ipcMain.handle('model-trajectory:get-tool-records', async (event, sessionKey, ids, options) => {
        if (!isAllowedSender(event)) return denied;
        if (!validKey(sessionKey)) return { success: false, error: '会话参数无效。' };
        if (!Array.isArray(ids)) return { success: false, error: '记录 ID 列表参数无效。' };
        const cleanIds = [...new Set(ids.filter(id => typeof id === 'string' && id.trim().length > 0).map(id => id.trim()))];
        if (cleanIds.length > 1) return { success: false, error: '单次仅支持查询一条工具记录。' };
        if (cleanIds.length === 1 && !isValidToolRecordId(cleanIds[0])) {
            return { success: false, error: '工具记录 ID 格式无效。' };
        }
        try {
            const reader = injectedToolRecordReader || getToolRecordReader();
            if (!reader) {
                return {
                    success: true,
                    data: {
                        records: {},
                        missingIds: cleanIds,
                        authStatus: 'unconfigured',
                        errorMessage: '工具记录查询尚未启用'
                    }
                };
            }
            const data = await reader.getRecords({
                sessionKey,
                ids: cleanIds,
                view: options?.view === 'summary' ? 'summary' : 'detail',
                forceRefresh: Boolean(options?.forceRefresh)
            });
            return { success: true, data };
        } catch (error) {
            return failure(error);
        }
    });
}

function disposeAll() {
    for (const sender of [...watchers.keys()]) stopWatcher(sender);
}

module.exports = { CHANNELS, initialize, disposeAll };
