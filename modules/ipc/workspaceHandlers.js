// modules/ipc/workspaceHandlers.js
// 工作区管理：settings.workspaces 是唯一持久化来源，WorkspaceIndex 是内存投影。
// 所有增删改都走 settingsManager.updateSettings（带锁、原子写），
// 写入后通过 settings-updated 事件重新 configure 索引。
'use strict';

const { ipcMain: defaultIpcMain, dialog, BrowserWindow } = require('electron');
let ipcMain = defaultIpcMain;
const path = require('path');
const fs = require('fs-extra');
const fileManager = require('../fileManager');
const { WorkspaceIndex, normalizeWorkspaceList, sanitizeAlias } = require('../services/workspaceIndex');
const {
    normalizePromptSettings,
    expandWorkspacePlaceholders,
} = require('../services/workspacePromptPlaceholders');

const CHANNELS = [
    'workspaces:list',
    'workspaces:set-active',
    'workspaces:search',
    'workspaces:rebuild',
    'workspaces:add',
    'workspaces:remove',
    'workspaces:update',
    'workspaces:select-directory',
    'workspaces:expand-placeholders',
    'workspaces:get-prompt-settings',
    'workspaces:set-prompt-settings',
];

let workspaceIndex = null;
let settingsManagerRef = null;
// 全局"当前工作区"：只影响 @ 提及的默认搜索范围，不与 Agent / 话题绑定。
let activeWorkspaceId = null;
// {{VCPChatWorkSpace}} 系统提示占位符的行为设置（settings.workspacePromptSettings）。
let promptSettings = normalizePromptSettings(null);
let settingsListener = null;
let externalSettingsListener = null;

function getWorkspaceIndex() {
    return workspaceIndex;
}

/** 绝对路径 → 工作区归属；不在任何启用工作区内返回 null。 */
function resolveWorkspaceFile(absolutePath) {
    return workspaceIndex ? workspaceIndex.resolveFile(absolutePath) : null;
}

function applySettings(settings) {
    if (!workspaceIndex) return;
    workspaceIndex.configure(Array.isArray(settings?.workspaces) ? settings.workspaces : []);
    activeWorkspaceId = typeof settings?.activeWorkspaceId === 'string' ? settings.activeWorkspaceId : null;
    promptSettings = normalizePromptSettings(settings?.workspacePromptSettings);
}

function getPromptSettings() {
    return { ...promptSettings };
}

/** 展开文本中的 {{VCPChatWorkSpace}} / {{VCPChatWorkSpace:文件夹名}}；无占位符时原样返回。 */
function expandPlaceholders(text, snapshot = null) {
    return expandWorkspacePlaceholders(text, {
        index: workspaceIndex,
        activeWorkspaceId: snapshot ? snapshot.activeWorkspaceId : getActiveWorkspaceId(),
        settings: snapshot?.promptSettings || promptSettings,
    });
}

/** 当前工作区 id；已被移除或停用时视为未选择（全部工作区）。 */
function getActiveWorkspaceId() {
    if (!activeWorkspaceId || !workspaceIndex) return null;
    return workspaceIndex.list().some(ws => ws.id === activeWorkspaceId && ws.enabled) ? activeWorkspaceId : null;
}

function snapshot() {
    return { workspaces: workspaceIndex.list(), activeWorkspaceId: getActiveWorkspaceId() };
}

async function mutateWorkspaces(mutator) {
    if (!settingsManagerRef) throw new Error('SettingsManager 未初始化。');
    const result = await settingsManagerRef.updateSettings(current => {
        const list = normalizeWorkspaceList(current.workspaces);
        const next = normalizeWorkspaceList(mutator(list));
        // 当前工作区被移除时一并清空，避免悬空 id。
        const active = next.some(item => item.id === current.activeWorkspaceId) ? current.activeWorkspaceId : null;
        return { ...current, workspaces: next, activeWorkspaceId: active };
    });
    // writeSettings 会 emit settings-updated；这里再同步一次，保证返回值即最新状态。
    applySettings(result?.settings);
    return workspaceIndex.list();
}

