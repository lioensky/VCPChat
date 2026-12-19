// modules/ipc/projectForgeHandlers.js
// ProjectForge 施工图 GUI 的主进程桥：直接复用插件模块（与分布式服务器同进程、同一模块实例），
// 因此写锁、工作区白名单、快照库都与 CLI 端完全一致。
// 支持主权库 (vchat) 与外部 MCP / 归档账本无状态寻址：外部账本 100% 物理只读，跨库回退落入主权守护工程。
'use strict';

const { ipcMain: defaultIpcMain, dialog, BrowserWindow } = require('electron');
// main.js 传入经 sidePaneIpcPolicy 包装过的 ipcMain（先查调用方窗口）；不传就用 Electron 的
let ipcMain = defaultIpcMain;
const path = require('path');
const fs = require('fs');

const PLUGIN_DIR = path.join(__dirname, '..', '..', 'VCPDistributedServer', 'Plugin', 'ProjectForge');
const CHANNELS = [
    'project-forge:list-ledgers',
    'project-forge:mount-ledger',
    'project-forge:unmount-ledger',
    'project-forge:list-projects',
    'project-forge:get-project',
    'project-forge:resolve-project',
    'project-forge:get-timeline',
    'project-forge:export-report',
    'project-forge:search-history',
    'project-forge:get-batch',
    'project-forge:get-batch-bulk',
    'project-forge:get-node',
    'project-forge:get-composite-group',
    'project-forge:stitch-provenance',
    'project-forge:get-node-diff-symbols',
    'project-forge:scan-write-impact',
    'project-forge:list-overlays',
    'project-forge:set-overlay',
    'project-forge:delete-overlay',
    'project-forge:adopt-workspace',
    'project-forge:revert-file',
    'project-forge:delete-project',
    'project-forge:accept-project',
    'project-forge:get-blueprint',
];

// 工程变更推送的订阅主题：
// - CHANGED_TOPIC ('project-forge')：主窗口状态面板与侧栏无键订阅（兼容既有消费端）
// - LEDGER_CHANGED_TOPIC ('project-forge.ledger')：按 ledgerId 带键订阅（按需启停外部账本 WAL 双擎水位脉冲）
const CHANGED_TOPIC = 'project-forge';
const LEDGER_CHANGED_TOPIC = 'project-forge.ledger';

let workspaceServiceRef = null;
let adoptWorkspaceRef = null;
let subscriptionsRef = null;
let forgeModule = null;
let registryInstance = null;
let listeningEvents = false;
let listeningRegistryEvents = false;

function setupEventListener() {
    if (listeningEvents) return;
    if (!forgeModule) forgeModule = require(path.join(PLUGIN_DIR, 'ProjectForgeService.js'));
    if (forgeModule?.events) {
        forgeModule.events.on('changed', payload => {
            subscriptionsRef?.publish(CHANGED_TOPIC, '', 'project-forge:changed', payload);
            const targetLedger = payload?.ledgerId || 'vchat';
            subscriptionsRef?.publish(LEDGER_CHANGED_TOPIC, targetLedger, 'project-forge:changed', payload);
            subscriptionsRef?.publish(LEDGER_CHANGED_TOPIC, 'all', 'project-forge:changed', payload);
        });
        listeningEvents = true;
    }
}

function readPluginConfig() {
    try {
        const envPath = path.join(PLUGIN_DIR, 'config.env');
        if (!fs.existsSync(envPath)) return {};
        return require('dotenv').parse(fs.readFileSync(envPath));
    } catch (error) {
        console.warn('[ProjectForgeGUI] Failed to read plugin config.env:', error.message);
        return {};
    }
}

function forge() {
    if (!forgeModule) forgeModule = require(path.join(PLUGIN_DIR, 'ProjectForgeService.js'));
    // 分布式服务器未启用时插件不会被初始化；此处按插件配置懒初始化。
    forgeModule.ensureRuntime({
        config: readPluginConfig(),
        services: { workspaceService: workspaceServiceRef },
        logger: console,
    });
    return forgeModule.gui;
}

function registry() {
    if (!registryInstance) {
        const { LedgerRegistry } = require(path.join(PLUGIN_DIR, 'LedgerRegistry.js'));
        registryInstance = new LedgerRegistry({
            getForge: () => forge(),
            pluginDir: PLUGIN_DIR,
            logger: console,
        });
    }
    if (!listeningRegistryEvents) {
        registryInstance.events.on('changed', payload => {
            const lid = payload?.ledgerId || '';
            if (lid) subscriptionsRef?.publish(LEDGER_CHANGED_TOPIC, lid, 'project-forge:changed', payload);
            subscriptionsRef?.publish(LEDGER_CHANGED_TOPIC, 'all', 'project-forge:changed', payload);
            subscriptionsRef?.publish(CHANGED_TOPIC, '', 'project-forge:changed', payload);
        });
        listeningRegistryEvents = true;
    }
    return registryInstance;
}

