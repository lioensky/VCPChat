'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { findAvatarUrl } = require('./agentHandlers');
const { BrowserWindow, ipcMain, nativeTheme, screen } = require('electron');
const { createTopicLibraryQuery } = require('../services/topicLibraryQuery');
const { createTopicOutlineBatch } = require('../services/topicOutlineBatch');
const { createTopicClassificationBatch } = require('../services/topicClassificationBatch');
const { moveRelative } = require('../shared/topicOrder');
const { conversationKey } = require('../services/historyMutationQueue');
const { applyTopicCategoryOperation } = require('../services/topicCategories');
const { previewMarkerMigration, applyMarkerMigration } = require('../services/topicMarkerMigration');
const { getCurrentFontScale, getCachedFontScale } = require('./themeHandlers');
const {
    buildTitleBarOverlay,
    attachThemeTitleBarOverlay,
    attachChildWindowZoom,
    restoreChildWindowBounds,
    attachChildWindowBoundsPersistence,
} = require('../services/childWindowSupport');

function initializeTopicLibrary({
    getMainWindow,
    agentDir,
    groupDir,
    userAvatarFile,
    historyQueue,
    statePath,
    agentConfigManager,
    jev,
    archiveHost,
    openChildWindows = [],
    getFontScale = getCurrentFontScale,
    getInitialFontScale = getCachedFontScale,
}) {
    const service = createTopicLibraryQuery({ agentDir, groupDir, historyQueue });
    const batch = createTopicOutlineBatch({ statePath, historyQueue, validateTopic: service.validateTopic });
    const boundsFile = statePath ? path.join(path.dirname(statePath), 'window-bounds.json') : null;
    let window;
    let initialScope = null;
    let sortPreferences = null;
    let purgeConfirmation = null;
    let activeClassification = null;
    function from(event, target) {
        return target && !target.isDestroyed() && event.sender === target.webContents
            && event.senderFrame === target.webContents.mainFrame;
    }
    function normalizeFontScale(scale) {
        return scale === 'small' || scale === 'large' ? scale : 'normal';
    }
    async function readFontScale() {
        try {
            return normalizeFontScale(await getFontScale?.());
        } catch {
            return 'normal';
        }
    }
    function readInitialFontScale() {
        try {
            return normalizeFontScale(getInitialFontScale?.());
        } catch {
            return 'normal';
        }
    }
    async function owners() {
        const result = [];
        for (const [itemType, dir] of [['agent', agentDir], ['group', groupDir]]) {
            let folders;
            try { folders = await fs.readdir(dir, { withFileTypes: true }); }
            catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            for (const folder of folders) {
                if (!folder.isDirectory()) continue;
                try {
                    const config = JSON.parse(await fs.readFile(path.join(dir, folder.name, 'config.json'), 'utf8'));
                    if (!Array.isArray(config.topics) || (itemType === 'group' && config.mode === 'game')) continue;
                    const avatar = itemType === 'agent' ? await findAvatarUrl(path.join(dir, folder.name)) : null;
                    result.push({ itemType, itemId: folder.name, name: typeof config.name === 'string' ? config.name : folder.name, avatar });
                } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
            }
        }
        const userAvatar = userAvatarFile ? await fs.stat(userAvatarFile).then(stat => stat.isFile() ? pathToFileURL(userAvatarFile).href : null, () => null) : null;
        return { owners: result, initialScope, sortPreferences, userAvatar,
            themeMode: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
            fontScale: await readFontScale() };
    }
    function updateSort(preferences) {
        sortPreferences = preferences;
        if (window && !window.isDestroyed()) window.webContents.send('topic-library:sort-changed', sortPreferences);
    }
    ipcMain.on('topic-library:sort-source-changed', (event, preferences) => {
        if (from(event, getMainWindow())) updateSort(preferences);
    });
    ipcMain.on('open-topic-library', (event, scope, preferences) => {
        if (!from(event, getMainWindow())) return;
        updateSort(preferences);
        if (window && !window.isDestroyed()) {
            if (window.isMinimized?.()) window.restore();
            window.show();
            window.focus();
            return;
        }
        initialScope = { itemType: scope?.itemType, itemId: scope?.itemId };
        const themeMode = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
        const initialFontScale = readInitialFontScale();
        const restoredBounds = restoreChildWindowBounds(boundsFile, { minWidth: 660, minHeight: 450 }, { screen });
        const win = new BrowserWindow({
            width: restoredBounds?.width || 1100,
            height: restoredBounds?.height || 760,
            ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
            minWidth: 660, minHeight: 450,
            title: 'VChat 话题库', show: false, titleBarStyle: 'hidden',
            ...(process.platform !== 'darwin'
                ? { titleBarOverlay: buildTitleBarOverlay({ isDark: themeMode === 'dark', height: 36 }) }
                : {}),
            webPreferences: { preload: path.join(__dirname, '../../preloads/topic-library.js'), sandbox: true,
                contextIsolation: true, nodeIntegration: false } });
        window = win;
        openChildWindows.push(win);
        win.setMenu(null);
        attachThemeTitleBarOverlay(win, { height: 36, nativeTheme });
        attachChildWindowZoom(win, { getZoomSource: getMainWindow });
        attachChildWindowBoundsPersistence(win, boundsFile, { label: 'TopicLibrary' });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.once('ready-to-show', () => {
            if (win.isDestroyed()) return;
            if (restoredBounds?.maximized) win.maximize();
            win.show();
        });
        win.once('closed', () => {
            const index = openChildWindows.indexOf(win);
            if (index !== -1) openChildWindows.splice(index, 1);
            if (window === win) { window = null; purgeConfirmation = null; }
        });
        win.loadFile(path.join(__dirname, '../../TopicLibrarymodules/index.html'), {
            query: { theme: themeMode, fontScale: initialFontScale },
        }).catch(error => {
            console.error('[TopicLibrary] Cannot open window:', error);
            if (!win.isDestroyed()) win.destroy();
        });
    });
    function notifyOwnerChanged(payload) {
        if (!payload || typeof payload !== 'object') return;
        for (const target of [getMainWindow(), window]) {
            if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
                target.webContents.send('topic-library:owner-changed', payload);
            }
        }
    }
    async function mutateOwner(request, change, kind) {
        const { itemType, itemId } = request;
        await service.loadOwnerConfig({ itemType, itemId });
        const checkedChange = async config => {
            await service.loadOwnerConfig({ itemType, itemId });
            if (config.mode === 'game' || !Array.isArray(config.topics)) throw new Error('无效的话题归属');
            return change(config);
        };
        const result = itemType === 'agent'
            ? await agentConfigManager.updateAgentConfig(itemId, async config => ({ ...config, ...await checkedChange(config) }))
            : await require('../../Groupmodules/groupchat').mutateGroupConfig(itemId, checkedChange);
        if (!result.success) throw new Error(result.error || '话题配置保存失败');
        if (kind === 'classification') return result.config;
        notifyOwnerChanged({ itemType, itemId, kind });
        return result.config;
    }
    async function changeCategories(request) {
        await mutateOwner(request, config => applyTopicCategoryOperation(config, request), 'category');
        return service.categories(request);
    }
    async function reorder(request) {
        const { itemType, itemId, sourceId, anchorId } = request;
        for (const topicId of [sourceId, anchorId]) conversationKey({ itemType: itemType ?? '', itemId, topicId });
        await mutateOwner(request, config => {
            const key = `${itemType}:${itemId}`;
            const stored = sortPreferences?.overrides?.find(([name]) => name === `vcp.topicPins.${key}`)?.[1];
            const slots = sortPreferences?.current === key ? sortPreferences.pins : JSON.parse(stored || '[]');
            const pins = new Map((Array.isArray(slots) ? slots : []).filter(entry => Array.isArray(entry)
                && Number.isSafeInteger(entry[1]) && entry[1] >= 0));
            return { topics: moveRelative(config.topics, request, pins) };
        }, 'order');
        return { success: true };
    }
    const guarded = operation => (event, request) => {
        if (!from(event, window)) throw new Error('话题库窗口以外不可调用此接口');
        return operation(request);
    };
    ipcMain.handle('topic-library:archive-move', guarded(async request => {
        const { itemType, itemId, action, topicIds, confirmation } = request ?? {};
        if (!archiveHost) return { unavailable: true, results: [] };
        if (!['archive', 'restore', 'purge-preview', 'purge'].includes(action) || !Array.isArray(topicIds) || !topicIds.length || topicIds.length > 20000) {
            throw new TypeError('无效的归档操作');
        }
        const ids = [...new Set(topicIds)];
        for (const topicId of ids) conversationKey({ itemType: itemType ?? '', itemId, topicId });
        let previewLocked = null;
        if (action === 'purge-preview' || action === 'purge') {
            const selection = JSON.stringify([itemType, itemId, ids]);
            if (action === 'purge-preview') {
                const config = await service.loadOwnerConfig({ itemType, itemId });
                const archived = new Map((config.archivedTopics ?? []).map(row => [row.id, row]));
                if (ids.some(id => id.startsWith('sidechat_') || !archived.has(id))) throw new Error('仅可永久删除已归档的普通话题');
                const locked = new Set(ids.filter(id => archived.get(id).marker?.deleteProtected === true));
                const token = randomUUID();
                purgeConfirmation = { token, selection, locked, expires: Date.now() + 60_000 };
                return { confirmation: token, count: ids.length, protectedCount: locked.size };
            }
            const saved = purgeConfirmation;
            purgeConfirmation = null;
            if (!saved || saved.token !== confirmation || saved.selection !== selection || Date.now() >= saved.expires) {
                throw new Error('永久删除确认已失效，请重新预览');
            }
            previewLocked = saved.locked;
        }
        const results = [];
        for (const topicId of ids) {
            if (previewLocked?.has(topicId)) {
                results.push({ topicId, success: false, code: 'TOPIC_DELETE_PROTECTED', error: '该话题在确认时开启了防删锁' });
                continue;
            }
            try {
                const result = await archiveHost.move({ itemType, itemId, topicId }, action);
                results.push({ ...result, success: true });
            } catch (error) { results.push({ topicId, success: false, code: error.code, error: error.message }); }
        }
        const moved = results.filter(row => row.success).map(row => row.topicId);
        if (moved.length) {
            notifyOwnerChanged({ itemType, itemId, kind: action, topicIds: moved });
        }
        return { results };
    }));
    ipcMain.handle('topic-library:owners', guarded(owners));
    ipcMain.handle('topic-library:query', guarded(service.query));
    ipcMain.handle('topic-library:preview', guarded(service.preview));
    ipcMain.handle('topic-library:categories', guarded(service.categories));
    ipcMain.handle('topic-library:category-distribution', guarded(service.categoryDistribution));
    ipcMain.handle('topic-library:category-change', guarded(changeCategories));
    ipcMain.handle('topic-library:main-assign-category', async (event, request) => {
        if (!from(event, getMainWindow())) throw new Error('仅主聊天窗口可快捷分类');
        const { itemType, itemId, topicId, categoryId } = request ?? {};
        conversationKey({ itemType: itemType ?? '', itemId, topicId });
        await changeCategories({ itemType, itemId, topicIds: [topicId], categoryId, action: 'assign' });
        return { success: true };
    });
    ipcMain.handle('topic-library:reorder', guarded(reorder));
    ipcMain.handle('topic-library:migration-preview', guarded(async scope => {
        const preview = previewMarkerMigration(await service.loadOwnerConfig(scope));
        return { ...preview, proposals: preview.proposals.map(({ topicIds, ...row }) => ({ ...row, count: topicIds.length })) };
    }));
    ipcMain.handle('topic-library:migration-change', guarded(async request => {
        await mutateOwner(request, config => applyMarkerMigration(config, request), 'category');
        return service.categories(request);
    }));
    ipcMain.handle('topic-library:select', guarded(service.select));
    ipcMain.handle('topic-library:batch-start', guarded(batch.start));
    ipcMain.handle('topic-library:batch-status', guarded(batch.status));
    ipcMain.handle('topic-library:batch-control', guarded(batch.control));
    const classification = createTopicClassificationBatch({ statePath: path.join(path.dirname(statePath), 'classification-batch.json'),
        historyQueue, loadOwnerConfig: service.loadOwnerConfig, mutateOwner, jev,
        onActivityChange: (scope, active) => {
            activeClassification = active ? scope : null;
            const payload = { ...scope, kind: 'classification-activity', active };
            const targets = active ? [getMainWindow()] : [getMainWindow(), window];
            for (const target of targets) {
                if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
                    target.webContents.send('topic-library:owner-changed', payload);
                }
            }
        } });
    ipcMain.handle('topic-library:classification-activity', event => {
        if (!from(event, getMainWindow())) throw new Error('仅主聊天窗口可查询分类活动');
        return activeClassification;
    });
    ipcMain.handle('topic-library:classification-preview', guarded(classification.preview));
    ipcMain.handle('topic-library:classification-start', guarded(classification.start));
    ipcMain.handle('topic-library:classification-status', guarded(classification.status));
    ipcMain.handle('topic-library:classification-control', guarded(classification.control));

    return {
        notifyOwnerChanged,
    };
}

module.exports = { initializeTopicLibrary };