async function createWorkspace({ path: raw, alias = '', createDir = false }) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw.trim())) throw new Error('工作区需要绝对路径');
    const dir = path.resolve(raw.trim());
    if (path.parse(dir).root === dir) throw new Error('不能把整个磁盘根目录登记为工作区。');
    if (createDir === true) await fs.mkdir(dir, { recursive: true });
    const real = await fs.realpath(dir);
    if (path.parse(real).root === real || !(await fs.stat(real)).isDirectory()) throw new Error('工作区必须是非磁盘根目录');
    const key = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    const name = sanitizeAlias(alias);
    const paths = new Set([key(real), key(dir)]);
    await Promise.all((workspaceIndex?.list() || []).map(async ws => {
        if (key(await fs.realpath(ws.path).catch(() => ws.path)) === key(real)) paths.add(key(ws.path));
    }));
    let created = false;
    const workspaces = await mutateWorkspaces(list => {
        created = !list.some(ws => paths.has(key(ws.path)));
        if (!created) return list;
        if (name && list.some(ws => ws.alias === name)) throw new Error('工作区别名已被使用');
        return [...list, { path: real, alias: name || undefined }];
    });
    const workspace = workspaces.find(ws => paths.has(key(ws.path)));
    if (!workspace) throw new Error('工作区登记未确认');
    return { success: true, created, workspace, workspaces };
}
function initialize({ settingsManager, logger = console, ipcMain: injectedIpcMain = null } = {}) {
    // 增删改只认主窗口，读取对带同一 preload 的语音、助手窗口开放：由 main.js 传入的包装 ipcMain 按 sidePaneIpcPolicy 执行
    ipcMain = injectedIpcMain || defaultIpcMain;
    settingsManagerRef = settingsManager;
    workspaceIndex?.dispose();
    workspaceIndex = new WorkspaceIndex({ logger });
    fileManager.setWorkspaceReferenceResolver(ref => workspaceIndex?.resolveReference(ref) || null);

    if (settingsManager) {
        if (settingsListener) settingsManager.off?.('settings-updated', settingsListener);
        if (externalSettingsListener) settingsManager.off?.('settings-external-updated', externalSettingsListener);
        settingsListener = settings => applySettings(settings);
        externalSettingsListener = payload => applySettings(payload?.settings);
        settingsManager.on?.('settings-updated', settingsListener);
        settingsManager.on?.('settings-external-updated', externalSettingsListener);
        settingsManager.readSettings()
            .then(applySettings)
            .catch(error => logger.warn?.('[Workspaces] Failed to read settings:', error.message));
    }

    CHANNELS.forEach(channel => ipcMain.removeHandler(channel));

    ipcMain.handle('workspaces:list', () => ({ success: true, ...snapshot() }));

    ipcMain.handle('workspaces:set-active', async (event, workspaceId = null) => {
        try {
            const target = typeof workspaceId === 'string' && workspaceId ? workspaceId : null;
            if (target && !workspaceIndex.list().some(ws => ws.id === target && ws.enabled)) {
                return { success: false, error: '该工作区不存在或已停用。', ...snapshot() };
            }
            const result = await settingsManagerRef.updateSettings(current => ({ ...current, activeWorkspaceId: target }));
            applySettings(result?.settings);
            return { success: true, ...snapshot() };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:search', async (_event, query, options = {}) => {
        try {
            const results = await workspaceIndex.search(typeof query === 'string' ? query : '', {
                alias: typeof options?.alias === 'string' ? options.alias : null,
                limit: Math.min(200, Math.max(1, Number(options?.limit) || 50)),
            });
            return { success: true, results };
        } catch (error) {
            return { success: false, error: error.message, results: [] };
        }
    });

    ipcMain.handle('workspaces:rebuild', async (event, workspaceId = null) => {
        try {
            return { success: true, workspaces: await workspaceIndex.rebuild(workspaceId || null) };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:add', async (event, rawPath, alias = '') => {
        try {
            return await createWorkspace({ path: rawPath, alias });
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:remove', async (event, workspaceId) => {
        try {
            const workspaces = await mutateWorkspaces(list => list.filter(item => item.id !== workspaceId));
            return { success: true, workspaces };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:update', async (event, workspaceId, patch = {}) => {
        try {
            let conflict = null;
            const workspaces = await mutateWorkspaces(list => list.map(item => {
                if (item.id !== workspaceId) return item;
                const next = { ...item };
                if (typeof patch.alias === 'string') {
                    const alias = sanitizeAlias(patch.alias);
                    if (!alias) {
                        conflict = '别名不能为空。';
                    } else if (list.some(other => other.id !== workspaceId && other.alias === alias)) {
                        conflict = `别名 "${alias}" 已被其他工作区使用。`;
                    } else {
                        next.alias = alias;
                    }
                }
                if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
                return next;
            }));
            return conflict ? { success: false, error: conflict, workspaces } : { success: true, workspaces };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:expand-placeholders', async (_event, text, snapshot = null) => {
        try {
            if (typeof text !== 'string') return { success: false, error: '文本必须是字符串。' };
            return { success: true, text: await expandPlaceholders(text, snapshot) };
        } catch (error) {
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('workspaces:get-prompt-settings', () => ({ success: true, settings: getPromptSettings() }));

    ipcMain.handle('workspaces:set-prompt-settings', async (event, patch = {}) => {
        try {
            if (!settingsManagerRef) throw new Error('SettingsManager 未初始化。');
            const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
            const result = await settingsManagerRef.updateSettings(current => ({
                ...current,
                workspacePromptSettings: normalizePromptSettings({
                    ...normalizePromptSettings(current.workspacePromptSettings),
                    ...source,
                }),
            }));
            applySettings(result?.settings);
            return { success: true, settings: getPromptSettings() };
        } catch (error) {
            return { success: false, error: error.message, settings: getPromptSettings() };
        }
    });

    ipcMain.handle('workspaces:select-directory', async event => {
        const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
        const result = await dialog.showOpenDialog(owner, {
            title: '选择工作区目录',
            properties: ['openDirectory'],
        });
        if (result.canceled || !result.filePaths?.length) return { success: false, canceled: true };
        return { success: true, path: result.filePaths[0] };
    });
}

function dispose() {
    if (settingsManagerRef) {
        if (settingsListener) settingsManagerRef.off?.('settings-updated', settingsListener);
        if (externalSettingsListener) settingsManagerRef.off?.('settings-external-updated', externalSettingsListener);
    }
    settingsListener = null;
    externalSettingsListener = null;
    fileManager.setWorkspaceReferenceResolver(null);
    workspaceIndex?.dispose();
    workspaceIndex = null;
}

/**
 * 供主进程内其他服务（如 VCPDistributedServer 的 direct 插件）使用的稳定只读门面。
 * 每次调用都读取当前 workspaceIndex，索引被重建/替换后无需重新注入。
 * 只暴露已启用工作区的路径信息，不提供任何写入 settings 的能力。
 */
const workspaceService = Object.freeze({
    /** 所有已登记工作区（含停用），字段：id, alias, path, enabled, status */
    list() {
        return workspaceIndex ? workspaceIndex.list().map(ws => ({
            id: ws.id,
            alias: ws.alias,
            path: ws.path,
            enabled: ws.enabled,
            status: ws.status,
        })) : [];
    },
    /** 已启用工作区的根目录列表，用作写入白名单 */
    getEnabledRoots() {
        return this.list().filter(ws => ws.enabled).map(ws => ws.path);
    },
    getActiveWorkspaceId,
    resolveFile: resolveWorkspaceFile,
    getPromptSettings,
    expandPlaceholders,
});

module.exports = {
    createWorkspace,
    initialize,
    dispose,
    getWorkspaceIndex,
    getActiveWorkspaceId,
    resolveWorkspaceFile,
    expandPlaceholders,
    getPromptSettings,
    workspaceService,
};