function isPrimaryOnly(ledgerId) {
    return !ledgerId || ledgerId === 'vchat';
}

function wrap(fn) {
    return async (_event, ...args) => {
        try {
            return { success: true, data: await fn(...args) };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    };
}

/**
 * @param {object} [options]
 * @param {object} [options.workspaceService]
 * @param {Function} [options.adoptWorkspace]
 * @param {object} [options.subscriptions] stateSubscriptions.js 的订阅表；第一个窗口订阅时才加载插件、挂上变更监听
 */
function initialize({ workspaceService = null, adoptWorkspace = null, subscriptions = null, ipcMain: injectedIpcMain = null } = {}) {
    ipcMain = injectedIpcMain || defaultIpcMain;
    workspaceServiceRef = workspaceService;
    adoptWorkspaceRef = typeof adoptWorkspace === 'function' ? adoptWorkspace : null;
    CHANNELS.forEach(channel => ipcMain.removeHandler(channel));
    if (subscriptions && subscriptions !== subscriptionsRef) {
        subscriptionsRef = subscriptions;
        subscriptions.declare(CHANGED_TOPIC, { onFirst: () => setupEventListener() });
        subscriptions.declare(LEDGER_CHANGED_TOPIC, {
            keyed: true,
            onFirst: key => {
                setupEventListener();
                if (!isPrimaryOnly(key)) registry().watchLedger(key);
            },
            onLast: key => {
                if (registryInstance && !isPrimaryOnly(key)) registryInstance.unwatchLedger(key);
            },
        });
    }

    ipcMain.handle('project-forge:list-ledgers', wrap((options = {}) => registry().listLedgers(options || {})));

    ipcMain.handle('project-forge:mount-ledger', async (event, payload = {}) => {
        try {
            const p = payload && typeof payload === 'object' ? payload : {};
            let dbPath = typeof p.dbPath === 'string' ? p.dbPath.trim() : '';
            if (!dbPath && p.pickDialog) {
                const dlgOpts = {
                    title: '挂载外部 ProjectForge 施工账本数据库（只读观测）',
                    properties: ['openFile'],
                    filters: [
                        { name: 'SQLite Database', extensions: ['db', 'sqlite', 'sqlite3'] },
                        { name: 'All Files', extensions: ['*'] },
                    ],
                };
                const owner = BrowserWindow.fromWebContents(event.sender);
                const picked = owner
                    ? await dialog.showOpenDialog(owner, dlgOpts)
                    : await dialog.showOpenDialog(dlgOpts);
                if (picked.canceled || !picked.filePaths?.length) {
                    return { success: true, data: { canceled: true } };
                }
                dbPath = picked.filePaths[0];
            }
            const res = await registry().mountLedger({ dbPath, label: p.label || '' });
            return { success: true, data: { canceled: false, ...res } };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    });

    ipcMain.handle('project-forge:unmount-ledger', wrap(ledgerId => registry().unmountLedger(String(ledgerId || ''))));

    ipcMain.handle('project-forge:list-projects', wrap((options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().listProjects(opts);
        return registry().listProjects(opts);
    }));

    ipcMain.handle('project-forge:get-project', wrap((projectId, options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().getProject(String(projectId || ''));
        return registry().getProject(String(projectId || ''), opts);
    }));

    ipcMain.handle('project-forge:resolve-project', wrap((projectId, options = {}) => (
        registry().resolveProjectAcrossLedgers(String(projectId || ''), options || {})
    )));

    ipcMain.handle('project-forge:get-timeline', wrap((projectId, options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().getTimeline(projectId, opts);
        return registry().getTimeline(projectId, opts);
    }));

    ipcMain.handle('project-forge:export-report', async (event, projectId, options = {}) => {
        try {
            const opts = options && typeof options === 'object' ? options : {};
            const report = isPrimaryOnly(opts.ledgerId)
                ? await forge().exportReport(String(projectId || ''))
                : await registry().exportReport(String(projectId || ''), opts);
            const dlgOptions = {
                title: '导出工程履历报告',
                defaultPath: report.filename,
                filters: [{ name: 'Markdown', extensions: ['md'] }],
            };
            const owner = BrowserWindow.fromWebContents(event.sender);
            const result = owner
                ? await dialog.showSaveDialog(owner, dlgOptions)
                : await dialog.showSaveDialog(dlgOptions);
            if (result.canceled || !result.filePath) return { success: true, data: { canceled: true } };
            await fs.promises.writeFile(result.filePath, report.markdown, 'utf8');
            return { success: true, data: { canceled: false, filePath: result.filePath } };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    });

    ipcMain.handle('project-forge:search-history', wrap((filters = {}) => {
        const f = filters && typeof filters === 'object' ? filters : {};
        if (isPrimaryOnly(f.ledgerId)) return forge().searchHistory(f);
        return registry().searchHistory(f);
    }));

    ipcMain.handle('project-forge:get-batch', wrap((projectId, batchId, options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().getBatchNodes(String(projectId || ''), batchId);
        return registry().getBatchNodes(String(projectId || ''), batchId, opts);
    }));

    ipcMain.handle('project-forge:get-batch-bulk', wrap((projectId, batchIds = [], options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().getBatchNodesBulk(String(projectId || ''), batchIds);
        return registry().getBatchNodesBulk(String(projectId || ''), batchIds, opts);
    }));

    ipcMain.handle('project-forge:get-node', wrap((projectId, nodeId, options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) return forge().getNodeDetail(String(projectId || ''), nodeId);
        return registry().getNodeDetail(String(projectId || ''), nodeId, opts);
    }));

    ipcMain.handle('project-forge:get-composite-group', wrap((payload = {}) => (
        registry().getCompositeGroupView(payload || {})
    )));

    ipcMain.handle('project-forge:stitch-provenance', wrap((payload = {}) => (
        registry().stitchProjectProvenance(payload || {})
    )));

    ipcMain.handle('project-forge:get-node-diff-symbols', wrap((payload = {}) => {
        const p = payload && typeof payload === 'object' ? payload : {};
        const items = Array.isArray(p.items) ? p.items : [];
        const hasCrossLedgerItem = items.some(item => item?.ledgerId && !isPrimaryOnly(item.ledgerId));
        if (isPrimaryOnly(p.ledgerId) && !hasCrossLedgerItem) {
            return forge().getNodeDiffSymbols(items, { dbPath: null });
        }
        return registry().getNodeDiffSymbols(p);
    }));

    ipcMain.handle('project-forge:scan-write-impact', wrap((projectId, options = {}) => {
        const opts = options && typeof options === 'object' ? options : {};
        if (isPrimaryOnly(opts.ledgerId)) {
            return forge().scanWriteImpact(String(projectId || ''), { dbPath: null });
        }
        return registry().scanWriteImpact(String(projectId || ''), opts);
    }));

    ipcMain.handle('project-forge:list-overlays', wrap(scope => forge().listOverlays(scope || null)));
    ipcMain.handle('project-forge:set-overlay', wrap((scope, key, payload) => forge().setOverlay(String(scope || ''), String(key || ''), payload)));
    ipcMain.handle('project-forge:delete-overlay', wrap((scope, key) => forge().deleteOverlay(String(scope || ''), String(key || ''))));

    ipcMain.handle('project-forge:adopt-workspace', wrap(async (payload = {}) => {
        if (!adoptWorkspaceRef) throw new Error('当前环境未接入工作区设置服务。');
        const dirPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
        const alias = typeof payload?.alias === 'string' ? payload.alias.trim() : '';
        const known = await registry().isKnownProjectDirectory(dirPath);
        if (!known) throw new Error('只能纳管已挂载施工账本中真实登记的工程根目录。');
        return adoptWorkspaceRef(dirPath, alias);
    }));

    ipcMain.handle('project-forge:revert-file', wrap((payload = {}) => {
        const p = payload && typeof payload === 'object' ? payload : {};
        if (isPrimaryOnly(p.ledgerId)) {
            return forge().revertFileChange({
                projectId: String(p.projectId || ''),
                nodeId: Number(p.nodeId),
                mode: p.mode === 'after' ? 'after' : 'before',
                signature: typeof p.signature === 'string' ? p.signature : '',
                reason: typeof p.reason === 'string' ? p.reason : '',
                dryRun: p.dryRun === true,
                force: p.force === true,
                ...(Object.prototype.hasOwnProperty.call(p, 'expectedHash') ? { expectedHash: p.expectedHash } : {}),
            });
        }
        return registry().revertFile(p);
    }));

    ipcMain.handle('project-forge:delete-project', wrap((projectId, signature, options = {}) => {
        if (!isPrimaryOnly(options?.ledgerId)) {
            throw new Error('外部账本受物理只读保护，禁止从施工台修改或删除外部库记录。');
        }
        return forge().deleteProject(projectId, signature);
    }));

    ipcMain.handle('project-forge:accept-project', wrap((projectId, signature, options = {}) => {
        if (!isPrimaryOnly(options?.ledgerId)) {
            throw new Error('外部账本受物理只读保护，无法直接改写外部库验收状态。');
        }
        return forge().acceptProject(projectId, signature);
    }));

    // 工程图纸：探测 blueprints/{projectId}.html 是否存在（仅主权库手工精绘图，外部库走动态画布）
    ipcMain.handle('project-forge:get-blueprint', wrap((projectId, options = {}) => {
        const id = String(projectId || '').trim();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('非法工程 ID。');
        if (!isPrimaryOnly(options?.ledgerId)) {
            return { exists: false, relPath: null };
        }
        const relPath = `VCPDistributedServer/Plugin/ProjectForge/blueprints/${id}.html`;
        return { exists: fs.existsSync(path.join(PLUGIN_DIR, 'blueprints', `${id}.html`)), relPath };
    }));
}

module.exports = { CHANGED_TOPIC, LEDGER_CHANGED_TOPIC, initialize };
