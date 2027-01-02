const { normalizeVcpServerUrl, vcpChatUrl } = require('../utils/vcpServerRoutes');
/**
 * modules/ipc/desktopHandlers.js
 * VCPdesktop IPC 处理模块
 * 负责：桌面窗口创建管理、流式推送转发、收藏系统持久化、快捷方式解析及启动、Dock持久化、布局持久化、壁纸文件选择、VChat内部应用启动
 */

const { BrowserWindow, ipcMain, app, screen, shell, dialog, nativeTheme } = require('electron');
const path = require('path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('url');
const fs = require('fs-extra');
const desktopMetrics = require('./desktopMetrics');
const windowService = require('../services/windowService');
const WINDOW_APP_IDS = require('../services/windowAppIds');
const { PRELOAD_ROLES, resolveAppPreload } = require('../services/preloadPaths');
const { resolvePreferredEnvTargetNameSync } = require('../../VCPDistributedServer/shared/envBootstrap');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
const { SenderTaskRegistry, REQUEST_ID_PATTERN } = require('../services/senderTaskRegistry');
const { replaceFile } = require('../utils/atomicReplace');
const { readBookmarkMarks } = require('../services/turnBookmarks');
const humanToolboxHandlers = require('./humanToolboxHandlers');

// --- 模块状态 ---
let desktopWindow = null;
let mainWindow = null;
let openChildWindows = [];
let appSettingsManager = null;
let appFeatures = null; // modules/appFeatures.js：插件管理器里一并列出应用功能模块
let appDataRootPath = path.join(__dirname, '..', '..', 'AppData');
let getChatDataService = () => null;
let confirmWidgetCapabilityHook = null;
let desktopTasks = null;
let desktopTaskSeq = 0;
let alwaysOnBottomEnabled = false;
let alwaysOnBottomInterval = null;
let pendingAutoSpawnQueue = []; // 🌟 开门迎客离线挂件待上屏队列

// --- 独立 Electron App 子进程引用（防止重复启动） ---
const standaloneAppProcesses = new Map(); // appDir -> child_process
let componentShowcaseWindow = null;
let standaloneProcessCleanupRegistered = false;

// --- VChat 内部子窗口单例引用 ---
let vchatForumWindow = null;
let vchatMemoWindow = null;
let vchatLogWindow = null;
let vchatTranslatorWindow = null;
let vchatMusicWindow = null;
let vchatThemesWindow = null;
let vchatTaskWindow = null;
let vchatPluginManagerWindow = null;
let vchatHumanToolboxWindow = null;
let vchatProjectForgeWindow = null;
let vchatGameWindow = null;
let vchatMijiaWindow = null;
let vchatNewsWindow = null;

// --- 收藏系统路径 - 使用项目根目录的 AppData ---
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
let DESKTOP_WIDGETS_DIR = path.join(PROJECT_ROOT, 'AppData', 'DesktopWidgets');
let DESKTOP_DATA_DIR = path.join(PROJECT_ROOT, 'AppData', 'DesktopData');
let DOCK_CONFIG_PATH = path.join(DESKTOP_DATA_DIR, 'dock.json');
let LAYOUT_CONFIG_PATH = path.join(DESKTOP_DATA_DIR, 'layout.json');
let CATALOG_PATH = path.join(DESKTOP_WIDGETS_DIR, 'CATALOG.md');
let WIDGET_GRANTS_PATH = path.join(DESKTOP_DATA_DIR, 'widget-grants.json');
let layoutOpQueue = Promise.resolve(), catalogOpQueue = Promise.resolve(), grantsOpQueue = Promise.resolve(), grantsCache = null;
const sessionGrants = new Map(), liveWidgetSources = new Map(), inflightPrompts = new Map();
const RECORD_PROXY_TOOLS = new Set(['ToolCallRecordQuery', 'WorkflowManager']);
const sha256Hex = (text) => createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
const isReservedBuiltinId = (v) => typeof v === 'string' && /^builtin-/i.test(v.trim());

const clearWidgetSessionGrants = (id) => { for (const k of sessionGrants.keys()) if (k === id || k.startsWith(`${id}::`)) sessionGrants.delete(k); };
function noteLiveWidgetSource(widgetId, content, title = '') {
    const id = typeof widgetId === 'string' ? widgetId.trim() : '';
    if (!id || isReservedBuiltinId(id)) return null;
    sessionGrants.delete(`${id}::ephemeral`);
    if (content === null) { liveWidgetSources.delete(id); return null; }
    const hash = sha256Hex(content);
    liveWidgetSources.set(id, { hash, ...(title ? { title } : {}) });
    return hash;
}
function resolveAsyncInnerCap(rawInner, inputs) {
    let s = typeof rawInner === 'string' ? rawInner.trim() : '';
    const m = /^\$inputs\.([a-zA-Z0-9_]+)$/.exec(s);
    if (m && typeof inputs?.[m[1]] === 'string') s = inputs[m[1]].trim();
    return (!s || /[$]|{{/.test(s)) ? 'AsyncToolRunner:*' : s;
}
function collectWorkflowTools(rawDef, depth = 0, inputs = null) {
    const def = rawDef?.definition || rawDef?.workflow || rawDef;
    const stepList = depth <= 16 && def && typeof def === 'object' && !Array.isArray(def)
        ? (Array.isArray(def.steps) ? def.steps : (def.steps && typeof def.steps === 'object' ? Object.values(def.steps) : null))
        : null;
    if (!stepList) return { valid: false, tools: [] };
    const tools = new Set();
    for (const rawStep of stepList) {
        let spec = rawStep, d = depth;
        while (spec && spec.op === 'map' && d < 16) { spec = spec.iterator; d += 1; }
        if (!spec || typeof spec !== 'object' || d >= 16) return { valid: false, tools: [] };
        if (spec.op === 'llm') tools.add('workflow:llm');
        const tName = typeof (spec.tool || spec.toolName) === 'string' ? (spec.tool || spec.toolName).trim() : '';
        if (spec.op === 'tool' && !tName) return { valid: false, tools: [] };
        if (tName) {
            tools.add(tName);
            if (tName === 'AsyncToolRunner') tools.add(resolveAsyncInnerCap(spec.args?.tool ?? spec.args?.toolName, inputs));
        }
        if (spec.steps) {
            const sub = collectWorkflowTools(spec, d + 1, inputs);
            if (!sub.valid) return { valid: false, tools: [] };
            sub.tools.forEach(t => tools.add(t));
        }
    }
    return { valid: true, tools: [...tools] };
}

async function loadWidgetGrantsMap() {
    if (grantsCache) return grantsCache;
    const doc = await fs.readJson(WIDGET_GRANTS_PATH).catch(() => null);
    return (grantsCache = (doc?.version === 1 && doc.grants && typeof doc.grants === 'object' && !Array.isArray(doc.grants)) ? doc.grants : {});
}

function mutateWidgetGrants(mutator) {
    const op = grantsOpQueue.then(async () => {
        const grants = await loadWidgetGrantsMap();
        if (mutator(grants) === false) return;
        if (await fs.pathExists(DESKTOP_DATA_DIR)) await replaceFile(WIDGET_GRANTS_PATH, JSON.stringify({ version: 1, grants }, null, 2)).catch(() => {});
    });
    grantsOpQueue = op.catch(() => {});
    return op;
}

const persistWidgetGrantEntry = (grantKey, sourceHash, caps = []) => (!grantKey || !sourceHash || !caps.length) ? Promise.resolve() : mutateWidgetGrants((grants) => {
    const prev = grants[grantKey]?.sourceHash === sourceHash ? grants[grantKey].caps || [] : [];
    grants[grantKey] = { sourceHash, caps: [...new Set([...prev, ...caps.filter(Boolean)])], updatedAt: Date.now() };
});

async function resolveAuthoritativeWidgetContext(rawWidgetId) {
    const widgetId = typeof rawWidgetId === 'string' ? rawWidgetId.trim() : '';
    const savedId = /^fav-(.+)-\d+$/.exec(widgetId)?.[1] || widgetId;
    const widgetDir = savedId ? resolveWidgetDir(savedId) : null;
    let diskHash = null, title = widgetId || '未命名桌面挂件';
    if (widgetDir && await fs.pathExists(path.join(widgetDir, 'widget.html'))) {
        try {
            const files = (await fs.readdir(widgetDir)).filter(f => f === 'widget.html' || /\.(?:js|css)$/i.test(f)).sort();
            const parts = await Promise.all(files.map(async f => (files.length === 1 ? fs.readFile(path.join(widgetDir, f), 'utf8') : `${f}\0${await fs.readFile(path.join(widgetDir, f), 'utf8')}`)));
            diskHash = sha256Hex(parts.join('\n'));
            const meta = await fs.readJson(path.join(widgetDir, 'meta.json')).catch(() => null);
            if (meta?.name) title = meta.name;
        } catch { /* ignore */ }
    }
    const live = widgetId ? liveWidgetSources.get(widgetId) : null;
    if (live?.title && title === widgetId) title = live.title;
    const sourceHash = (diskHash && live?.hash && diskHash !== live.hash) ? sha256Hex(`${diskHash}:${live.hash}`) : (diskHash || live?.hash || null);
    const grantKey = diskHash ? savedId : (widgetId || '__anon__');
    return { widgetId: widgetId || grantKey, grantKey, sourceHash, sessionKey: `${grantKey}::${sourceHash || 'ephemeral'}`, title };
}

async function getGrantedCapsForWidget(rawWidgetId, preCtx = null) {
    const ctx = preCtx || await resolveAuthoritativeWidgetContext(rawWidgetId), out = new Set(sessionGrants.get(ctx.sessionKey) || []);
    const p = ctx.sourceHash ? (await loadWidgetGrantsMap())[ctx.grantKey] : null;
    if (p?.sourceHash === ctx.sourceHash && Array.isArray(p.caps)) p.caps.forEach(c => out.add(c));
    return out;
}

async function ensureWidgetCapability(rawWidgetId, requiredTools = [], requiredWorkflow = null) {
    const cleanTools = [...new Set(requiredTools.map(t => String(t || '').trim()).filter(Boolean))];
    const cleanWf = typeof requiredWorkflow === 'string' && requiredWorkflow.trim() && requiredWorkflow !== '_inline' ? requiredWorkflow.trim() : null;
    const reqCaps = [...cleanTools, ...(cleanWf ? [`wf:${cleanWf}`] : [])];
    if (!reqCaps.length) return { allowed: true };
    const ctx = await resolveAuthoritativeWidgetContext(rawWidgetId), granted = await getGrantedCapsForWidget(rawWidgetId, ctx);
    if (reqCaps.every(c => granted.has(c))) return { allowed: true };
    const promptKey = `${ctx.sessionKey}::${reqCaps.slice().sort().join(',')}`;
    let pending = inflightPrompts.get(promptKey);
    if (!pending) {
        pending = (async () => {
            if (typeof confirmWidgetCapabilityHook === 'function') return confirmWidgetCapabilityHook({ widgetId: ctx.widgetId, grantKey: ctx.grantKey, title: ctx.title, tools: cleanTools, workflowId: cleanWf });
            const detail = [...(cleanWf ? [`工作流: ${cleanWf}`] : []), ...(cleanTools.length ? [`能力: ${cleanTools.join(', ')}`] : [])].join('\n');
            const win = (desktopWindow && !desktopWindow.isDestroyed()) ? desktopWindow : mainWindow;
            const box = { type: 'question', buttons: ['始终允许此挂件', '仅本次允许', '拒绝'], defaultId: 2, cancelId: 2, noLink: true, title: 'VCP 桌面挂件能力确认', message: `桌面挂件「${ctx.title}」请求调用受控能力`, detail };
            const res = win && !win.isDestroyed() ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box);
            return res.response === 0 ? 'persist' : (res.response === 1 ? 'session' : 'deny');
        })().finally(() => inflightPrompts.delete(promptKey));
        inflightPrompts.set(promptKey, pending);
    }
    const verdict = await pending;
    if (verdict === 'persist' && ctx.sourceHash) { await persistWidgetGrantEntry(ctx.grantKey, ctx.sourceHash, reqCaps); return { allowed: true }; }
    if (verdict === 'persist' || verdict === 'session') { const s = sessionGrants.get(ctx.sessionKey) || new Set(); reqCaps.forEach(c => s.add(c)); sessionGrants.set(ctx.sessionKey, s); return { allowed: true }; }
    return { allowed: false, code: 'WIDGET_CAPABILITY_DENIED', reason: `用户未授权挂件「${ctx.title}」调用: ${reqCaps.join(', ')}` };
}

function normalizeArgsWithCatalogRoute(toolName, rawArgs, catalog) {
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? { ...rawArgs } : {};
    const tool = (catalog?.tools || catalog?.items || []).find(t => String(t?.name || '').toLowerCase() === String(toolName || '').toLowerCase());
    if (!Array.isArray(tool?.commands)) return args;
    const routeKeys = new Set(), map = new Map();
    for (const cmd of tool.commands) {
        const inv = cmd?.invocation, rk = inv?.routeKey || tool.routeKey, rv = inv?.routeValue || inv?.command || cmd?.commandIdentifier;
        if ((inv ? inv.injectCommand : rv) && rk) { routeKeys.add(rk); if (rv) map.set(rv, rk); }
    }
    if (routeKeys.size && ![...routeKeys].some(rk => Object.hasOwn(args, rk)) && typeof args.command === 'string' && !routeKeys.has('command')) {
        const target = map.get(args.command) || (routeKeys.size === 1 ? [...routeKeys][0] : null);
        if (target) { args[target] = args.command; delete args.command; }
    }
    return args;
}

function removeFromOpenChildWindows(win) {
    if (!win || !openChildWindows) return;
    const idx = openChildWindows.indexOf(win);
    if (idx > -1) openChildWindows.splice(idx, 1);
}

function isSafeWidgetId(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value) && !isReservedBuiltinId(value);
}

/**
 * 把挂件 ID 解析为 DESKTOP_WIDGETS_DIR 下的直接子目录。
 * 只拒绝会逃出挂件库的输入（路径分隔符、'.'、'..'、盘符、空值），
 * 不限制字符集，已有的中文名或带点号的手建文件夹照常可用。
 * @param {string} id
 * @returns {string|null} 绝对路径；输入不安全时返回 null
 */
function resolveWidgetDir(id) {
    if (typeof id !== 'string' || !id || id === '.' || id === '..' || isReservedBuiltinId(id)) return null;
    if (/[\\/]/.test(id) || id !== path.basename(id)) return null;
    const root = path.resolve(DESKTOP_WIDGETS_DIR);
    const dir = path.resolve(root, id);
    return path.dirname(dir) === root ? dir : null;
}

function isSafePluginFolderName(value) {
    return typeof value === 'string'
        && value.length > 0
        && value === path.basename(value)
        && !value.includes('..')
        && !/[\\/]/.test(value);
}

// 插件管理器里的应用功能模块用 "feature:<name>" 作 folderName，和分布式插件目录名区分开
const FEATURE_FOLDER_PREFIX = 'feature:';

function getFeatureName(folderName) {
    return typeof folderName === 'string' && folderName.startsWith(FEATURE_FOLDER_PREFIX)
        ? folderName.slice(FEATURE_FOLDER_PREFIX.length)
        : null;
}

function listAppFeaturesForPluginManager() {
    if (!appFeatures) return [];
    return appFeatures.list().map((feature) => ({
        folderName: FEATURE_FOLDER_PREFIX + feature.name,
        featureName: feature.name,
        source: 'feature',
        relativePath: feature.relativePath,
        enabled: feature.enabled,
        active: feature.active,
        manifestFileName: 'feature.json',
        hasConfigEnv: false,
        configEnvContent: '',
        manifest: feature.manifest,
        rawManifest: JSON.stringify(feature.manifest, null, 2),
        parseError: feature.error,
        pluginType: 'feature',
    }));
}

function getPluginManagerPluginDir(folderName) {
    if (!isSafePluginFolderName(folderName)) {
        throw new Error('不安全或缺失的插件目录名');
    }
    const pluginDir = path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin', folderName);
    const normalizedRoot = path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin');
    const relative = path.relative(normalizedRoot, pluginDir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('插件目录越界');
    }
    return pluginDir;
}

function findExistingManifestPath(pluginDir) {
    const enabledPath = path.join(pluginDir, 'plugin-manifest.json');
    const disabledPath = path.join(pluginDir, 'plugin-manifest.json.block');
    if (fs.pathExistsSync(enabledPath)) return { path: enabledPath, enabled: true, fileName: 'plugin-manifest.json' };
    if (fs.pathExistsSync(disabledPath)) return { path: disabledPath, enabled: false, fileName: 'plugin-manifest.json.block' };
    return { path: enabledPath, enabled: true, fileName: 'plugin-manifest.json' };
}

function resolveFrontendPluginResource(pluginDir, folderName, fileName) {
    if (typeof fileName !== 'string' || fileName !== path.basename(fileName) || !fileName) return null;
    const fullPath = path.join(pluginDir, fileName);
    const relative = path.relative(pluginDir, fullPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.pathExistsSync(fullPath)) return null;
    return `VCPDistributedServer/Plugin/${folderName}/${fileName}`;
}

async function listEnabledFrontendPlugins() {
    const pluginsRoot = path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin');
    await fs.ensureDir(pluginsRoot);
    const entries = await fs.readdir(pluginsRoot, { withFileTypes: true });
    const plugins = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(pluginsRoot, entry.name, 'plugin-manifest.json');
        if (!await fs.pathExists(manifestPath)) continue;
        try {
            const manifest = await fs.readJson(manifestPath);
            if (!manifest.frontend || typeof manifest.frontend !== 'object') continue;
            const pluginDir = path.join(pluginsRoot, entry.name);
            const style = resolveFrontendPluginResource(pluginDir, entry.name, manifest.frontend.style);
            const script = resolveFrontendPluginResource(pluginDir, entry.name, manifest.frontend.script);
            if (!script) continue;
            plugins.push({ id: manifest.name || entry.name, style, script });
        } catch (error) {
            console.warn(`[PluginManager] 跳过无效前端插件 ${entry.name}:`, error.message);
        }
    }

    return plugins;
}

async function readVcpPluginEntry(entry, pluginsRoot) {
    const pluginDir = path.join(pluginsRoot, entry.name);
    const enabledManifestPath = path.join(pluginDir, 'plugin-manifest.json');
    const disabledManifestPath = path.join(pluginDir, 'plugin-manifest.json.block');
    const envCandidates = ['config.env', 'config.env.example', '.env', '.env.example'];

    const enabledExists = await fs.pathExists(enabledManifestPath);
    const disabledExists = await fs.pathExists(disabledManifestPath);
    if (!enabledExists && !disabledExists) return null;

    const manifestPath = enabledExists ? enabledManifestPath : disabledManifestPath;
    const enabled = enabledExists;
    let resolvedEnvPath = null;
    for (const candidateName of envCandidates) {
        const candidatePath = path.join(pluginDir, candidateName);
        if (await fs.pathExists(candidatePath)) {
            resolvedEnvPath = candidatePath;
            break;
        }
    }
    const envExists = resolvedEnvPath !== null;

    let manifest = {};
    let parseError = null;
    let rawManifest = '';

    try {
        rawManifest = await fs.readFile(manifestPath, 'utf-8');
        manifest = JSON.parse(rawManifest);
    } catch (error) {
        parseError = error.message;
        manifest = {};
    }

    let configEnvContent = '';
    if (resolvedEnvPath) {
        try {
            configEnvContent = await fs.readFile(resolvedEnvPath, 'utf-8');
        } catch (error) {
            configEnvContent = '';
        }
    }

    return {
        folderName: entry.name,
        relativePath: path.relative(PROJECT_ROOT, pluginDir).replace(/\\/g, '/'),
        enabled,
        manifestFileName: path.basename(manifestPath),
        hasConfigEnv: envExists,
        configEnvContent,
        manifest,
        rawManifest,
        parseError,
        pluginType: manifest.pluginType || 'unknown'
    };
}

function isSafeWidgetFileName(value) {
    return typeof value === 'string'
        && value.length > 0
        && value === path.basename(value)
        && !value.includes('..');
}

function cleanupStandaloneAppProcesses() {
    for (const [appDir, child] of standaloneAppProcesses.entries()) {
        standaloneAppProcesses.delete(appDir);
        if (!child || child.killed) continue;

        try {
            process.kill(child.pid, 0);
        } catch (e) {
            continue;
        }

        try {
            child.kill();
            console.log(`[DesktopHandlers] Requested standalone app shutdown: ${appDir} (PID: ${child.pid})`);
        } catch (error) {
            console.warn(`[DesktopHandlers] Failed to stop standalone app ${appDir}:`, error.message);
        }
    }
}

/**
 * 自动生成 CATALOG.md —— 收藏挂件目录索引
 *
 * 遍历 DesktopWidgets 目录中所有子文件夹，读取 meta.json：
 * 生成一份人类可读的 Markdown 文档，方便 AI 或用户通过 list 指令
 * 快速了解每个文件夹对应的插件名称 and 内部文件结构。
 *
 * 该函数在以下时机自动调用：
 *   - 保存/更新收藏后 (desktop-save-widget)
 *   - 删除收藏后 (desktop-delete-widget)
 *   - 初始化时 (initialize)
 */
function generateCatalog() { return (catalogOpQueue = catalogOpQueue.then(runGenerateCatalog, runGenerateCatalog)); }
async function runGenerateCatalog() {
    try {
        if (!await fs.pathExists(DESKTOP_WIDGETS_DIR)) return;
        const entries = await fs.readdir(DESKTOP_WIDGETS_DIR, { withFileTypes: true });

        // 收集所有 widget 信息
        const widgets = [];
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;

            const widgetDir = path.join(DESKTOP_WIDGETS_DIR, entry.name);
            const metaPath = path.join(widgetDir, 'meta.json');

            let meta = { id: entry.name, name: entry.name };
            if (await fs.pathExists(metaPath)) {
                try {
                    meta = await fs.readJson(metaPath);
                } catch (e) { /* ignore */ }
            }

            // 递归收集文件树
            const fileTree = await collectFileTree(widgetDir, '');

            widgets.push({
                dirName: entry.name,
                name: meta.name || entry.name,
                id: meta.id || entry.name,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
                fileTree,
            });
        }

        // 按名称排序
        widgets.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));

        // 生成 Markdown 内容
        const lines = [];
        lines.push('# 📦 桌面挂件收藏目录 (CATALOG)');
        lines.push('');
        lines.push('> Auto-generated catalog. Do not edit manually.');
        lines.push(`> Last updated: ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
        lines.push('');
        lines.push(`Total **${widgets.length}** widgets.`);
        lines.push('');

        if (widgets.length > 0) {
            // 快速索引表
            lines.push('## Quick Index');
            lines.push('');
            lines.push('| # | 收藏名称 | 文件夹 ID | 创建时间 | 更新时间 |');
            lines.push('|---|---------|----------|---------|---------|');
            widgets.forEach((w, i) => {
                const created = w.createdAt ? new Date(w.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '未知';
                const updated = w.updatedAt ? new Date(w.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '未知';
                lines.push(`| ${i + 1} | **${w.name}** | \`${w.dirName}\` | ${created} | ${updated} |`);
            });
            lines.push('');

            // 详细文件树
            lines.push('## File Tree');
            lines.push('');
            for (const w of widgets) {
                lines.push(`### ${w.name}`);
                lines.push('');
                lines.push(`- **文件夹**: \`${w.dirName}/\``);
                lines.push(`- **收藏 ID**: \`${w.id}\``);
                if (w.createdAt) {
                    lines.push(`- **创建时间**: ${new Date(w.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
                }
                if (w.updatedAt) {
                    lines.push(`- **更新时间**: ${new Date(w.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
                }
                lines.push('');
                lines.push('```');
                lines.push(`${w.dirName}/`);
                for (const file of w.fileTree) {
                    lines.push(`  ${file}`);
                }
                lines.push('```');
                lines.push('');
            }
        }

        if (!await fs.pathExists(DESKTOP_WIDGETS_DIR)) return;
        await replaceFile(CATALOG_PATH, lines.join('\n')).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
        console.log(`[DesktopHandlers] CATALOG.md updated (${widgets.length} widgets)`);
    } catch (err) {
        if (err?.code !== 'ENOENT') console.error('[DesktopHandlers] Failed to generate CATALOG.md:', err);
    }
}

/**
 * 递归收集目录下的文件列表（相对路径）
 * @param {string} dirPath - 绝对目录路径
 * @param {string} prefix - 当前递归前缀（用于缩进显示）
 * @returns {Promise<string[]>} 文件路径列表
 */
async function collectFileTree(dirPath, prefix) {
    const result = [];
    try {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        // 排序：目录在前，文件在后
        entries.sort((a, b) => {
            if (a.isDirectory() && !b.isDirectory()) return -1;
            if (!a.isDirectory() && b.isDirectory()) return 1;
            return a.name.localeCompare(b.name);
        });

        for (const entry of entries) {
            if (entry.name === 'CATALOG.md') continue; // 跳过自身
            if (entry.isDirectory()) {
                result.push(`${prefix}${entry.name}/`);
                const subFiles = await collectFileTree(path.join(dirPath, entry.name), prefix + '  ');
                result.push(...subFiles);
            } else {
                // 附加文件大小信息
                try {
                    const stat = await fs.stat(path.join(dirPath, entry.name));
                    const sizeStr = formatFileSize(stat.size);
                    result.push(`${prefix}${entry.name}  (${sizeStr})`);
                } catch (e) {
                    result.push(`${prefix}${entry.name}`);
                }
            }
        }
    } catch (e) { /* ignore */ }
    return result;
}

/**
 * 格式化文件大小
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 检测图标是否有效（非空白、非全透明）：
 * Windows 对某些系统应用（如 UWP/MSIX）可能返回一个非空但几乎全透明或全白的图标，
 * 这类图标虽然 isEmpty() 返回 false，但视觉上是空白的。
 * @param {Electron.NativeImage} nativeImg - Electron NativeImage 对象
 * @returns {boolean} 图标是否有意义（有可见内容）
 */
function isIconValid(nativeImg) {
    try {
        const bitmap = nativeImg.toBitmap();
        const size = nativeImg.getSize();
        if (!bitmap || bitmap.length === 0 || size.width === 0 || size.height === 0) {
            return false;
        }

        const totalPixels = size.width * size.height;
        let opaquePixels = 0;          // 有不透明度的像素
        let colorfulPixels = 0;        // 有实际颜色（非纯白、纯黑）的像素

        // RGBA 格式，每像素 4 字节
        // 采样检测：为了性能，对大图只采样部分像素
        const step = totalPixels > 1024 ? Math.floor(totalPixels / 512) : 1;

        for (let i = 0; i < totalPixels; i += step) {
            const offset = i * 4;
            const r = bitmap[offset];
            const g = bitmap[offset + 1];
            const b = bitmap[offset + 2];
            const a = bitmap[offset + 3];

            if (a > 20) {
                opaquePixels++;
                // 检查是否有实际颜色（非接近纯白或纯黑）
                if (!((r > 240 && g > 240 && b > 240) || (r < 15 && g < 15 && b < 15))) {
                    colorfulPixels++;
                }
            }
        }

        const sampledPixels = Math.ceil(totalPixels / step);
        const opaqueRatio = opaquePixels / sampledPixels;

        // 如果不透明像素少于 5%，判定为空白图标
        if (opaqueRatio < 0.05) {
            return false;
        }

        // 图标有足够的不透明内容，视为有效
        return true;
    } catch (e) {
        // 检测失败时保守地认为图标有效
        console.warn('[DesktopHandlers] isIconValid check failed:', e.message);
        return true;
    }
}

/**
 * 在所有已打开的窗口中查找 URL 包含指定关键词的窗口
 * @param {string} urlKeyword - URL 中需要包含的关键词（如 'forum.html'）
 * @returns {BrowserWindow|null}
 */
function findWindowByUrl(urlKeyword) {
    const allWindows = BrowserWindow.getAllWindows();
    return allWindows.find(win => {
        if (win.isDestroyed()) return false;
        try {
            const url = win.webContents.getURL();
            return url.includes(urlKeyword);
        } catch (e) {
            return false;
        }
    }) || null;
}

/**
 * 创建或聚焦一个通用子窗口（用于 VChat 内部应用）：
 * @param {BrowserWindow|null} existingWindow - 现有窗口引用
 * @param {object} options - 窗口配置
 * @returns {BrowserWindow} 创建或聚焦后的窗口
 */
function createOrFocusChildWindow(existingWindow, options) {
    if (existingWindow && !existingWindow.isDestroyed()) {
        if (!existingWindow.isVisible()) existingWindow.show();
        existingWindow.focus();
        return existingWindow;
    }

    const win = new BrowserWindow({
        width: options.width || 1000,
        height: options.height || 700,
        minWidth: options.minWidth || 600,
        minHeight: options.minHeight || 400,
        title: options.title || 'VChat',
        frame: false,
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        modal: false,
        webPreferences: {
            preload: options.preloadPath || resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.UTILITY),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
            nodeIntegration: false,
            devTools: true,
        },
        icon: path.join(app.getAppPath(), 'assets', 'icon.png'),
        show: false,
    });

    // 构建 URL
    let url = `file://${options.htmlPath}`;
    if (options.queryParams) {
        url += `?${options.queryParams}`;
    }

    win.loadURL(url);
    win.setMenu(null);

    if (openChildWindows) {
        openChildWindows.push(win);
    }

    win.once('ready-to-show', () => {
        win.show();
    });

    win.on('maximize', () => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('window-maximized');
        }
    });

    win.on('unmaximize', () => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('window-unmaximized');
        }
    });

    win.on('close', (evt) => {
        if (process.platform === 'darwin' && !app.isQuitting) {
            evt.preventDefault();
            win.hide();
        }
    });

    win.on('closed', () => {
        removeFromOpenChildWindows(win);
        // 清理单例引用
        if (win === vchatForumWindow) vchatForumWindow = null;
        if (win === vchatMemoWindow) vchatMemoWindow = null;
        if (win === vchatLogWindow) vchatLogWindow = null;
        if (win === vchatTranslatorWindow) vchatTranslatorWindow = null;
        if (win === vchatThemesWindow) vchatThemesWindow = null;
        if (win === vchatTaskWindow) vchatTaskWindow = null;
        if (win === vchatPluginManagerWindow) vchatPluginManagerWindow = null;
        if (win === vchatHumanToolboxWindow) vchatHumanToolboxWindow = null;
        if (win === vchatProjectForgeWindow) vchatProjectForgeWindow = null;
        if (win === vchatGameWindow) vchatGameWindow = null;
        if (win === vchatMijiaWindow) vchatMijiaWindow = null;
        if (win === vchatNewsWindow) vchatNewsWindow = null;
    });

    console.log(`[DesktopHandlers] Created child window: ${options.title}`);
    return win;
}

function ensureMainWindowVisible() {
    let targetMainWindow = mainWindow;
    if (!targetMainWindow || targetMainWindow.isDestroyed()) {
        const allWindows = BrowserWindow.getAllWindows();
        targetMainWindow = allWindows.find(win => {
            if (win.isDestroyed()) return false;
            const url = win.webContents.getURL();
            return url.includes('main.html') && !url.includes('desktop.html');
        });
    }

    if (!targetMainWindow || targetMainWindow.isDestroyed()) {
        throw new Error('Main window is not available.');
    }

    if (!targetMainWindow.isVisible()) targetMainWindow.show();
    if (targetMainWindow.isMinimized()) targetMainWindow.restore();
    targetMainWindow.focus();
    return targetMainWindow;
}

function registerManagedWindows() {
    windowService.register(WINDOW_APP_IDS.MAIN, {
        owner: 'desktopHandlers',
        getWindow: () => mainWindow,
        open: async () => ensureMainWindowVisible(),
    });

    windowService.register(WINDOW_APP_IDS.DESKTOP, {
        owner: 'desktopHandlers',
        getWindow: () => desktopWindow,
        open: async () => openDesktopWindow(),
    });

    windowService.register(WINDOW_APP_IDS.NOTES, {
        owner: 'notesHandlers',
        getWindow: () => {
            const notesHandlers = require('./notesHandlers');
            return notesHandlers.getNotesWindow();
        },
        open: async () => {
            const notesHandlers = require('./notesHandlers');
            return notesHandlers.createOrFocusNotesWindow();
        },
        payloadChannel: 'shared-note-data',
        readyTimeoutMs: 10000,
    });

    windowService.register(WINDOW_APP_IDS.NOTE_MINI, {
        owner: 'notesHandlers',
        getWindow: () => {
            const notesHandlers = require('./notesHandlers');
            return notesHandlers.getNoteMiniWindow();
        },
        open: async () => {
            const notesHandlers = require('./notesHandlers');
            return notesHandlers.createOrFocusNoteMiniWindow();
        },
    });

    windowService.register(WINDOW_APP_IDS.MEMO, {
        owner: 'desktopHandlers',
        getWindow: () => vchatMemoWindow || findWindowByUrl('memo.html'),
        open: async () => {
            const existingMemo = findWindowByUrl('memo.html');
            if (existingMemo) {
                if (!existingMemo.isVisible()) existingMemo.show();
                existingMemo.focus();
                vchatMemoWindow = existingMemo;
                return existingMemo;
            }
            vchatMemoWindow = createOrFocusChildWindow(vchatMemoWindow, {
                width: 1200, height: 800, minWidth: 800, minHeight: 600,
                title: 'VCP Memo Center',
                htmlPath: path.join(app.getAppPath(), 'Memomodules', 'memo.html'),
            });
            return vchatMemoWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.FORUM, {
        owner: 'desktopHandlers',
        getWindow: () => vchatForumWindow || findWindowByUrl('forum.html'),
        open: async () => {
            const existingForum = findWindowByUrl('forum.html');
            if (existingForum) {
                if (!existingForum.isVisible()) existingForum.show();
                existingForum.focus();
                vchatForumWindow = existingForum;
                return existingForum;
            }
            vchatForumWindow = createOrFocusChildWindow(vchatForumWindow, {
                width: 1200, height: 800, minWidth: 800, minHeight: 600,
                title: 'VCP Forum',
                htmlPath: path.join(app.getAppPath(), 'Forummodules', 'forum.html'),
            });
            return vchatForumWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.LOG, {
        owner: 'desktopHandlers',
        getWindow: () => vchatLogWindow || findWindowByUrl('log.html'),
        open: async () => {
            const existingLog = findWindowByUrl('log.html');
            if (existingLog) {
                if (!existingLog.isVisible()) existingLog.show();
                existingLog.focus();
                vchatLogWindow = existingLog;
                return existingLog;
            }
            vchatLogWindow = createOrFocusChildWindow(vchatLogWindow, {
                width: 450, height: 820, minWidth: 450, minHeight: 560,
                title: 'VCP日志中心',
                htmlPath: path.join(app.getAppPath(), 'Logmodules', 'log.html'),
            });
            return vchatLogWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.RAG_OBSERVER, {
        owner: 'ragHandlers',
        getWindow: () => {
            const ragHandlers = require('./ragHandlers');
            return ragHandlers.getRagObserverWindow();
        },
        open: async () => {
            const ragHandlers = require('./ragHandlers');
            await ragHandlers.openRagObserverWindow();
            return ragHandlers.getRagObserverWindow();
        },
    });

    windowService.register(WINDOW_APP_IDS.DICE, {
        owner: 'diceHandlers',
        getWindow: () => {
            const diceHandlers = require('./diceHandlers');
            return diceHandlers.getDiceWindow();
        },
        open: async () => {
            const diceHandlers = require('./diceHandlers');
            await diceHandlers.createOrFocusDiceWindow(PROJECT_ROOT);
            return diceHandlers.getDiceWindow();
        },
        readyTimeoutMs: 10000,
    });

    windowService.register(WINDOW_APP_IDS.CANVAS, {
        owner: 'canvasHandlers',
        getWindow: () => {
            const canvasHandlers = require('./canvasHandlers');
            return canvasHandlers.getCanvasWindow();
        },
        open: async (options = {}) => {
            const canvasHandlers = require('./canvasHandlers');
            await canvasHandlers.createCanvasWindow(options.filePath ? options : null);
            return canvasHandlers.getCanvasWindow();
        },
        readyTimeoutMs: 10000,
    });

    windowService.register(WINDOW_APP_IDS.TRANSLATOR, {
        owner: 'desktopHandlers',
        getWindow: () => vchatTranslatorWindow,
        open: async () => {
            vchatTranslatorWindow = createOrFocusChildWindow(vchatTranslatorWindow, {
                width: 1000, height: 700, minWidth: 800, minHeight: 600,
                title: 'Translator',
                htmlPath: path.join(app.getAppPath(), 'Translatormodules', 'translator.html'),
            });
            return vchatTranslatorWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.MUSIC, {
        owner: 'musicHandlers',
        getWindow: () => {
            const musicHandlers = require('./musicHandlers');
            return musicHandlers.getMusicWindow();
        },
        open: async () => {
            const musicHandlers = require('./musicHandlers');
            return musicHandlers.createOrFocusMusicWindow();
        },
        readyTimeoutMs: 10000,
    });

    windowService.register(WINDOW_APP_IDS.THEMES, {
        owner: 'desktopHandlers',
        getWindow: () => vchatThemesWindow,
        open: async () => {
            vchatThemesWindow = createOrFocusChildWindow(vchatThemesWindow, {
                width: 850, height: 700,
                title: 'Theme Picker',
                htmlPath: path.join(app.getAppPath(), 'Themesmodules', 'themes.html'),
            });
            return vchatThemesWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.TASK, {
        owner: 'desktopHandlers',
        getWindow: () => vchatTaskWindow || findWindowByUrl('task.html'),
        open: async () => {
            const existingTask = findWindowByUrl('task.html');
            if (existingTask) {
                if (!existingTask.isVisible()) existingTask.show();
                existingTask.focus();
                vchatTaskWindow = existingTask;
                return existingTask;
            }
            vchatTaskWindow = createOrFocusChildWindow(vchatTaskWindow, {
                width: 1200, height: 800, minWidth: 800, minHeight: 600,
                title: 'VCP 任务助手',
                htmlPath: path.join(app.getAppPath(), 'Agenttaskmodules', 'task.html'),
            });
            return vchatTaskWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.PLUGIN_MANAGER, {
        owner: 'desktopHandlers',
        getWindow: () => vchatPluginManagerWindow || findWindowByUrl('plugin-manager.html'),
        open: async () => {
            const existingPluginManager = findWindowByUrl('plugin-manager.html');
            if (existingPluginManager) {
                if (!existingPluginManager.isVisible()) existingPluginManager.show();
                existingPluginManager.focus();
                vchatPluginManagerWindow = existingPluginManager;
                return existingPluginManager;
            }
            vchatPluginManagerWindow = createOrFocusChildWindow(vchatPluginManagerWindow, {
                width: 1240, height: 820, minWidth: 900, minHeight: 620,
                title: 'VCP 插件管理器',
                htmlPath: path.join(app.getAppPath(), 'PluginManagerModules', 'plugin-manager.html'),
            });
            return vchatPluginManagerWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.HUMAN_TOOLBOX, {
        owner: 'desktopHandlers',
        getWindow: () => vchatHumanToolboxWindow || findWindowByUrl('VCPHumanToolBox/index.html'),
        open: async () => {
            const existingToolbox = findWindowByUrl('VCPHumanToolBox/index.html');
            if (existingToolbox) {
                if (!existingToolbox.isVisible()) existingToolbox.show();
                existingToolbox.focus();
                vchatHumanToolboxWindow = existingToolbox;
                return existingToolbox;
            }
            vchatHumanToolboxWindow = createOrFocusChildWindow(vchatHumanToolboxWindow, {
                width: 1280, height: 840, minWidth: 920, minHeight: 620,
                title: 'VCP 人类工具箱',
                htmlPath: path.join(app.getAppPath(), 'VCPHumanToolBox', 'index.html'),
            });
            return vchatHumanToolboxWindow;
        },
    });

    windowService.register(WINDOW_APP_IDS.PROJECT_FORGE, {
        owner: 'desktopHandlers',
        getWindow: () => vchatProjectForgeWindow || findWindowByUrl('projectforge.html'),
        open: async () => {
            const existing = findWindowByUrl('projectforge.html');
            if (existing) {
                if (!existing.isVisible()) existing.show();
                existing.focus();
                vchatProjectForgeWindow = existing;
                return existing;
            }
            vchatProjectForgeWindow = createOrFocusChildWindow(vchatProjectForgeWindow, {
                width: 1320, height: 860, minWidth: 960, minHeight: 620,
                title: 'ProjectForge 施工图',
                htmlPath: path.join(app.getAppPath(), 'ProjectForgemodules', 'projectforge.html'),
            });
            return vchatProjectForgeWindow;
        },
    });
}
function registerGameWindow() {
    require('./gameHandlers').initialize();
    windowService.register(WINDOW_APP_IDS.GAME, {
        owner: 'desktopHandlers',
        getWindow: () => vchatGameWindow,
        open: async () => {
            if (vchatGameWindow && !vchatGameWindow.isDestroyed() && vchatGameWindow.isMinimized()) {
                vchatGameWindow.restore();
            }
            vchatGameWindow = createOrFocusChildWindow(vchatGameWindow, {
                width: 1100, height: 760, minWidth: 640, minHeight: 480,
                title: 'VCPgame 游戏大厅',
                htmlPath: path.join(app.getAppPath(), 'Gamemodules', 'game.html'),
            });
            return vchatGameWindow;
        },
    });
}

function resolveAppActionToAppId(appAction) {
    switch (appAction) {
        case 'show-main-window':
            return WINDOW_APP_IDS.MAIN;
        case 'open-notes-window':
            return WINDOW_APP_IDS.NOTES;
        case 'open-note-mini-window':
            return WINDOW_APP_IDS.NOTE_MINI;
        case 'open-memo-window':
            return WINDOW_APP_IDS.MEMO;
        case 'open-forum-window':
            return WINDOW_APP_IDS.FORUM;
        case 'open-log-window':
            return WINDOW_APP_IDS.LOG;
        case 'open-rag-observer-window':
            return WINDOW_APP_IDS.RAG_OBSERVER;
        case 'open-dice-window':
            return WINDOW_APP_IDS.DICE;
        case 'open-canvas-window':
            return WINDOW_APP_IDS.CANVAS;
        case 'open-chart-window':
            return WINDOW_APP_IDS.CHART;
        case 'open-translator-window':
            return WINDOW_APP_IDS.TRANSLATOR;
        case 'open-music-window':
            return WINDOW_APP_IDS.MUSIC;
        case 'open-themes-window':
            return WINDOW_APP_IDS.THEMES;
        case 'open-game-window':
            return WINDOW_APP_IDS.GAME;
        case 'open-mijia-window':
            return WINDOW_APP_IDS.MIJIA;
        case 'open-news-window':
            return WINDOW_APP_IDS.NEWS;
        case 'open-task-window':
            return WINDOW_APP_IDS.TASK;
        case 'open-plugin-manager-window':
            return WINDOW_APP_IDS.PLUGIN_MANAGER;
        case 'launch-human-toolbox':
        case 'open-human-toolbox-window':
            return WINDOW_APP_IDS.HUMAN_TOOLBOX;
        case 'open-project-forge-window':
            return WINDOW_APP_IDS.PROJECT_FORGE;
        case 'open-scriptorium-window':
            return WINDOW_APP_IDS.DOCX;
        case 'open-desktop-window':
            return WINDOW_APP_IDS.DESKTOP;
        default:
            return null;
    }
}

async function launchVchatApp(appAction) {
    try {
        console.log(`[DesktopHandlers] Launching VChat app via WindowService: ${appAction}`);

        const appId = resolveAppActionToAppId(appAction);
        if (appId) {
            await windowService.open(appId);
            return { success: true, appId };
        }

        if (appAction === 'open-component-showcase-window') {
            if (componentShowcaseWindow && !componentShowcaseWindow.isDestroyed()) {
                if (componentShowcaseWindow.isMinimized()) componentShowcaseWindow.restore();
                componentShowcaseWindow.show();
                componentShowcaseWindow.focus();
                return { success: true };
            }
            const win = new BrowserWindow({
                width: 1140, height: 800, minWidth: 640, minHeight: 480,
                title: 'UI 组件库', show: false,
                webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
            });
            componentShowcaseWindow = win;
            openChildWindows.push(win);
            win.setMenu(null);
            win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            win.webContents.on('will-navigate', event => event.preventDefault());
            win.on('closed', () => {
                removeFromOpenChildWindows(win);
                if (componentShowcaseWindow === win) componentShowcaseWindow = null;
            });
            try {
                await win.loadFile(path.join(app.getAppPath(), 'modules', 'ui-system', 'component-showcase.html'));
                if (!win.isDestroyed()) win.show();
            } catch (error) {
                if (!win.isDestroyed()) win.destroy();
                throw error;
            }
            return { success: true };
        }

        if (appAction === 'open-browser-window') {
            await require('../loom/browserCore').openDesktop();
            return { success: true };
        }

        if (appAction === 'launch-vchat-manager') {
            return await launchStandaloneElectronApp('VchatManager', 'VchatManager');
        }

        if (appAction === 'open-powershell-executor-terminal') {
            const powerShellExecutor = require(path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin', 'PowerShellExecutor', 'PowerShellExecutor.js'));
            if (typeof powerShellExecutor.openGuiTerminal !== 'function') {
                return { success: false, error: 'PowerShellExecutor GUI entry is not available.' };
            }

            powerShellExecutor.openGuiTerminal();
            return { success: true };
        }

        if (appAction && appAction.startsWith('open-system-tool:')) {
            const cmd = appAction.substring('open-system-tool:'.length);
            return await launchSystemTool(cmd);
        }

        console.warn(`[DesktopHandlers] Unknown VChat app action: ${appAction}`);
        return { success: false, error: `Unknown app action: ${appAction}` };
    } catch (err) {
        console.error(`[DesktopHandlers] VChat app launch error (${appAction}):`, err);
        return { success: false, error: err.message };
    }
}

/**
 * 启动 Windows 系统工具
 * 支持的命令格式：
 *   - ms-settings:display     → 打开 Windows 显示设置
 *   - ms-settings:            → 打开 Windows 设置首页
 *   - control                 → 打开控制面板
 *   - shell:RecycleBinFolder  → 打开回收站
 *   - shell:MyComputerFolder  → 打开此电脑
 * @param {string} cmd - 系统命令
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function launchSystemTool(cmd) {
    try {
        if (!cmd) {
            return { success: false, error: '缺少命令参数' };
        }

        console.log(`[DesktopHandlers] Launching system tool: ${cmd}`);

        if (cmd.startsWith('ms-settings:')) {
            // Windows 设置 URI - 使用 shell.openExternal
            await shell.openExternal(cmd);
            return { success: true };
        }

        if (cmd === 'control') {
            // 控制面板 - 使用 shell.openPath
            const { exec } = require('child_process');
            exec('control.exe', (err) => {
                if (err) console.warn('[DesktopHandlers] control.exe launch warning:', err.message);
            });
            return { success: true };
        }

        if (cmd.startsWith('shell:')) {
            // Windows Shell 文件夹 - 使用 explorer.exe
            const { exec } = require('child_process');
            exec(`explorer.exe ${cmd}`, (err) => {
                if (err) console.warn('[DesktopHandlers] explorer.exe launch warning:', err.message);
            });
            return { success: true };
        }

        // 通用方案：尝试直接打开
        await shell.openPath(cmd);
        return { success: true };
    } catch (err) {
        console.error(`[DesktopHandlers] System tool launch error (${cmd}):`, err);
        return { success: false, error: err.message };
    }
}

/**
 * 启动独立的 Electron App（如人类工具箱、VchatManager）：
 * 这些应用是项目内部的独立 Electron 入口，拥有各自的 main.js。
 * 通过 child_process.spawn 启动一个新的 electron 实例。
 *
 * @param {string} appDir - 应用目录名（相对于项目根目录，如 'VCPHumanToolBox'）
 * @param {string} displayName - 显示名称（用于日志和状态提示）
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function launchStandaloneElectronApp(appDir, displayName) {
    try {
        const appPath = path.join(PROJECT_ROOT, appDir);
        const mainJsPath = path.join(appPath, 'main.js');

        // 检查目录和入口文件是否存在
        if (!await fs.pathExists(mainJsPath)) {
            console.error(`[DesktopHandlers] Standalone app not found: ${mainJsPath}`);
            return { success: false, error: `${displayName} 入口文件不存在: ${appDir}/main.js` };
        }

        // 检查是否已有该应用的进程在运行
        const existingProcess = standaloneAppProcesses.get(appDir);
        if (existingProcess && !existingProcess.killed) {
            // 进程存在，检查是否还活着
            try {
                process.kill(existingProcess.pid, 0); // 发送信号 0 检测进程是否存活
                console.log(`[DesktopHandlers] ${displayName} already running (PID: ${existingProcess.pid})`);
                return { success: true, alreadyRunning: true };
            } catch (e) {
                // 进程已退出，清理引用
                standaloneAppProcesses.delete(appDir);
            }
        }

        // 获取当前 Electron 可执行文件路径
        const electronExe = process.execPath;

        console.log(`[DesktopHandlers] Launching standalone app: ${displayName}`);
        console.log(`[DesktopHandlers]   Electron: ${electronExe}`);
        console.log(`[DesktopHandlers]   App path: ${appPath}`);

        // 使用 spawn 启动独立的 electron 进程
        const { spawn } = require('child_process');
        const child = spawn(electronExe, [mainJsPath], {
            cwd: appPath,
            detached: false,      // 随父进程退出，避免主程序退出后遗留孤儿 Electron 进程
            stdio: 'ignore',      // 不继承标准 IO
            env: {
                ...process.env,
                // 确保子进程知道项目根目录
                VCP_PROJECT_ROOT: PROJECT_ROOT,
            },
        });

        // 记录进程引用（用于防止重复启动/退出清理）
        standaloneAppProcesses.set(appDir, child);

        child.on('exit', (code) => {
            console.log(`[DesktopHandlers] ${displayName} exited with code ${code}`);
            standaloneAppProcesses.delete(appDir);
        });

        child.on('error', (err) => {
            console.error(`[DesktopHandlers] ${displayName} process error:`, err.message);
            standaloneAppProcesses.delete(appDir);
        });

        console.log(`[DesktopHandlers] ${displayName} launched successfully (PID: ${child.pid})`);
        return { success: true };
    } catch (err) {
        console.error(`[DesktopHandlers] Failed to launch ${displayName}:`, err);
        return { success: false, error: err.message };
    }
}

/**
 * 初始化桌面处理模块
 */
function initialize(params) {
    mainWindow = params.mainWindow;
    openChildWindows = params.openChildWindows;
    appSettingsManager = params.settingsManager;
    appFeatures = params.appFeatures || null;
    getChatDataService = typeof params.getChatDataService === 'function' ? params.getChatDataService : () => null;
    confirmWidgetCapabilityHook = typeof params.confirmWidgetCapability === 'function' ? params.confirmWidgetCapability : null;
    const appDataRoot = params.APP_DATA_ROOT_IN_PROJECT
        || path.join(PROJECT_ROOT, 'AppData');
    appDataRootPath = appDataRoot;
    DESKTOP_WIDGETS_DIR = path.join(appDataRoot, 'DesktopWidgets');
    DESKTOP_DATA_DIR = path.join(appDataRoot, 'DesktopData');
    DESKTOP_INBOX_DIR = path.join(DESKTOP_DATA_DIR, 'inbox');
    DOCK_CONFIG_PATH = path.join(DESKTOP_DATA_DIR, 'dock.json');
    LAYOUT_CONFIG_PATH = path.join(DESKTOP_DATA_DIR, 'layout.json');
    CATALOG_PATH = path.join(DESKTOP_WIDGETS_DIR, 'CATALOG.md');
    WIDGET_GRANTS_PATH = path.join(DESKTOP_DATA_DIR, 'widget-grants.json');
    grantsCache = null;
    sessionGrants.clear();
    liveWidgetSources.clear();
    inflightPrompts.clear();
    desktopTasks?.dispose('desktop-handlers-reinitialized');
    desktopTasks = new SenderTaskRegistry({ label: 'desktop-widget-tasks' });
    const isDesktopSender = createApplicationSenderGuard({
        pages: ['Desktopmodules/desktop.html'],
        projectRoot: PROJECT_ROOT,
        getWebContents: () => resolveWindowWebContents(() => desktopWindow),
    });
    const resolveTaskId = (id, p = 'dt') => (typeof id === 'string' && REQUEST_ID_PATTERN.test(id) ? id : `${p}_${Date.now()}_${++desktopTaskSeq}`);
    registerManagedWindows();
    humanToolboxHandlers.initialize({
        app, ipcMain, projectRoot: PROJECT_ROOT, appDataRoot,
        getSettings: () => appSettingsManager?.getSettings?.(),
        getToolboxWindow: () => vchatHumanToolboxWindow || findWindowByUrl('VCPHumanToolBox/index.html'),
        pinWidgetSpecToDesktop: (spec, opts) => spawnDeclarativeWidget(spec, opts),
        desktopPolicy: {
            isDesktopSender,
            watchTask(sender, reqId, label, abortCtrl) {
                let finish;
                desktopTasks.run(sender, resolveTaskId(reqId), label, (sig) => new Promise((r) => {
                    finish = r;
                    if (sig.aborted) abortCtrl.abort(); else sig.addEventListener('abort', () => abortCtrl.abort(), { once: true });
                }), { cancelOnNavigation: true }).catch(() => {});
                return () => finish?.();
            },
            async beforeTool(payload, getCatalog) {
                const toolName = typeof payload?.toolName === 'string' ? payload.toolName.trim() : '';
                const rawArgs = (payload?.args && typeof payload.args === 'object' && !Array.isArray(payload.args)) ? payload.args : {};
                if (!toolName) return { ok: true, payload };
                const reqTools = toolName === 'AsyncToolRunner' ? [toolName, resolveAsyncInnerCap(rawArgs.tool ?? rawArgs.toolName)] : [toolName];
                const cap = await ensureWidgetCapability(payload?.widgetId, reqTools);
                if (!cap.allowed) return { ok: false, res: { success: false, code: cap.code, error: cap.reason, normalized: { ok: false, status: 'rejected', text: cap.reason, data: null, media: [], meta: { tcrId: null, maid: rawArgs.maid || null, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: cap.code, errorMessage: cap.reason } } } };
                return { ok: true, payload: { ...payload, toolName, args: normalizeArgsWithCatalogRoute(toolName, rawArgs, await getCatalog()) } };
            },
            async beforeWorkflow(payload, workflowId, defOrLoader) {
                let def = defOrLoader;
                if (typeof defOrLoader === 'function') { try { def = await defOrLoader(); } catch (e) { return { ok: false, res: { success: false, status: e.status || 404, code: 'WORKFLOW_LOAD_FAILED', error: e.message } }; } }
                const ex = collectWorkflowTools(def, 0, payload?.inputs);
                if (!ex.valid) return { ok: false, res: { success: false, code: 'INVALID_WORKFLOW_DEFINITION', error: 'Invalid workflow definition' } };
                const cap = await ensureWidgetCapability(payload?.widgetId, ex.tools, workflowId !== '_inline' ? workflowId : null);
                return cap.allowed ? { ok: true } : { ok: false, res: { success: false, code: cap.code, error: cap.reason } };
            },
            async filterRecords(widgetId, data, isDetail) {
                const granted = await getGrantedCapsForWidget(widgetId);
                const allow = (r) => { const t = String(r?.toolName || r?.tool_name || r?.name || '').trim(); return Boolean(t && !RECORD_PROXY_TOOLS.has(t) && granted.has(t)); };
                if (isDetail) return allow(data?.record || data) ? { success: true, data } : { success: false, code: 'WIDGET_CAPABILITY_DENIED', error: 'Record tool not granted' };
                const raw = Array.isArray(data?.records) ? data.records : (Array.isArray(data) ? data : []), list = raw.filter(allow);
                return { success: true, data: Array.isArray(data?.records) ? { ...data, total: list.length, records: list } : list };
            },
        },
    });
    registerGameWindow();
    windowService.register(WINDOW_APP_IDS.NEWS, {
        owner: 'desktopHandlers',
        getWindow: () => vchatNewsWindow,
        open: async () => {
            if (vchatNewsWindow && !vchatNewsWindow.isDestroyed() && vchatNewsWindow.isMinimized()) vchatNewsWindow.restore();
            vchatNewsWindow = createOrFocusChildWindow(vchatNewsWindow, {
                width: 800, height: 760, minWidth: 340, minHeight: 400,
                title: '新闻 · VChat',
                htmlPath: path.join(app.getAppPath(), 'Newsmodules', 'news.html'),
            });
            return vchatNewsWindow;
        },
    });
    require('./mijiaHandlers').initialize();
    windowService.register(WINDOW_APP_IDS.MIJIA, {
        owner: 'desktopHandlers',
        getWindow: () => vchatMijiaWindow,
        open: async () => {
            if (vchatMijiaWindow && !vchatMijiaWindow.isDestroyed() && vchatMijiaWindow.isMinimized()) {
                vchatMijiaWindow.restore();
            }
            vchatMijiaWindow = createOrFocusChildWindow(vchatMijiaWindow, {
                width: 620, height: 660, minWidth: 340, minHeight: 400,
                title: '米家 · VChat',
                htmlPath: path.join(app.getAppPath(), 'Mijiamodules', 'mijia.html'),
            });
            return vchatMijiaWindow;
        },
    });

    if (!standaloneProcessCleanupRegistered) {
        app.once('will-quit', cleanupStandaloneAppProcesses);
        standaloneProcessCleanupRegistered = true;
    }

    // 确保目录存在
    fs.ensureDirSync(DESKTOP_WIDGETS_DIR);
    fs.ensureDirSync(DESKTOP_DATA_DIR);
    fs.ensureDirSync(DESKTOP_INBOX_DIR);

    // 启动时生成/更新 CATALOG.md
    generateCatalog().catch(err => {
        console.warn('[DesktopHandlers] Initial CATALOG.md generation failed:', err.message);
    });

    // --- IPC: 打开桌面窗口 ---
    ipcMain.handle('open-desktop-window', async () => {
        await openDesktopWindow();
    });

    // --- IPC: 桌面画布 DOM 与模块彻底就绪事件（零延时精准握手）---
    ipcMain.handle('desktop-canvas-ready', async (event) => {
        console.log('[DesktopHandlers] Desktop canvas reported ready via IPC handshake.');
        if (desktopWindow && !desktopWindow.isDestroyed()) {
            triggerAutoSpawnOnWindow(desktopWindow, 50);
        }
        return { success: true };
    });

    // --- IPC: 窗口始终置底控制 ---
    ipcMain.handle('desktop-set-always-on-bottom', (event, enabled) => {
        setAlwaysOnBottom(enabled);
        return { success: true };
    });

    // --- IPC: 主窗口 -> 桌面画布的流式推送 ---
    ipcMain.on('desktop-push', async (event, data) => {
        const { action, widgetId, content, offline } = data || {};
        if (isReservedBuiltinId(widgetId)) return;
        if (widgetId && (action === 'create' || typeof content === 'string')) {
            const prev = action === 'append' ? (liveWidgetSources.get(widgetId)?.hash || '') : '';
            noteLiveWidgetSource(widgetId, action === 'create' ? `__create_${Date.now()}` : (prev ? `${prev}:${content}` : content));
        }
        // 关键：必须同时检查 isVisible()！如果窗口处于隐藏或未打开状态，物理视同离线！
        const isWindowVisible = desktopWindow && !desktopWindow.isDestroyed() && desktopWindow.isVisible();

        // 1. 主进程权威仲裁（Master-Arbiter Pipeline）:
        // 若桌面窗口真实处于可见在线状态 (isWindowVisible)，无视前端是否误标 offline！
        if (isWindowVisible) {
            if (action === 'finalize' && offline && typeof content === 'string' && content.trim().length > 0) {
                // 收到前端误判离线的合并单包：主进程权威负责解包为标准创建三部曲，直通画布实时上屏！
                console.log(`[DesktopHandlers] Master-Arbiter: Unpacking offline bundle for visible canvas: ${widgetId}`);
                desktopWindow.webContents.send('desktop-push-to-canvas', {
                    action: 'create',
                    widgetId,
                    options: { width: 340, height: 220 }
                });
                desktopWindow.webContents.send('desktop-push-to-canvas', {
                    action: 'append',
                    widgetId,
                    content
                });
                desktopWindow.webContents.send('desktop-push-to-canvas', {
                    action: 'finalize',
                    widgetId
                });
            } else if (!offline) {
                // 标准在线流式数据包直接转发
                desktopWindow.webContents.send('desktop-push-to-canvas', data);
            }
        }

        // 2. 无论桌面在不在线，收到 finalize 闭合且附带有效 HTML 时，出厂即归档落盘至收件箱 (路线 A)
        if (action === 'finalize' && typeof content === 'string' && content.trim().length > 0 && widgetId) {
            try {
                if (isSafeWidgetId(widgetId)) {
                    // 终局企划：大一统挂件库 + 置顶星标模型 (DesktopWidgets)
                    const widgetDir = path.join(DESKTOP_WIDGETS_DIR, widgetId);
                    await fs.ensureDir(widgetDir);

                    // 写入挂件源码（磁盘即权威单真源）
                    await fs.writeFile(path.join(widgetDir, 'widget.html'), content, 'utf-8');
                    noteLiveWidgetSource(widgetId, null);

                    // 启发式提取友好名称（兼容声明式 WidgetSpec JSON 与传统 HTML）
                    let detectedName = '';
                    if (content.trim().startsWith('{')) {
                        try { const s = JSON.parse(content); if (s?.kind === 'vcp-widget') detectedName = String(s.title || s.tool || s.workflowId || '').trim(); } catch { /* html */ }
                    }
                    const titleMatch = !detectedName && content.match(/<title>([^<]+)<\/title>/i);
                    if (titleMatch && titleMatch[1].trim()) {
                        detectedName = titleMatch[1].trim();
                    } else {
                        const hMatch = content.match(/<h[12][^>]*>([^<]+)<\/h[12]>/i);
                        if (hMatch && hMatch[1].trim()) {
                            detectedName = hMatch[1].trim();
                        } else {
                            const nowD = new Date();
                            detectedName = `挂件-${nowD.getFullYear()}${String(nowD.getMonth() + 1).padStart(2, '0')}${String(nowD.getDate()).padStart(2, '0')}-${String(nowD.getHours()).padStart(2, '0')}${String(nowD.getMinutes()).padStart(2, '0')}`;
                        }
                    }

                    // 写入元数据：随聊生成默认未加星置顶 (pinned: false)
                    const metaPath = path.join(widgetDir, 'meta.json');
                    const meta = {
                        id: widgetId,
                        name: detectedName,
                        origin: 'chat-stream',
                        pinned: false,
                        createdAt: Date.now(),
                        updatedAt: Date.now(),
                    };
                    if (await fs.pathExists(metaPath)) {
                        try {
                            const existingMeta = await fs.readJson(metaPath);
                            meta.createdAt = existingMeta.createdAt || meta.createdAt;
                            if (existingMeta.name) meta.name = existingMeta.name;
                            if (existingMeta.pinned !== undefined) meta.pinned = existingMeta.pinned;
                        } catch (e) { /* ignore */ }
                    }
                    await fs.writeJson(metaPath, meta, { spaces: 2 });

                    // 生成默认矢量占位图（纯英文无乱码设计 + 统一使用真实 PNG 后缀兼容）
                    const thumbPath = path.join(widgetDir, 'thumbnail.png');
                    if (!await fs.pathExists(thumbPath)) {
                        const initial = (detectedName || 'W').trim().charAt(0).toUpperCase();
                        // 避免任何中文字符导致字体库方块乱码，纯 CSS 渐变质感徽章
                        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><defs><linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#1e1b4b"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs><rect width="320" height="200" fill="url(#bg)" rx="10"/><circle cx="160" cy="85" r="36" fill="#312e81" stroke="#6366f1" stroke-width="2"/><text x="160" y="96" font-size="32" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, monospace" font-weight="bold" fill="#38bdf8" text-anchor="middle">${initial}</text><rect x="60" y="145" width="200" height="20" rx="4" fill="rgba(255,255,255,0.06)"/><text x="160" y="159" font-size="11" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, monospace" font-weight="bold" fill="#94a3b8" text-anchor="middle" letter-spacing="1">DESKTOP WIDGET</text></svg>`;
                        await fs.writeFile(thumbPath, Buffer.from(svg, 'utf-8'));
                    }

                    console.log(`[DesktopHandlers] Auto-archived stream widget to Library: ${detectedName} (${widgetId}) at ${widgetDir}`);

                    // 在线时告诉画布：该挂件的归档 ID 就是 widgetId，收藏时复用此目录而不是另建 fav_*
                    if (isWindowVisible && desktopWindow && !desktopWindow.isDestroyed()) {
                        desktopWindow.webContents.send('desktop-push-to-canvas', {
                            action: 'archived',
                            widgetId,
                            savedId: widgetId,
                            name: meta.name,
                            dirUrl: require('url').pathToFileURL(widgetDir).href,
                        });
                    }

                    // 异步更新 CATALOG.md
                    generateCatalog().catch(err => {
                        console.warn('[DesktopHandlers] CATALOG.md update failed:', err.message);
                    });

                    // 3. 若此时桌面处于离线（未打开或隐藏状态），推入待上屏队列（上限 5 个防膨胀，FIFO 淘汰）
                    if (!isWindowVisible) {
                        const existingIdx = pendingAutoSpawnQueue.findIndex(item => item.widgetId === widgetId);
                        if (existingIdx >= 0) {
                            pendingAutoSpawnQueue.splice(existingIdx, 1);
                        }
                        if (pendingAutoSpawnQueue.length >= 5) {
                            pendingAutoSpawnQueue.shift();
                        }
                        pendingAutoSpawnQueue.push({
                            widgetId,
                            content,
                            name: detectedName,
                            createdAt: Date.now(),
                        });
                        console.log(`[DesktopHandlers] Queued widget for auto-spawn: ${detectedName} (${widgetId}), queue length: ${pendingAutoSpawnQueue.length}`);
                    }
                }
            } catch (err) {
                console.error('[DesktopHandlers] Stash stream widget to Inbox error:', err);
            }
        }
    });

    // --- IPC: 收藏系统 ---

    ipcMain.handle('desktop-open-widget-in-canvas', async (event, data = {}) => {
        try {
            const { savedId, fileName = 'widget.html' } = data;
            if (!isSafeWidgetId(savedId)) {
                return { success: false, error: '不安全或缺失的 widget ID' };
            }
            if (!isSafeWidgetFileName(fileName)) {
                return { success: false, error: `不安全的文件名: ${fileName}` };
            }

            const widgetDir = path.join(DESKTOP_WIDGETS_DIR, savedId);
            if (!await fs.pathExists(widgetDir)) {
                return { success: false, error: 'Widget 源码目录不存在，请先收藏该挂件' };
            }

            const filePath = path.join(widgetDir, fileName);
            if (!await fs.pathExists(filePath)) {
                if (fileName === 'widget.html') {
                    await fs.writeFile(filePath, '<!-- Empty widget -->', 'utf-8');
                } else {
                    return { success: false, error: `文件不存在: ${fileName}` };
                }
            }

            const canvasHandlers = require('./canvasHandlers');
            await canvasHandlers.createCanvasWindow({
                filePath,
                rootDir: widgetDir,
                context: 'desktop-widget',
                metadata: {
                    savedId,
                    fileName,
                },
            });

            return { success: true, filePath, rootDir: widgetDir };
        } catch (err) {
            console.error('[DesktopHandlers] Open widget in Canvas error:', err);
            return { success: false, error: err.message };
        }
    });

    // 保存/更新收藏
    ipcMain.handle('desktop-save-widget', async (event, data) => {
        try {
            const { id, name, html, thumbnail, preserveMeta } = data;
            console.log(`[DesktopHandlers] desktop-save-widget called: id=${id}, name=${name}, html length=${html?.length}, has thumbnail=${!!thumbnail}`);
            if (!id || !name || !html) {
                console.error('[DesktopHandlers] Missing required params:', { id: !!id, name: !!name, html: !!html });
                return { success: false, error: '缺少必要参数' };
            }

            const widgetDir = resolveWidgetDir(id);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${id}` };
            }
            await fs.ensureDir(widgetDir);

            // 保存 HTML 内容（磁盘为全目录单真源，清空未落盘内存覆写态）
            await fs.writeFile(path.join(widgetDir, 'widget.html'), html, 'utf-8');
            noteLiveWidgetSource(id, null);

            // 保存元数据：用户主动收藏/更新，打上加星置顶标记 (pinned: true)
            const meta = {
                id,
                name,
                origin: 'user-favorite',
                pinned: true,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            };

            // 读取已有元数据保留 createdAt
            const metaPath = path.join(widgetDir, 'meta.json');
            if (await fs.pathExists(metaPath)) {
                try {
                    const existingMeta = await fs.readJson(metaPath);
                    meta.createdAt = existingMeta.createdAt || meta.createdAt;
                    // 只更新内容或缩略图时，保留原有来源、星标与名称
                    if (preserveMeta) {
                        if (existingMeta.origin) meta.origin = existingMeta.origin;
                        if (existingMeta.pinned !== undefined) meta.pinned = existingMeta.pinned;
                        if (existingMeta.name) meta.name = existingMeta.name;
                    }
                } catch (e) { /* ignore */ }
            }

            await fs.writeJson(metaPath, meta, { spaces: 2 });

            // 保存缩略图（Base64 Data URL -> PNG 文件）
            if (thumbnail && thumbnail.startsWith('data:image/')) {
                const base64Data = thumbnail.replace(/^data:image\/\w+;base64,/, '');
                const thumbBuffer = Buffer.from(base64Data, 'base64');
                await fs.writeFile(path.join(widgetDir, 'thumbnail.png'), thumbBuffer);
            }

            console.log(`[DesktopHandlers] Widget saved: ${name} (${id}) to ${widgetDir}`);

            // 保存成功后异步更新 CATALOG.md（不阻塞返回）
            generateCatalog().catch(err => {
                console.warn('[DesktopHandlers] CATALOG.md update after save failed:', err.message);
            });

            return { success: true, id };
        } catch (err) {
            console.error('[DesktopHandlers] Save widget error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 保存额外文件到收藏目录（用于 AI 生成的多文件 widget）：
     * 允许 AI 将外部 JS/CSS/资源文件保存到 widget 收藏目录中。
     * 参数：{ widgetId, fileName, content, encoding }
     * - widgetId: 收藏 ID（目录名）
     * - fileName: 文件名（如 'app.js', 'style.css'，不允许路径穿越）
     * - content: 文件内容（字符串）
     * - encoding: 编码方式，默认 'utf-8'，也支持 'base64'
     */
    ipcMain.handle('desktop-save-widget-file', async (event, data) => {
        try {
            const { widgetId, fileName, content, encoding } = data;
            if (!widgetId || !fileName || content === undefined) {
                return { success: false, error: '缺少必要参数 (widgetId, fileName, content)' };
            }

            // 安全检查：防止路径穿越
            const safeName = path.basename(fileName);
            if (safeName !== fileName || fileName.includes('..')) {
                return { success: false, error: `不安全的文件名: ${fileName}` };
            }

            // 禁止覆盖核心文件
            const protectedFiles = ['meta.json', 'widget.html', 'thumbnail.png'];
            if (protectedFiles.includes(safeName.toLowerCase())) {
                return { success: false, error: `不允许覆盖核心文件: ${safeName}` };
            }

            const widgetDir = resolveWidgetDir(widgetId);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${widgetId}` };
            }
            await fs.ensureDir(widgetDir);

            const filePath = path.join(widgetDir, safeName);
            const enc = encoding === 'base64' ? 'base64' : 'utf-8';
            await fs.writeFile(filePath, content, enc);
            noteLiveWidgetSource(widgetId, null);

            console.log(`[DesktopHandlers] Widget file saved: ${widgetId}/${safeName} (${enc})`);
            return { success: true, filePath: `${widgetId}/${safeName}` };
        } catch (err) {
            console.error('[DesktopHandlers] Save widget file error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 读取收藏目录中的额外文件
     * 参数：{ widgetId, fileName }
     * 返回：{ success, content, encoding }
     */
    ipcMain.handle('desktop-load-widget-file', async (event, data) => {
        try {
            const { widgetId, fileName } = data;
            if (!widgetId || !fileName) {
                return { success: false, error: '缺少必要参数' };
            }

            // 安全检查
            const safeName = path.basename(fileName);
            if (safeName !== fileName || fileName.includes('..')) {
                return { success: false, error: `不安全的文件名: ${fileName}` };
            }

            const widgetDir = resolveWidgetDir(widgetId);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${widgetId}` };
            }
            const filePath = path.join(widgetDir, safeName);
            if (!await fs.pathExists(filePath)) {
                return { success: false, error: 'File not found.' };
            }

            // 根据扩展名判断是否为文本文件
            const ext = path.extname(safeName).toLowerCase();
            const textExts = ['.js', '.css', '.html', '.htm', '.json', '.txt', '.md', '.svg', '.xml'];
            if (textExts.includes(ext)) {
                const content = await fs.readFile(filePath, 'utf-8');
                return { success: true, content, encoding: 'utf-8' };
            } else {
                // 二进制文件返回 base64
                const buffer = await fs.readFile(filePath);
                return { success: true, content: buffer.toString('base64'), encoding: 'base64' };
            }
        } catch (err) {
            console.error('[DesktopHandlers] Load widget file error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 列出收藏目录中的所有文件
     * 参数：widgetId
     * 返回：{ success, files: [{ name, size, isText }] }
     */
    ipcMain.handle('desktop-list-widget-files', async (event, widgetId) => {
        try {
            if (!widgetId) {
                return { success: false, error: '缺少 widgetId' };
            }

            const widgetDir = resolveWidgetDir(widgetId);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${widgetId}` };
            }
            if (!await fs.pathExists(widgetDir)) {
                return { success: true, files: [] };
            }

            const entries = await fs.readdir(widgetDir, { withFileTypes: true });
            const files = [];
            const textExts = ['.js', '.css', '.html', '.htm', '.json', '.txt', '.md', '.svg', '.xml'];

            for (const entry of entries) {
                if (!entry.isFile()) continue;
                const ext = path.extname(entry.name).toLowerCase();
                try {
                    const stat = await fs.stat(path.join(widgetDir, entry.name));
                    files.push({
                        name: entry.name,
                        size: stat.size,
                        isText: textExts.includes(ext),
                    });
                } catch (e) {
                    files.push({ name: entry.name, size: 0, isText: textExts.includes(ext) });
                }
            }

            return { success: true, files };
        } catch (err) {
            console.error('[DesktopHandlers] List widget files error:', err);
            return { success: false, error: err.message };
        }
    });

    // 加载收藏（读取 HTML 内容）
    ipcMain.handle('desktop-load-widget', async (event, id) => {
        try {
            const widgetDir = resolveWidgetDir(id);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${id}` };
            }
            const htmlPath = path.join(widgetDir, 'widget.html');
            const metaPath = path.join(widgetDir, 'meta.json');

            if (!(await fs.pathExists(htmlPath))) {
                return { success: false, error: 'Widget not found.' };
            }

            const html = await fs.readFile(htmlPath, 'utf-8');
            let name = id;
            if (await fs.pathExists(metaPath)) {
                try {
                    const meta = await fs.readJson(metaPath);
                    name = meta.name || id;
                } catch (e) { /* ignore */ }
            }

            // dirUrl 供渲染端把挂件内相对路径的 <script src> 解析到挂件目录
            return { success: true, html, name, id, dirUrl: require('url').pathToFileURL(widgetDir).href };
        } catch (err) {
            console.error('[DesktopHandlers] Load widget error:', err);
            return { success: false, error: err.message };
        }
    });

    // 删除收藏
    ipcMain.handle('desktop-delete-widget', async (event, id) => {
        try {
            const widgetDir = resolveWidgetDir(id);
            if (!widgetDir) {
                return { success: false, error: `不安全的挂件 ID: ${id}` };
            }
            if (await fs.pathExists(widgetDir)) {
                await fs.remove(widgetDir);
                console.log(`[DesktopHandlers] Widget deleted: ${id}`);
            }
            noteLiveWidgetSource(id, null);
            clearWidgetSessionGrants(id);
            await mutateWidgetGrants((g) => { if (!Object.hasOwn(g, id)) return false; delete g[id]; });

            // 删除成功后异步更新 CATALOG.md（不阻塞返回）
            generateCatalog().catch(err => {
                console.warn('[DesktopHandlers] CATALOG.md update after delete failed:', err.message);
            });

            return { success: true };
        } catch (err) {
            console.error('[DesktopHandlers] Delete widget error:', err);
            return { success: false, error: err.message };
        }
    });

    // 列出所有收藏（返回 id、name、thumbnail 的 Data URL）
    ipcMain.handle('desktop-list-widgets', async () => {
        try {
            console.log(`[DesktopHandlers] desktop-list-widgets called, dir: ${DESKTOP_WIDGETS_DIR}`);
            await fs.ensureDir(DESKTOP_WIDGETS_DIR);
            const entries = await fs.readdir(DESKTOP_WIDGETS_DIR, { withFileTypes: true });
            console.log(`[DesktopHandlers] Found ${entries.length} entries in DesktopWidgets dir`);
            const widgets = [];

            for (const entry of entries) {
                if (!entry.isDirectory()) continue;

                const widgetDir = path.join(DESKTOP_WIDGETS_DIR, entry.name);
                const metaPath = path.join(widgetDir, 'meta.json');
                const thumbPath = path.join(widgetDir, 'thumbnail.png');

                let meta = { id: entry.name, name: entry.name };
                if (await fs.pathExists(metaPath)) {
                    try {
                        meta = await fs.readJson(metaPath);
                    } catch (e) { /* ignore */ }
                }

                // 读取缩略图为 Data URL (智能适配 PNG 真实位图与 SVG 矢量图)
                let thumbnail = '';
                if (await fs.pathExists(thumbPath)) {
                    try {
                        const thumbBuffer = await fs.readFile(thumbPath);
                        const isSvg = thumbBuffer.slice(0, 100).toString('utf-8').trim().startsWith('<svg');
                        const mimeType = isSvg ? 'image/svg+xml' : 'image/png';
                        thumbnail = `data:${mimeType};base64,${thumbBuffer.toString('base64')}`;
                    } catch (e) { /* ignore */ }
                }

                // 兼容性核心：老挂件未定义 pinned 时，无感默认判定为 true（老收藏全部置顶）
                const isPinned = meta.pinned !== undefined ? Boolean(meta.pinned) : true;

                widgets.push({
                    id: meta.id || entry.name,
                    name: meta.name || entry.name,
                    thumbnail,
                    pinned: isPinned,
                    origin: meta.origin || 'user-favorite',
                    createdAt: meta.createdAt,
                    updatedAt: meta.updatedAt,
                });
            }

            // 终极排序权重：
            // 1. 加星置顶挂件 (pinned: true) 绝对排在前面
            // 2. 随聊生成未加星挂件 (pinned: false) 紧随其后
            // 3. 同级别内部按 updatedAt / createdAt 倒序
            widgets.sort((a, b) => {
                const aWeight = a.pinned ? 1 : 0;
                const bWeight = b.pinned ? 1 : 0;
                if (bWeight !== aWeight) return bWeight - aWeight;
                return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
            });

            return { success: true, widgets };
        } catch (err) {
            console.error('[DesktopHandlers] List widgets error:', err);
            return { success: false, error: err.message, widgets: [] };
        }
    });

    // 截取桌面窗口指定矩形区域的截图
    ipcMain.handle('desktop-capture-widget', async (event, rect) => {
        try {
            if (!desktopWindow || desktopWindow.isDestroyed()) {
                return { success: false, error: 'Desktop window not found.' };
            }

            const { x, y, width, height } = rect;
            // capturePage 需要整数坐标
            const captureRect = {
                x: Math.round(x),
                y: Math.round(y),
                width: Math.round(width),
                height: Math.round(height),
            };

            console.log(`[DesktopHandlers] Capturing widget area:`, captureRect);
            const image = await desktopWindow.webContents.capturePage(captureRect);

            // 缩放到合理的缩略图尺寸
            const MAX_THUMB = 300;
            const scale = Math.min(MAX_THUMB / captureRect.width, MAX_THUMB / captureRect.height, 1);
            const thumbWidth = Math.round(captureRect.width * scale);
            const thumbHeight = Math.round(captureRect.height * scale);

            const resized = image.resize({ width: thumbWidth, height: thumbHeight, quality: 'good' });
            const dataUrl = `data:image/png;base64,${resized.toPNG().toString('base64')}`;

            console.log(`[DesktopHandlers] Widget captured: ${thumbWidth}x${thumbHeight}, data length: ${dataUrl.length}`);
            return { success: true, thumbnail: dataUrl };
        } catch (err) {
            console.error('[DesktopHandlers] Capture widget error:', err);
            return { success: false, error: err.message };
        }
    });

    // 获取 VCP 后端凭据（供桌面 widget 的 vcpAPI 使用）：
    async function readDesktopCredentials() {
        try {
            const settingsPath = path.join(appDataRootPath, 'settings.json');
            const forumConfigPath = path.join(appDataRootPath, 'UserData', 'forum.config.json');

            let vcpServerUrl = '';
            let vcpApiKey = '';
            let vcpToolKey = '';
            let desktopWidgetModel = '';
            let username = '';
            let password = '';

            const loadedSettings = appSettingsManager
                ? await appSettingsManager.readSettings().catch(() => null)
                : (await fs.pathExists(settingsPath) ? await fs.readJson(settingsPath).catch(() => null) : null);
            if (loadedSettings && typeof loadedSettings === 'object') {
                vcpServerUrl = loadedSettings.vcpServerUrl || '';
                vcpApiKey = loadedSettings.vcpApiKey || '';
                vcpToolKey = loadedSettings.vcpToolKey || '';
                if (typeof loadedSettings.desktopWidgetModel === 'string') {
                    desktopWidgetModel = loadedSettings.desktopWidgetModel.trim();
                }
            }

            if (await fs.pathExists(forumConfigPath)) {
                try {
                    const config = await fs.readJson(forumConfigPath);
                    username = config.username || '';
                    password = config.password || '';
                } catch (e) { /* ignore */ }
            }

            const apiBaseUrl = normalizeVcpServerUrl(vcpServerUrl);

            return {
                success: true,
                apiBaseUrl,
                vcpChatUrl: apiBaseUrl ? vcpChatUrl(apiBaseUrl) : '',
                vcpApiKey,
                vcpToolKey,
                desktopWidgetModel,
                username,
                password,
            };
        } catch (err) {
            console.error('[DesktopHandlers] Get credentials error:', err);
            return { success: false, error: err.message };
        }
    }
    ipcMain.removeHandler('desktop-get-credentials');
    ipcMain.handle('desktop-get-credentials', async () => {
        const r = await readDesktopCredentials();
        return r.success ? { success: true, apiBaseUrl: r.apiBaseUrl, vcpChatUrl: r.vcpChatUrl, desktopWidgetModel: r.desktopWidgetModel, hasAdminAuth: Boolean(r.username && r.password), hasChatAuth: Boolean(r.vcpApiKey), hasToolAuth: Boolean(r.vcpToolKey) } : r;
    });
    const readNews = require('../services/newsFeed').createNewsFeed(app.getAppPath(), readDesktopCredentials);

    const unauthSender = () => ({ success: false, code: 'UNAUTHORIZED_SENDER', error: '拒绝非桌面宿主顶层窗口调用受控桌面通道' });
    const fail = (code, error, extra = {}) => ({ success: false, code, error, ...extra });
    const isTrustedBuiltin = async (o) => Boolean(o?.trustedHost && isReservedBuiltinId(o?.widgetId) && !liveWidgetSources.has(o.widgetId) && !(await fs.pathExists(path.join(DESKTOP_WIDGETS_DIR, o.widgetId.trim()))));

    ipcMain.removeHandler('desktop:proxy-fetch');
    ipcMain.handle('desktop:proxy-fetch', async (event, endpoint, options = {}) => {
        if (!isDesktopSender(event)) return unauthSender();
        const rel = typeof endpoint === 'string' ? endpoint.trim() : '';
        if (!rel.startsWith('/admin_api/') || rel.startsWith('//') || /[\\\0]/.test(rel)) return fail('INVALID_ENDPOINT', '仅允许同源 /admin_api/*');
        let cur = rel;
        for (let i = 0; i < 3; i++) {
            if (cur.includes('..') || /[\\\0]/.test(cur)) return fail('INVALID_ENDPOINT', '非法路径穿越');
            try { const next = decodeURIComponent(cur); if (next === cur) break; cur = next; } catch { return fail('INVALID_ENDPOINT', '非法 URL 编码'); }
        }
        if (cur.includes('..') || /[\\\0]/.test(cur) || !cur.startsWith('/admin_api/')) return fail('INVALID_ENDPOINT', '越出 /admin_api/* 边界');
        const method = typeof options?.method === 'string' ? options.method.toUpperCase() : 'GET';
        if (method !== 'GET' && method !== 'POST') return fail('INVALID_METHOD', '仅允许 GET 或 POST');
        const creds = await readDesktopCredentials();
        if (!creds.success || !creds.apiBaseUrl) return fail('MISSING_SERVER_URL', 'VCP 服务器未配置');
        let targetUrl;
        try {
            const base = new URL(creds.apiBaseUrl); targetUrl = new URL(rel, base);
            if (targetUrl.origin !== base.origin || !targetUrl.pathname.startsWith('/admin_api/') || targetUrl.pathname.includes('..')) return fail('INVALID_ENDPOINT_ORIGIN', '禁止越界访问');
        } catch (err) { return fail('INVALID_URL', err.message); }
        const isPublicFeed = method === 'GET' && (targetUrl.pathname === '/admin_api/weather' || targetUrl.pathname === '/admin_api/dailyhot');
        if (!isPublicFeed && !(await isTrustedBuiltin(options))) {
            const cap = await ensureWidgetCapability(options?.widgetId, ['admin:api']);
            if (!cap.allowed) return fail(cap.code, cap.reason);
        }

        return desktopTasks.run(event.sender, resolveTaskId(options?.requestId, 'pf'), 'desktop:proxy-fetch', async (signal) => {
            try {
                const headers = { Accept: 'application/json' }, ct = options?.headers?.['Content-Type'] || options?.headers?.['content-type'];
                if (typeof ct === 'string') headers['Content-Type'] = ct;
                if (creds.username && creds.password) headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.password}`, 'utf8').toString('base64')}`;
                let body;
                if (method === 'POST' && options?.body !== undefined) {
                    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
                    if (typeof options.body !== 'string' && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
                }
                const res = await fetch(targetUrl.href, { method, headers, body, redirect: 'error', signal });
                const text = await res.text();
                let data = text; try { data = text ? JSON.parse(text) : null; } catch { /* plain */ }
                return res.ok ? { success: true, status: res.status, data } : { success: false, status: res.status, error: data?.error || data?.message || `HTTP ${res.status}`, data };
            } catch (err) { return fail(signal.aborted ? 'CANCELLED' : 'NETWORK_ERROR', err.message); }
        }, { cancelOnNavigation: true });
    });

    ipcMain.removeHandler('desktop:proxy-post');
    ipcMain.handle('desktop:proxy-post', async (event, messages, options = {}) => {
        if (!isDesktopSender(event)) return unauthSender();
        if (!Array.isArray(messages) || !messages.length) return fail('INVALID_MESSAGES', 'messages 不能为空');
        if (!(await isTrustedBuiltin(options))) {
            const cap = await ensureWidgetCapability(options?.widgetId, ['llm:chat']);
            if (!cap.allowed) return fail(cap.code, cap.reason);
        }
        const creds = await readDesktopCredentials();
        if (!creds.success || !creds.vcpChatUrl || !creds.vcpApiKey) return fail('MISSING_CHAT_AUTH', 'Chat 凭据未配置');
        const model = (typeof options?.model === 'string' && options.model.trim()) || creds.desktopWidgetModel || 'gemini-2.5-flash';
        return desktopTasks.run(event.sender, resolveTaskId(options?.requestId, 'pp'), 'desktop:proxy-post', async (signal) => {
            try {
                const res = await fetch(creds.vcpChatUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.vcpApiKey}` }, body: JSON.stringify({ model, messages, temperature: options?.temperature ?? 0.7, max_tokens: options?.max_tokens ?? 2000, stream: false }), signal });
                const data = await res.json().catch(() => null);
                return res.ok ? { success: true, content: data?.choices?.[0]?.message?.content || '', usage: data?.usage || null, raw: data } : { success: false, status: res.status, error: data?.error?.message || data?.error || `HTTP ${res.status}` };
            } catch (err) { return fail(signal.aborted ? 'CANCELLED' : 'NETWORK_ERROR', err.message); }
        }, { cancelOnNavigation: true });
    });

    ipcMain.removeHandler('desktop:task-cancel');
    ipcMain.handle('desktop:task-cancel', (event, requestId) => isDesktopSender(event) ? { success: true, cancelled: Boolean(desktopTasks?.cancel(event.sender, requestId, 'widget-task-cancelled')) } : unauthSender());

    const isValidCdsSeg = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[<>:"/\\|?*\x00-\x1f]/.test(v) && v !== '.' && v !== '..' && !/[. ]$/.test(v) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v);

    ipcMain.removeHandler('desktop:cds-read');
    ipcMain.handle('desktop:cds-read', async (event, payload = {}) => {
        if (!isDesktopSender(event)) return unauthSender();
        const op = typeof payload?.op === 'string' ? payload.op.trim() : '';
        if (!['topics', 'messages', 'memories', 'bookmarks'].includes(op)) return fail('UNSUPPORTED_CDS_OP', '不支持的 CDS 操作');
        const cap = await ensureWidgetCapability(payload?.widgetId, ['cds:read']);
        if (!cap.allowed) return fail(cap.code, cap.reason);

        return desktopTasks.run(event.sender, resolveTaskId(payload?.requestId, 'cds'), 'desktop:cds-read', async (signal) => {
            try {
                if (op === 'bookmarks') {
                    const ownerId = String(payload?.ownerId || payload?.itemId || '').trim(), topicId = String(payload?.topicId || '').trim();
                    if (!isValidCdsSeg(ownerId) || !isValidCdsSeg(topicId)) return fail('INVALID_SCOPE', '无效的 ownerId 或 topicId');
                    return { success: true, data: { marks: await readBookmarkMarks(path.join(appDataRootPath, 'UserData', ownerId, 'topics', topicId, 'bookmarks.json')) } };
                }
                const cds = getChatDataService?.();
                if (!cds?.isAvailable || !cds.client) return fail('CDS_UNAVAILABLE', 'CDS 未就绪');
                if (op === 'topics') return { success: true, data: await cds.client.request('GET', '/v1/hub/bootstrap', undefined, { signal }) };
                if (op === 'messages') {
                    const ownerType = payload?.ownerType === 'group' ? 'group' : 'agent', ownerId = String(payload?.ownerId || '').trim(), topicId = String(payload?.topicId || '').trim();
                    if (!isValidCdsSeg(ownerId) || !isValidCdsSeg(topicId)) return fail('INVALID_SCOPE', '无效的 ownerId 或 topicId');
                    const limit = Math.min(100, Math.max(1, Number.parseInt(payload?.limit, 10) || 20));
                    return { success: true, data: await cds.client.request('GET', `/v1/hub/topics/${ownerType}/${encodeURIComponent(ownerId)}/${encodeURIComponent(topicId)}/messages?limit=${limit}`, undefined, { signal }) };
                }
                const query = String(payload?.query || '').trim(), keyword = String(payload?.keyword || '').trim();
                if (!query && !keyword) return fail('MISSING_QUERY', '缺少 query');
                const ownerId = String(payload?.ownerId || '').trim(), ownerName = String(payload?.ownerName || '').trim(), maid = String(payload?.maid || '').trim();
                if (!ownerId && !ownerName && !maid) return fail('MISSING_OWNER', '必须指定 ownerId、ownerName 或 maid');
                if (ownerId && !isValidCdsSeg(ownerId)) return fail('INVALID_SCOPE', '无效的 ownerId');
                const memReq = { ownerType: payload?.ownerType === 'group' ? 'group' : 'agent', ...(ownerId ? { ownerId } : {}), ...(ownerName ? { ownerName } : {}), ...(maid ? { maid } : {}), ...(query ? { query } : {}), ...(keyword ? { keyword } : {}), resultLimit: Math.min(100, Math.max(1, Number.parseInt(payload?.resultLimit ?? payload?.limit, 10) || 8)) };
                for (const k of ['candidateLimit', 'maxChars', 'windowBefore', 'windowAfter', 'windowSize']) if (Number.isFinite(Number(payload?.[k]))) memReq[k] = Number.parseInt(payload[k], 10);
                if (typeof payload?.currentTopicId === 'string' && isValidCdsSeg(payload.currentTopicId)) memReq.currentTopicId = payload.currentTopicId;
                if (typeof payload?.excludeCurrentTopic === 'boolean') memReq.excludeCurrentTopic = payload.excludeCurrentTopic;
                return { success: true, data: await cds.client.searchMemories(memReq, { signal }) };
            } catch (err) { return fail(signal.aborted ? 'CANCELLED' : (err.code || 'CDS_READ_ERROR'), err.message); }
        }, { cancelOnNavigation: true });
    });
    ipcMain.handle('news:dailyhot', event => readNews(event));
    ipcMain.handle('news:open-article', (event, raw) => {
        if (!vchatNewsWindow || vchatNewsWindow.isDestroyed() || event.sender !== vchatNewsWindow.webContents ||
            !event.senderFrame || event.senderFrame !== event.sender.mainFrame || typeof raw !== 'string') return false;
        try {
            const url = new URL(raw);
            if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
            const target = ensureMainWindowVisible();
            if (!target || target.webContents.isLoadingMainFrame()) return false;
            target.webContents.send('news:article', url.href);
            return true;
        } catch { return false; }
    });

    ipcMain.removeHandler('desktop-save-widget-default-model');
    ipcMain.handle('desktop-save-widget-default-model', async (_event, model) => {
        try {
            const normalized = typeof model === 'string' ? model.trim() : '';
            if (appSettingsManager) {
                const res = await appSettingsManager.updateSettings(prev => ({
                    ...prev,
                    desktopWidgetModel: normalized,
                }));
                return { success: Boolean(res?.success), desktopWidgetModel: normalized, error: res?.error };
            }
            const settingsPath = path.join(PROJECT_ROOT, 'AppData', 'settings.json');
            const current = (await fs.pathExists(settingsPath)) ? await fs.readJson(settingsPath) : {};
            current.desktopWidgetModel = normalized;
            await fs.writeJson(settingsPath, current, { spaces: 2 });
            return { success: true, desktopWidgetModel: normalized };
        } catch (err) {
            console.error('[DesktopHandlers] Save widget default model error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.removeHandler('desktop-launch-vchat-app');
    ipcMain.handle('desktop-launch-vchat-app', (_event, appAction) => launchVchatApp(appAction));

    // ============================================================
    // --- IPC: 快捷方式解析 & 启动 ---
    // ============================================================

    /**
     * 解析 Windows .url 快捷方式文件（Internet Shortcut）：
     * 支持 Steam 等使用自定义协议的应用（如 steam://rungameid/570）
     * @param {string} filePath - .url 文件路径
     * @returns {object|null} 解析后的快捷方式信息
     */
    /**
     * 带超时的 Promise 包装器
     */
    function withTimeout(promise, ms, fallback) {
        return Promise.race([
            promise,
            new Promise(resolve => setTimeout(() => resolve(fallback), ms)),
        ]);
    }

    async function parseUrlShortcut(filePath) {
        try {
            const content = await fs.readFile(filePath, 'utf-8');
            const lines = content.split(/\r?\n/);

            let url = '';
            let iconFile = '';
            let iconIndex = 0;

            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.toLowerCase().startsWith('url=')) {
                    url = trimmed.substring(4);
                } else if (trimmed.toLowerCase().startsWith('iconfile=')) {
                    iconFile = trimmed.substring(9);
                } else if (trimmed.toLowerCase().startsWith('iconindex=')) {
                    iconIndex = parseInt(trimmed.substring(10), 10) || 0;
                }
            }

            if (!url) return null;

            const name = path.basename(filePath, '.url');

            // 提取图标（带超时保护，防止 getFileIcon 挂起）
            let iconDataUrl = '';
            try {
                // 优先以 IconFile 指定的文件提取图标
                if (iconFile && await fs.pathExists(iconFile)) {
                    const nativeImage = await withTimeout(
                        app.getFileIcon(iconFile, { size: 'large' }),
                        3000, // 3秒超时
                        null
                    );
                    if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                        iconDataUrl = nativeImage.toDataURL();
                    }
                }
                // 如果没有有效图标，尝试从 .url 文件本身提取
                if (!iconDataUrl) {
                    const nativeImage = await withTimeout(
                        app.getFileIcon(filePath, { size: 'large' }),
                        3000,
                        null
                    );
                    if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                        iconDataUrl = nativeImage.toDataURL();
                    }
                }
            } catch (e) {
                console.warn('[DesktopHandlers] URL shortcut icon extraction failed:', e.message);
            }

            return {
                name,
                targetPath: url,      // 对于 .url 文件，targetPath 存储的是 URL（如 steam://rungameid/570）：
                args: '',
                workingDir: '',
                description: url,
                icon: iconDataUrl,
                originalPath: filePath,
                isUrlShortcut: true,   // 标记为 URL 快捷方式，启动时使用 shell.openExternal
            };
        } catch (e) {
            console.warn(`[DesktopHandlers] Failed to parse .url file: ${filePath}`, e.message);
            return null;
        }
    }

    /**
     * 解析 Windows 快捷方式 (.lnk) 文件
     * 返回：{ name, targetPath, args, icon (DataURL), workingDir }
     */
    ipcMain.handle('desktop-shortcut-parse', async (event, filePath) => {
        try {
            if (!filePath) {
                return { success: false, error: 'Invalid shortcut file.' };
            }

            // 支持 .url 文件
            if (filePath.toLowerCase().endsWith('.url')) {
                const result = await parseUrlShortcut(filePath);
                if (result) {
                    return { success: true, shortcut: result };
                }
                return { success: false, error: '无法解析 .url 快捷方式' };
            }

            if (!filePath.toLowerCase().endsWith('.lnk')) {
                return { success: false, error: 'Invalid shortcut file.' };
            }

            // 使用 Electron 原生 API 解析 .lnk
            let shortcutDetails;
            try {
                shortcutDetails = shell.readShortcutLink(filePath);
            } catch (e) {
                return { success: false, error: `解析快捷方式失败: ${e.message}` };
            }

            const targetPath = shortcutDetails.target || '';
            const args = shortcutDetails.args || '';
            const workingDir = shortcutDetails.cwd || '';
            const description = shortcutDetails.description || '';

            // 从文件名提取显示名称
            const name = path.basename(filePath, '.lnk');

            try {
                // 优先从目标可执行文件提取图标
                const iconTarget = targetPath || filePath;
                const nativeImage = await withTimeout(
                    app.getFileIcon(iconTarget, { size: 'large' }),
                    3000,
                    null
                );
                if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                    iconDataUrl = nativeImage.toDataURL();
                }
            } catch (iconErr) {
                console.warn('[DesktopHandlers] Icon extraction failed:', iconErr.message);
                // 尝试从 .lnk 文件本身提取图标
                try {
                    const nativeImage = await withTimeout(
                        app.getFileIcon(filePath, { size: 'large' }),
                        3000,
                        null
                    );
                    if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                        iconDataUrl = nativeImage.toDataURL();
                    }
                } catch (e) { /* ignore */ }
            }

            console.log(`[DesktopHandlers] Shortcut parsed: ${name} -> ${targetPath}`);
            return {
                success: true,
                shortcut: {
                    name,
                    targetPath,
                    args,
                    workingDir,
                    description,
                    icon: iconDataUrl,
                    originalPath: filePath,
                },
            };
        } catch (err) {
            console.error('[DesktopHandlers] Shortcut parse error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 批量解析多个快捷方式文件
     */
    ipcMain.handle('desktop-shortcut-parse-batch', async (event, filePaths) => {
        try {
            if (!Array.isArray(filePaths)) {
                return { success: false, error: 'Expected an array of file paths.' };
            }

            const results = [];
            for (const filePath of filePaths) {
                try {
                    const lowerPath = filePath.toLowerCase();

                    // 支持 .url 文件（Steam 等应用的快捷方式）：
                    if (lowerPath.endsWith('.url')) {
                        const urlResult = await parseUrlShortcut(filePath);
                        if (urlResult) {
                            results.push(urlResult);
                        }
                        continue;
                    }

                    if (!lowerPath.endsWith('.lnk')) continue;

                    let shortcutDetails;
                    try {
                        shortcutDetails = shell.readShortcutLink(filePath);
                    } catch (e) {
                        continue;
                    }

                    const targetPath = shortcutDetails.target || '';
                    const name = path.basename(filePath, '.lnk');

                    let iconDataUrl = '';
                    try {
                        const iconTarget = targetPath || filePath;
                        const nativeImage = await withTimeout(
                            app.getFileIcon(iconTarget, { size: 'large' }),
                            3000,
                            null
                        );
                        if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                            iconDataUrl = nativeImage.toDataURL();
                        }
                    } catch (e) {
                        try {
                            const nativeImage = await withTimeout(
                                app.getFileIcon(filePath, { size: 'large' }),
                                3000,
                                null
                            );
                            if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                                iconDataUrl = nativeImage.toDataURL();
                            }
                        } catch (e2) { /* ignore */ }
                    }

                    results.push({
                        name,
                        targetPath,
                        args: shortcutDetails.args || '',
                        workingDir: shortcutDetails.cwd || '',
                        description: shortcutDetails.description || '',
                        icon: iconDataUrl,
                        originalPath: filePath,
                    });
                } catch (e) {
                    console.warn(`[DesktopHandlers] Failed to parse shortcut: ${filePath}`, e.message);
                }
            }

            console.log(`[DesktopHandlers] Batch parsed ${results.length} shortcuts from ${filePaths.length} files`);
            return { success: true, shortcuts: results };
        } catch (err) {
            console.error('[DesktopHandlers] Batch parse error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 启动快捷方式目标程序
     */
    ipcMain.handle('desktop-shortcut-launch', async (event, shortcutData) => {
        try {
            const { targetPath, args, workingDir, originalPath, isUrlShortcut } = shortcutData;

            if (!targetPath && !originalPath) {
                return { success: false, error: '缺少目标路径' };
            }

            // URL 蹇嵎鏂瑰紡锛堝 steam://rungameid/570锛夛細浣跨敤 shell.openExternal 鎵撳紑
            if (isUrlShortcut || (targetPath && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(targetPath))) {
                console.log(`[DesktopHandlers] Launching URL shortcut: ${targetPath}`);
                await shell.openExternal(targetPath);
                return { success: true };
            }

            // 浼樺厛浣跨敤 shell.openPath 鎵撳紑鍘熷 .lnk/.url 鏂囦欢锛堜繚鐣欏畬鏁寸殑蹇嵎鏂瑰紡閰嶇疆濡傜鐞嗗憳鏉冮檺绛夛級
            if (originalPath && await fs.pathExists(originalPath)) {
                console.log(`[DesktopHandlers] Launching shortcut via original file: ${originalPath}`);
                const errorMsg = await shell.openPath(originalPath);
                if (errorMsg) {
                    return { success: false, error: errorMsg };
                }
                return { success: true };
            }

            // 澶囬€夋柟妗堬細鐩存帴鎵撳紑鐩爣璺緞
            if (targetPath && await fs.pathExists(targetPath)) {
                console.log(`[DesktopHandlers] Launching target: ${targetPath}`);
                const errorMsg = await shell.openPath(targetPath);
                if (errorMsg) {
                    return { success: false, error: errorMsg };
                }
                return { success: true };
            }

            return { success: false, error: 'Target file not found.' };
        } catch (err) {
            console.error('[DesktopHandlers] Shortcut launch error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 扫描 Windows 桌面上的快捷方式
     * 自动扫描公共桌面和用户桌面
     */
    ipcMain.handle('desktop-scan-shortcuts', async () => {
        try {
            if (process.platform !== 'win32') {
                return { success: false, error: '此功能仅支持 Windows 平台' };
            }

            const shortcuts = [];
            const desktopPaths = [
                app.getPath('desktop'),  // 用户桌面
                path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),  // 公共桌面
            ];

            for (const desktopPath of desktopPaths) {
                try {
                    if (!await fs.pathExists(desktopPath)) continue;
                    const files = await fs.readdir(desktopPath);

                    for (const file of files) {
                        const lowerFile = file.toLowerCase();
                        const filePath = path.join(desktopPath, file);

                        // 处理 .url 文件（Steam 等应用的快捷方式）：
                        if (lowerFile.endsWith('.url')) {
                            try {
                                const urlResult = await parseUrlShortcut(filePath);
                                if (urlResult) {
                                    shortcuts.push(urlResult);
                                }
                            } catch (e) {
                                console.warn(`[DesktopHandlers] Cannot parse .url: ${file}`, e.message);
                            }
                            continue;
                        }

                        // 处理 .lnk 文件
                        if (!lowerFile.endsWith('.lnk')) continue;

                        try {
                            const shortcutDetails = shell.readShortcutLink(filePath);
                            const targetPath = shortcutDetails.target || '';
                            const name = path.basename(file, '.lnk');

                            let iconDataUrl = '';
                            try {
                                const iconTarget = targetPath || filePath;
                                const nativeImage = await withTimeout(
                                    app.getFileIcon(iconTarget, { size: 'large' }),
                                    3000,
                                    null
                                );
                                if (nativeImage && !nativeImage.isEmpty() && isIconValid(nativeImage)) {
                                    iconDataUrl = nativeImage.toDataURL();
                                }
                            } catch (e) { /* ignore */ }

                            shortcuts.push({
                                name,
                                targetPath,
                                args: shortcutDetails.args || '',
                                workingDir: shortcutDetails.cwd || '',
                                description: shortcutDetails.description || '',
                                icon: iconDataUrl,
                                originalPath: filePath,
                            });
                        } catch (e) {
                            // 跳过无法解析的快捷方式
                            console.warn(`[DesktopHandlers] Cannot parse: ${file}`, e.message);
                        }
                    }
                } catch (e) {
                    console.warn(`[DesktopHandlers] Cannot read desktop dir: ${desktopPath}`, e.message);
                }
            }

            // 按名称排序
            shortcuts.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

            console.log(`[DesktopHandlers] Scanned ${shortcuts.length} shortcuts from Windows desktop (including .url)`);
            return { success: true, shortcuts };
        } catch (err) {
            console.error('[DesktopHandlers] Scan shortcuts error:', err);
            return { success: false, error: err.message };
        }
    });

    // ============================================================
    // --- IPC: Dock 持久化 ---
    // ============================================================

    /**
     * 保存 Dock 配置
     */
    ipcMain.handle('desktop-save-dock', async (event, dockData) => {
        try {
            await fs.writeJson(DOCK_CONFIG_PATH, dockData, { spaces: 2 });
            console.log(`[DesktopHandlers] Dock config saved (${dockData.items?.length || 0} items)`);
            return { success: true };
        } catch (err) {
            console.error('[DesktopHandlers] Save dock error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 加载 Dock 配置
     */
    ipcMain.handle('desktop-load-dock', async () => {
        try {
            if (await fs.pathExists(DOCK_CONFIG_PATH)) {
                const data = await fs.readJson(DOCK_CONFIG_PATH);
                return { success: true, data };
            }
            return { success: true, data: { items: [], maxVisible: 8 } };
        } catch (err) {
            console.error('[DesktopHandlers] Load dock error:', err);
            return { success: false, error: err.message };
        }
    });

    // ============================================================
    // --- IPC: 布局持久化 ---
    // ============================================================

    /**
     * 保存桌面布局（全量覆盖，带队列保护）
     */
    ipcMain.handle('desktop-save-layout', async (event, layoutData) => {
        layoutOpQueue = layoutOpQueue.then(async () => {
            try {
                await fs.writeJson(LAYOUT_CONFIG_PATH, layoutData, { spaces: 2 });
                console.log(`[DesktopHandlers] Layout saved (full)`);
                return { success: true };
            } catch (err) {
                console.error('[DesktopHandlers] Save layout error:', err);
                return { success: false, error: err.message };
            }
        }).catch(err => ({ success: false, error: err.message }));
        return layoutOpQueue;
    });

    /**
     * 增量更新桌面布局（推荐，防止竞态丢失数据）
     * 参数 patch: { presets?: Array, globalSettings?: Object, desktopIcons?: Array }
     */
    ipcMain.handle('desktop-patch-layout', async (event, patch) => {
        layoutOpQueue = layoutOpQueue.then(async () => {
            try {
                let current = {};
                if (await fs.pathExists(LAYOUT_CONFIG_PATH)) {
                    current = await fs.readJson(LAYOUT_CONFIG_PATH);
                }

                // 合并补丁
                const updated = {
                    ...current,
                    ...patch,
                    // 对于对象类型的字段进行深度合并（可选，目前 globalSettings 结构较扁平，直接覆盖即可）
                    globalSettings: patch.globalSettings
                        ? { ...(current.globalSettings || {}), ...patch.globalSettings }
                        : current.globalSettings
                };

                await fs.writeJson(LAYOUT_CONFIG_PATH, updated, { spaces: 2 });
                console.log(`[DesktopHandlers] Layout patched: keys=[${Object.keys(patch).join(', ')}]`);
                return { success: true, data: updated };
            } catch (err) {
                console.error('[DesktopHandlers] Patch layout error:', err);
                return { success: false, error: err.message };
            }
        }).catch(err => ({ success: false, error: err.message }));
        return layoutOpQueue;
    });

    /**
     * 加载桌面布局
     */
    ipcMain.handle('desktop-load-layout', async () => {
        try {
            if (await fs.pathExists(LAYOUT_CONFIG_PATH)) {
                const data = await fs.readJson(LAYOUT_CONFIG_PATH);
                return { success: true, data };
            }
            return { success: true, data: null };
        } catch (err) {
            console.error('[DesktopHandlers] Load layout error:', err);
            return { success: false, error: err.message };
        }
    });

    // ============================================================
    // --- IPC: 图标集系统（iconset）： ---
    // ============================================================

    const ICONSET_DIR = path.join(PROJECT_ROOT, 'assets', 'iconset');

    /**
     * 获取所有图标预设文件夹列表
     * 返回：{ success, presets: [{ name, iconCount }] }
     */
    ipcMain.handle('desktop-iconset-list-presets', async () => {
        try {
            if (!await fs.pathExists(ICONSET_DIR)) {
                return { success: true, presets: [] };
            }
            const entries = await fs.readdir(ICONSET_DIR, { withFileTypes: true });
            const presets = [];
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const presetDir = path.join(ICONSET_DIR, entry.name);
                const files = await fs.readdir(presetDir);
                const iconFiles = files.filter(f => /\.(png|jpg|jpeg|svg|ico|webp|gif|html|htm)$/i.test(f));
                presets.push({
                    name: entry.name,
                    iconCount: iconFiles.length,
                });
            }
            presets.sort((a, b) => a.name.localeCompare(b.name));
            return { success: true, presets };
        } catch (err) {
            console.error('[DesktopHandlers] List iconset presets error:', err);
            return { success: false, error: err.message, presets: [] };
        }
    });

    /**
     * 获取指定预设文件夹中的图标列表
     * 参数：{ presetName, page, pageSize, search }
     * 返回：{ success, icons: [{ name, relativePath }], total, page, pageSize }
     */
    ipcMain.handle('desktop-iconset-list-icons', async (event, params) => {
        try {
            const { presetName, page = 1, pageSize = 50, search = '' } = params;
            const presetDir = path.join(ICONSET_DIR, presetName);

            if (!await fs.pathExists(presetDir)) {
                return { success: false, error: '预设文件夹不存在', icons: [], total: 0 };
            }

            const files = await fs.readdir(presetDir);
            let iconFiles = files.filter(f => /\.(png|jpg|jpeg|svg|ico|webp|gif|html|htm)$/i.test(f));

            // 搜索过滤
            if (search) {
                const searchLower = search.toLowerCase();
                iconFiles = iconFiles.filter(f => f.toLowerCase().includes(searchLower));
            }

            iconFiles.sort((a, b) => a.localeCompare(b));

            const total = iconFiles.length;
            const startIndex = (page - 1) * pageSize;
            const pagedFiles = iconFiles.slice(startIndex, startIndex + pageSize);

            const icons = pagedFiles.map(f => {
                const ext = path.extname(f).toLowerCase();
                // 判断图标类型
                let iconType = 'image'; // 默认为图片（png/jpg/svg/ico/webp）：
                if (ext === '.gif') iconType = 'gif';
                else if (ext === '.html' || ext === '.htm') iconType = 'html';
                else if (ext === '.svg') iconType = 'svg';

                return {
                    name: path.basename(f, ext),
                    fileName: f,
                    iconType,
                    // 相对于项目根目录的路径，前端使用 ../assets/iconset/... 访问
                    relativePath: `assets/iconset/${presetName}/${f}`,
                };
            });

            return { success: true, icons, total, page, pageSize };
        } catch (err) {
            console.error('[DesktopHandlers] List iconset icons error:', err);
            return { success: false, error: err.message, icons: [], total: 0 };
        }
    });

    /**
     * 将图标文件读取为 Data URL（用于高质量显示或持久化）：
     * 参数：relativePath - 相对于项目根目录的路径
     * 返回：{ success, dataUrl }
     */
    ipcMain.handle('desktop-iconset-get-icon-data', async (event, relativePath) => {
        try {
            const fullPath = path.join(PROJECT_ROOT, relativePath);
            if (!await fs.pathExists(fullPath)) {
                return { success: false, error: 'Icon file not found.' };
            }

            const ext = path.extname(fullPath).toLowerCase();

            // HTML 图标：返回 HTML 内容字符串（用于 Shadow DOM 渲染）：
            if (ext === '.html' || ext === '.htm') {
                const htmlContent = await fs.readFile(fullPath, 'utf-8');
                return { success: true, dataUrl: null, htmlContent, iconType: 'html' };
            }

            // GIF 图标：返回 Data URL
            if (ext === '.gif') {
                const buffer = await fs.readFile(fullPath);
                const dataUrl = `data:image/gif;base64,${buffer.toString('base64')}`;
                return { success: true, dataUrl, iconType: 'gif' };
            }

            // SVG 图标：返回 Data URL + 原始 SVG 文本（供内联使用）：
            if (ext === '.svg') {
                const buffer = await fs.readFile(fullPath);
                const svgContent = buffer.toString('utf-8');
                const dataUrl = `data:image/svg+xml;base64,${buffer.toString('base64')}`;
                return { success: true, dataUrl, svgContent, iconType: 'svg' };
            }

            // 其他图片格式：返回 Data URL
            const buffer = await fs.readFile(fullPath);
            const mimeTypes = {
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.ico': 'image/x-icon',
                '.webp': 'image/webp',
            };
            const mime = mimeTypes[ext] || 'image/png';
            const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;

            return { success: true, dataUrl, iconType: 'image' };
        } catch (err) {
            console.error('[DesktopHandlers] Get icon data error:', err);
            return { success: false, error: err.message };
        }
    });

    // ============================================================
    // --- IPC: 壁纸文件选择 ---
    // ============================================================

    /**
     * 打开文件选择对话框，选择壁纸文件
     * 支持图片、视频 (mp4)、HTML 文件
     * 返回：{ success, filePath, fileUrl, type }
     */
    ipcMain.handle('desktop-select-wallpaper', async () => {
        try {
            const targetWindow = desktopWindow && !desktopWindow.isDestroyed() ? desktopWindow : mainWindow;
            const result = await dialog.showOpenDialog(targetWindow, {
                title: '选择壁纸文件',
                properties: ['openFile'],
                filters: [
                    { name: 'All supported wallpapers', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif', 'mp4', 'webm', 'html', 'htm'] },
                    { name: '图片', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'] },
                    { name: '视频', extensions: ['mp4', 'webm'] },
                    { name: 'HTML wallpapers', extensions: ['html', 'htm'] },
                ],
            });

            if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
                return { success: false, canceled: true };
            }

            const filePath = result.filePaths[0];
            const ext = path.extname(filePath).toLowerCase().replace('.', '');

            // 检测文件类型
            const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'];
            const videoExts = ['mp4', 'webm'];
            const htmlExts = ['html', 'htm'];

            let type = 'unknown';
            if (imageExts.includes(ext)) type = 'image';
            else if (videoExts.includes(ext)) type = 'video';
            else if (htmlExts.includes(ext)) type = 'html';

            // 将文件路径转为 file:// URL（Electron 渲染进程可以安全加载）：
            const fileUrl = `file:///${filePath.replace(/\\/g, '/')}`;

            console.log(`[DesktopHandlers] Wallpaper selected: ${type} - ${filePath}`);
            return { success: true, filePath, fileUrl, type };
        } catch (err) {
            console.error('[DesktopHandlers] Select wallpaper error:', err);
            return { success: false, error: err.message };
        }
    });

    /**
     * 读取壁纸文件并返回 Data URL（用于图片壁纸预览或嵌入）：
     * 对于大文件使用 file:// URL 更合适，此 API 主要用于缩略图预览
     */
    ipcMain.handle('desktop-read-wallpaper-thumbnail', async (event, filePath) => {
        try {
            if (!filePath || !await fs.pathExists(filePath)) {
                return { success: false, error: 'File not found.' };
            }

            const ext = path.extname(filePath).toLowerCase();
            const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.avif'];

            if (!imageExts.includes(ext)) {
                // 非图片类型返回空缩略图
                return { success: true, thumbnail: '', type: ext.replace('.', '') };
            }

            // 读取并缩放为缩略图
            const buffer = await fs.readFile(filePath);
            const mimeTypes = {
                '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                '.png': 'image/png', '.gif': 'image/gif',
                '.webp': 'image/webp', '.bmp': 'image/bmp',
                '.svg': 'image/svg+xml', '.avif': 'image/avif',
            };
            const mime = mimeTypes[ext] || 'image/png';
            const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;

            return { success: true, thumbnail: dataUrl };
        } catch (err) {
            console.error('[DesktopHandlers] Read wallpaper thumbnail error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('vchat-wallpaper-select-directory', async (event, savedDirectoryPath = '') => {
        try {
            let directoryPath = typeof savedDirectoryPath === 'string' ? savedDirectoryPath.trim() : '';
            if (!directoryPath) {
                const result = await dialog.showOpenDialog(mainWindow, {
                    title: '选择 VChat 动态壁纸文件夹',
                    buttonLabel: '选择文件夹',
                    properties: ['openDirectory']
                });
                if (result.canceled || !result.filePaths?.length) return { success: false, canceled: true };
                [directoryPath] = result.filePaths;
            }

            const stat = await fs.stat(directoryPath);
            if (!stat.isDirectory()) return { success: false, error: '所选路径不是文件夹' };
            const supportedExtensions = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi']);
            const entries = await fs.readdir(directoryPath, { withFileTypes: true });
            const files = entries
                .filter((entry) => entry.isFile() && supportedExtensions.has(path.extname(entry.name).toLowerCase()))
                .map((entry) => ({
                    name: entry.name,
                    url: pathToFileURL(path.join(directoryPath, entry.name)).toString()
                }))
                .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
            return { success: true, directoryPath, files };
        } catch (error) {
            console.error('[DynamicWallpaper] Select or scan directory error:', error);
            return { success: false, error: error.message };
        }
    });

    // ============================================================
    // --- IPC: VCP 插件管理器 ---
    // ============================================================

    ipcMain.handle('list-enabled-frontend-plugins', async () => {
        try {
            return { success: true, plugins: await listEnabledFrontendPlugins() };
        } catch (error) {
            console.error('[PluginManager] List frontend plugins error:', error);
            return { success: false, error: error.message, plugins: [] };
        }
    });

    ipcMain.handle('plugin-manager-list-plugins', async () => {
        try {
            const pluginsRoot = path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin');
            await fs.ensureDir(pluginsRoot);
            const entries = await fs.readdir(pluginsRoot, { withFileTypes: true });
            const plugins = [];

            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const plugin = await readVcpPluginEntry(entry, pluginsRoot);
                if (plugin) plugins.push(plugin);
            }
            plugins.push(...listAppFeaturesForPluginManager());

            plugins.sort((a, b) => {
                const aName = a.manifest?.displayName || a.manifest?.name || a.folderName;
                const bName = b.manifest?.displayName || b.manifest?.name || b.folderName;
                return aName.localeCompare(bName, 'zh-CN');
            });

            return { success: true, plugins, pluginsRoot };
        } catch (err) {
            console.error('[PluginManager] List plugins error:', err);
            return { success: false, error: err.message, plugins: [] };
        }
    });

    ipcMain.handle('plugin-manager-save-manifest', async (event, data = {}) => {
        try {
            if (getFeatureName(data.folderName)) return { success: false, error: '应用功能模块的 feature.json 随应用发布，不在这里编辑' };
            const pluginDir = getPluginManagerPluginDir(data.folderName);
            await fs.ensureDir(pluginDir);
            const manifestInfo = findExistingManifestPath(pluginDir);
            const manifestPath = manifestInfo.path;

            if (!data.manifest || typeof data.manifest !== 'object' || Array.isArray(data.manifest)) {
                return { success: false, error: 'Manifest 必须是 JSON 对象' };
            }

            const serialized = `${JSON.stringify(data.manifest, null, 2)}\n`;
            JSON.parse(serialized);
            await fs.writeFile(manifestPath, serialized, 'utf-8');

            return { success: true, path: manifestPath };
        } catch (err) {
            console.error('[PluginManager] Save manifest error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('plugin-manager-save-config-env', async (event, data = {}) => {
        try {
            if (getFeatureName(data.folderName)) return { success: false, error: '应用功能模块没有 config.env' };
            const pluginDir = getPluginManagerPluginDir(data.folderName);
            await fs.ensureDir(pluginDir);
            const targetEnvName = resolvePreferredEnvTargetNameSync(pluginDir);
            const envPath = path.join(pluginDir, targetEnvName);
            await fs.writeFile(envPath, String(data.content ?? ''), 'utf-8');
            return { success: true, path: envPath };
        } catch (err) {
            console.error('[PluginManager] Save config.env error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('plugin-manager-set-plugin-enabled', async (event, data = {}) => {
        try {
            const featureName = getFeatureName(data.folderName);
            if (featureName) {
                if (!appFeatures) return { success: false, error: '应用功能模块不可用' };
                const result = appFeatures.setEnabled(featureName, Boolean(data.enabled));
                return { success: true, enabled: result.enabled, restartRequired: result.restartRequired };
            }
            const pluginDir = getPluginManagerPluginDir(data.folderName);
            const enabledPath = path.join(pluginDir, 'plugin-manifest.json');
            const disabledPath = path.join(pluginDir, 'plugin-manifest.json.block');
            const targetEnabled = Boolean(data.enabled);

            if (targetEnabled) {
                if (await fs.pathExists(enabledPath)) {
                    return { success: true, enabled: true };
                }
                if (!await fs.pathExists(disabledPath)) {
                    return { success: false, error: '找不到 plugin-manifest.json.block' };
                }
                await fs.move(disabledPath, enabledPath, { overwrite: false });
                return { success: true, enabled: true };
            }

            if (await fs.pathExists(disabledPath)) {
                return { success: true, enabled: false };
            }
            if (!await fs.pathExists(enabledPath)) {
                return { success: false, error: '找不到 plugin-manifest.json' };
            }
            await fs.move(enabledPath, disabledPath, { overwrite: false });
            return { success: true, enabled: false };
        } catch (err) {
            console.error('[PluginManager] Toggle plugin enabled error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('plugin-manager-open-plugin-folder', async (event, data = {}) => {
        try {
            const featureName = getFeatureName(data.folderName);
            const feature = featureName ? appFeatures?.list().find((item) => item.name === featureName) : null;
            if (featureName && !feature) return { success: false, error: '没有这个功能模块' };
            const pluginDir = feature ? path.join(PROJECT_ROOT, feature.relativePath) : getPluginManagerPluginDir(data.folderName);
            if (!await fs.pathExists(pluginDir)) {
                return { success: false, error: '插件目录不存在' };
            }
            const errorMsg = await shell.openPath(pluginDir);
            if (errorMsg) return { success: false, error: errorMsg };
            return { success: true };
        } catch (err) {
            console.error('[PluginManager] Open plugin folder error:', err);
            return { success: false, error: err.message };
        }
    });

    // ============================================================
    // --- IPC: 打开 Windows 系统工具 ---
    // ============================================================

    ipcMain.handle('desktop-open-system-tool', async (event, cmd) => {
        return await launchSystemTool(cmd);
    });

    desktopMetrics.initialize({ ipcMain });

    console.log('[DesktopHandlers] Initialized (with favorites, vcpAPI, shortcuts, dock, layout, iconset, wallpaper, vchat-apps, system-tools & desktop-metrics).');
}

/**
 * 错落级联自动挂载上屏核心函数（统一供给首次打开与后台唤醒复用）
 */
function triggerAutoSpawnOnWindow(targetWin, delayMs = 350) {
    if (!targetWin || targetWin.isDestroyed() || pendingAutoSpawnQueue.length === 0) return;

    // 队列上限为 5，全部取出上屏；下方网格按 3 列自动换行排布
    const itemsToSpawn = pendingAutoSpawnQueue.splice(0);

    setTimeout(() => {
        if (!targetWin || targetWin.isDestroyed()) return;
        console.log(`[DesktopHandlers] Auto-spawning ${itemsToSpawn.length} queued widgets...`);
        itemsToSpawn.forEach((item, index) => {
            const cardW = 340;
            const cardGap = 24;
            const col = index % 3;
            const row = Math.floor(index / 3);
            const x = 60 + col * (cardW + cardGap);
            const y = 50 + row * (220 + cardGap);

            targetWin.webContents.send('desktop-push-to-canvas', {
                action: 'create',
                widgetId: item.widgetId,
                options: { x: item.options?.x ?? x, y: item.options?.y ?? y, width: item.options?.width ?? cardW, height: item.options?.height ?? 220 }
            });
            targetWin.webContents.send('desktop-push-to-canvas', {
                action: 'append',
                widgetId: item.widgetId,
                content: item.content
            });
            targetWin.webContents.send('desktop-push-to-canvas', {
                action: 'finalize',
                widgetId: item.widgetId
            });
            // 队列里的挂件入队前已归档，同样回写归档 ID
            targetWin.webContents.send('desktop-push-to-canvas', {
                action: 'archived',
                widgetId: item.widgetId,
                savedId: item.widgetId,
                name: item.name,
                dirUrl: require('url').pathToFileURL(path.join(DESKTOP_WIDGETS_DIR, item.widgetId)).href,
            });
        });
    }, delayMs);
}

/**
 * 打开或聚焦桌面画布窗口
 */
async function openDesktopWindow() {
    if (desktopWindow && !desktopWindow.isDestroyed()) {
        if (!desktopWindow.isVisible()) desktopWindow.show();
        desktopWindow.focus();
        // 关键修复：当窗口只是隐藏（非初次启动）时，唤醒瞬间立即消费迎客队列！
        triggerAutoSpawnOnWindow(desktopWindow, 150);
        return desktopWindow;
    }

    // 读取设置获取主题模式
    let currentThemeMode = 'dark';
    try {
        if (appSettingsManager) {
            const settings = await appSettingsManager.readSettings();
            currentThemeMode = settings.currentThemeMode || 'dark';
        }
    } catch (e) {
        console.error('[Desktop] Failed to read theme settings:', e);
    }

    desktopWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 600,
        minHeight: 400,
        title: 'VCPdesktop',
        frame: false,
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        webPreferences: {
            preload: resolveAppPreload(app.getAppPath(), PRELOAD_ROLES.DESKTOP),
            sandbox: false, // preloads/* 需要 require 本地模块，见 preloads/README.md
            contextIsolation: true,
            nodeIntegration: false,
            devTools: true,
        },
        icon: path.join(app.getAppPath(), 'assets', 'icon.png'),
        show: false,
    });

    // 生产环境保持正常，不自动弹出 DevTools

    const desktopUrl = `file://${path.join(app.getAppPath(), 'Desktopmodules', 'desktop.html')}?currentThemeMode=${encodeURIComponent(currentThemeMode)}`;
    require('../services/desktopVisibility').attach(desktopWindow, app);
    desktopWindow.loadURL(desktopUrl);
    windowService.attachWindow(WINDOW_APP_IDS.DESKTOP, desktopWindow);
    desktopWindow.setMenu(null);

    // 读取全局设置（自动最大化、窗口置底等）：
    let desktopGlobalSettings = {};
    try {
        if (fs.pathExistsSync(LAYOUT_CONFIG_PATH)) {
            const layoutData = fs.readJsonSync(LAYOUT_CONFIG_PATH);
            desktopGlobalSettings = layoutData.globalSettings || {};
        }
    } catch (e) {
        console.warn('[Desktop] Failed to read global settings:', e.message);
    }

    desktopWindow.once('ready-to-show', () => {
        // 启动时自动最大化
        if (desktopGlobalSettings.autoMaximize) {
            desktopWindow.maximize();
            console.log('[Desktop] Auto-maximized on startup');
        }

        // 使用 showInactive() 避免抢占主窗口焦点
        desktopWindow.showInactive();

        // 窗口自动置底
        if (desktopGlobalSettings.alwaysOnBottom) {
            // 延迟一小段时间再启用，确保窗口已完全显示
            const enableAlwaysOnBottomTimer = setTimeout(() => {
                if (desktopWindow && !desktopWindow.isDestroyed()) {
                    setAlwaysOnBottom(true);
                }
            }, 500);
            desktopWindow.once('closed', () => clearTimeout(enableAlwaysOnBottomTimer));
        }

        // 通知桌面窗口自身连接状态
        if (desktopWindow && !desktopWindow.isDestroyed()) {
            desktopWindow.webContents.send('desktop-status', { connected: true, message: 'Connected.' });
        }
        // 关键：通知主窗口桌面画布已就绪，让主窗口的 streamManager 知道可以推送了
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('desktop-status', { connected: true, message: 'Desktop window is ready.' });
        }

        // ============================================================
        // 🌟 推进 1：离线挂件开门迎客（严禁在 ready-to-show 盲目 350ms 抢跑清空！）
        // 绝对安全策略：由前端全部 DOM 与 ipcBridge 彻底就绪后触发的 'desktop-canvas-ready' 握手精准消费！
        // 保底防御：若前端握手未达，1200ms 后才由 triggerAutoSpawnOnWindow 执行保底消费
        // ============================================================
        const fallbackSpawnTimer = setTimeout(() => {
            if (desktopWindow && !desktopWindow.isDestroyed()) {
                triggerAutoSpawnOnWindow(desktopWindow, 0);
            }
        }, 1200);
        desktopWindow.once('closed', () => clearTimeout(fallbackSpawnTimer));
    });

    // 锁定最大化状态：如果开启了自动最大化，阻止用户手动还原
    if (desktopGlobalSettings.autoMaximize) {
        desktopWindow.on('unmaximize', () => {
            // 在下一个事件循环中重新最大化，实现锁定效果
            setImmediate(() => {
                if (desktopWindow && !desktopWindow.isDestroyed()) {
                    desktopWindow.maximize();
                }
            });
        });
    }

    if (openChildWindows) {
        openChildWindows.push(desktopWindow);
    }

    desktopWindow.on('close', (event) => {
        if (process.platform === 'darwin' && !app.isQuitting) {
            event.preventDefault();
            desktopWindow.hide();
        }
    });

    desktopWindow.on('closed', () => {
        // 清理置底相关资源
        alwaysOnBottomEnabled = false;
        if (alwaysOnBottomInterval) {
            clearInterval(alwaysOnBottomInterval);
            alwaysOnBottomInterval = null;
        }
        stopBottomHelper();

        removeFromOpenChildWindows(desktopWindow);
        desktopWindow = null;
        console.log('[Desktop] Desktop window closed.');
        // 通知主窗口桌面画布已关闭
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('desktop-status', { connected: false, message: 'Desktop window closed.' });
        }
    });

    return desktopWindow;
}

// --- 窗口置底 Win32 原生实现 ---
let bottomHelperProcess = null;  // 持久化的 PowerShell 进程
let bottomHwnd = 0;             // 缓存的窗口句柄

/**
 * 启动一个持久化的 PowerShell 进程用于窗口置底操作
 * 避免每次调用都创建新进程
 */
function startBottomHelper(hwnd) {
    if (process.platform !== 'win32') return;
    if (bottomHelperProcess) {
        bottomHwnd = hwnd;
        return; // 已启动，仅更新目标窗口句柄
    }

    bottomHwnd = hwnd;

    try {
        // 创建一个持久化的 PowerShell 进程，通过 stdin 接收命令
        const { spawn } = require('child_process');
        bottomHelperProcess = spawn('powershell.exe', [
            '-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'
        ], {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        // 发送初始化脚本：定义 Win32 API
        const initScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class VCPWinAPI {
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    public static void PushToBottom(IntPtr hwnd) {
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
    }
}
"@
Write-Host "VCPREADY"
`;
        bottomHelperProcess.stdin.write(initScript + '\n');

        bottomHelperProcess.stdout.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg.includes('VCPREADY')) {
                console.log('[Desktop] Bottom helper PowerShell process ready');
            }
        });

        bottomHelperProcess.stderr.on('data', (data) => {
            // 忽略警告，只记录错误
            const msg = data.toString().trim();
            if (msg && !msg.includes('WARNING')) {
                console.warn('[Desktop] Bottom helper stderr:', msg);
            }
        });

        bottomHelperProcess.on('exit', (code) => {
            console.log(`[Desktop] Bottom helper process exited with code ${code}`);
            bottomHelperProcess = null;
            bottomHwnd = 0;
        });

        bottomHelperProcess.on('error', (err) => {
            console.error('[Desktop] Bottom helper process error:', err.message);
            bottomHelperProcess = null;
            bottomHwnd = 0;
        });

    } catch (e) {
        console.error('[Desktop] Failed to start bottom helper:', e.message);
        bottomHelperProcess = null;
    }
}

/**
 * 停止持久化的 PowerShell 进程
 */
function stopBottomHelper() {
    if (bottomHelperProcess) {
        const processRef = bottomHelperProcess;
        try {
            if (processRef.stdin && !processRef.stdin.destroyed) {
                processRef.stdin.write('exit\n');
                processRef.stdin.end();
            }
        } catch (e) { /* ignore */ }
        try {
            if (!processRef.killed) {
                setTimeout(() => {
                    try {
                        if (!processRef.killed) processRef.kill();
                    } catch (e) { /* ignore */ }
                }, 500).unref?.();
            }
        } catch (e) { /* ignore */ }
        bottomHelperProcess = null;
    }
    bottomHwnd = 0;
}

/**
 * 使用持久化的 PowerShell 进程调用 Win32 API 将窗口推到底层
 */
function nativePushToBottom() {
    if (!bottomHelperProcess || !bottomHwnd) return;
    try {
        bottomHelperProcess.stdin.write(`[VCPWinAPI]::PushToBottom([IntPtr]${bottomHwnd})\n`);
    } catch (e) {
        console.warn('[Desktop] nativePushToBottom write error:', e.message);
    }
}

/**
 * 设置桌面窗口始终置底
 * Windows: 使用原生 SetWindowPos(HWND_BOTTOM) + focus 事件监听
 * 其他平台: 使用 Electron setAlwaysOnTop 近似方案
 * @param {boolean} enabled - 是否启用置底
 */
function setAlwaysOnBottom(enabled) {
    alwaysOnBottomEnabled = enabled;

    if (!desktopWindow || desktopWindow.isDestroyed()) return;

    // 清除之前的定时器
    if (alwaysOnBottomInterval) {
        clearInterval(alwaysOnBottomInterval);
        alwaysOnBottomInterval = null;
    }

    // 移除之前的 focus 事件监听器
    desktopWindow.removeAllListeners('focus');
    // 重新注册必要的 focus 监听（如果有其他模块需要的话可以在这里恢复）：
    stopBottomHelper();

    if (enabled) {
        console.log('[Desktop] Enabling always-on-bottom mode');

        // Windows: 启动持久化的 PowerShell 进程
        if (process.platform === 'win32') {
            try {
                const handle = desktopWindow.getNativeWindowHandle();
                const hwnd = handle.readInt32LE(0);
                startBottomHelper(hwnd);
            } catch (e) {
                console.warn('[Desktop] Failed to get native handle:', e.message);
            }
        }

        const pushToBottom = () => {
            if (!desktopWindow || desktopWindow.isDestroyed() || !alwaysOnBottomEnabled) return;

            if (process.platform === 'win32') {
                // Windows: 通过持久化 PowerShell 调用 Win32 SetWindowPos(HWND_BOTTOM)
                nativePushToBottom();
            } else {
                // 其他平台: 使用 Electron API 近似
                try {
                    desktopWindow.setAlwaysOnTop(true, 'screen-saver', -1);
                    desktopWindow.setAlwaysOnTop(false);
                } catch (e) { /* ignore */ }
            }
        };

        // 当窗口获得焦点时，立即将其推到底部
        desktopWindow.on('focus', () => {
            if (!alwaysOnBottomEnabled) return;
            // 短暂延迟后下沉
            const focusPushTimer = setTimeout(() => {
                pushToBottom();
            }, 50);
            desktopWindow.once('closed', () => clearTimeout(focusPushTimer));
        });

        // 定时强制置底（每 1.5 秒执行一次，确保持续在底层）
        alwaysOnBottomInterval = setInterval(() => {
            if (!desktopWindow || desktopWindow.isDestroyed() || !alwaysOnBottomEnabled) {
                clearInterval(alwaysOnBottomInterval);
                alwaysOnBottomInterval = null;
                return;
            }
            pushToBottom();
        }, 1500);

        // 初始下沉（延迟 200ms 确保 PowerShell 进程已初始化）：
        const initialPushTimer = setTimeout(() => pushToBottom(), 200);
        desktopWindow.once('closed', () => clearTimeout(initialPushTimer));

    } else {
        console.log('[Desktop] Disabling always-on-bottom mode');
        // 停止 PowerShell 进程
        stopBottomHelper();
        // 恢复正常窗口行为
        try {
            desktopWindow.setAlwaysOnTop(false);
        } catch (e) { /* ignore */ }
    }
}

/**
 * 向桌面画布推送数据
 * 可被其他模块直接调用（不经过 IPC）：
 */
function pushToDesktop(data) {
    if (desktopWindow && !desktopWindow.isDestroyed()) {
        desktopWindow.webContents.send('desktop-push-to-canvas', data);
        return true;
    }
    return false;
}

/**
 * 获取桌面窗口实例
 */
function getDesktopWindow() {
    return desktopWindow;
}

function normalizeDeclarativeWidgetSpec(rawSpec) {
    const p = typeof rawSpec === 'string' ? JSON.parse(rawSpec) : rawSpec;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('WidgetSpec 必须是对象');
    const tool = String(p.tool || p.toolName || '').trim(), workflowId = String(p.workflowId || '').trim();
    const workflowDef = (p.workflowDef && typeof p.workflowDef === 'object' && !Array.isArray(p.workflowDef)) ? p.workflowDef : null;
    const cdsOp = typeof p.cds?.op === 'string' ? p.cds.op.trim() : '';
    if (!tool && !workflowId && !workflowDef && !cdsOp) throw new Error('WidgetSpec 必须指定 tool、workflowId、workflowDef 或 cds.op');
    const args = (p.args && typeof p.args === 'object' && !Array.isArray(p.args)) ? { ...p.args } : {}, command = String(p.command || '').trim();
    if (command && args.command === undefined) args.command = command;
    const title = String(p.title || (tool ? `${tool}${command ? ` · ${command}` : ''}` : '') || workflowId || workflowDef?.name || `CDS · ${cdsOp}`).trim();
    return {
        kind: 'vcp-widget', version: 1, title, args, autoRun: p.autoRun !== false,
        ...(tool ? { tool } : {}), ...(command ? { command } : {}), ...(workflowId ? { workflowId } : {}), ...(workflowDef ? { workflowDef } : {}), ...(cdsOp ? { cds: p.cds } : {}),
        ...(Array.isArray(p.editable) ? { editable: p.editable.map(String) } : {}),
        ...(Number(p.refreshSec) > 0 ? { refreshSec: Math.max(5, Math.round(Number(p.refreshSec))) } : {}),
        ...(typeof p.pickPath === 'string' && p.pickPath.trim() ? { pickPath: p.pickPath.trim() } : {}),
        ...(typeof p.dormancy === 'string' && ['keep', 'limit-only', 'detach'].includes(p.dormancy) ? { dormancy: p.dormancy } : {}),
    };
}

async function spawnDeclarativeWidget(rawSpec, options = {}) {
    const spec = normalizeDeclarativeWidgetSpec(rawSpec), content = JSON.stringify(spec, null, 2);
    const cid = typeof options?.widgetId === 'string' ? options.widgetId.trim() : '';
    const widgetId = isSafeWidgetId(cid) ? cid : `dw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const widgetDir = path.join(DESKTOP_WIDGETS_DIR, widgetId), metaPath = path.join(widgetDir, 'meta.json'), now = Date.now();
    await fs.ensureDir(widgetDir);
    await fs.writeFile(path.join(widgetDir, 'widget.html'), content, 'utf-8');
    noteLiveWidgetSource(widgetId, null);
    const { sourceHash } = await resolveAuthoritativeWidgetContext(widgetId);
    const prevMeta = await fs.readJson(metaPath).catch(() => null);
    await fs.writeJson(metaPath, { id: widgetId, name: spec.title, kind: 'vcp-widget', origin: options?.origin || 'declarative-pin', pinned: options?.pinned !== undefined ? Boolean(options.pinned) : true, createdAt: prevMeta?.createdAt || now, updatedAt: now }, { spaces: 2 });
    const thumbPath = path.join(widgetDir, 'thumbnail.png');
    if (!await fs.pathExists(thumbPath)) {
        const ch = (spec.tool || spec.workflowId || spec.title || 'V').replace(/[^A-Za-z0-9]/g, '').charAt(0).toUpperCase() || 'V';
        await fs.writeFile(thumbPath, `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#0f172a" rx="10"/><circle cx="160" cy="95" r="36" fill="#0f766e" stroke="#14b8a6" stroke-width="2"/><text x="160" y="106" font-size="28" font-family="monospace" font-weight="bold" fill="#ccfbf1" text-anchor="middle">${ch}</text></svg>`);
    }
    if (options?.trustedPin === true) {
        const caps = [...(spec.tool ? [spec.tool, ...(spec.tool === 'AsyncToolRunner' ? [resolveAsyncInnerCap(spec.args?.tool ?? spec.args?.toolName)] : [])] : []), ...(spec.cds?.op ? ['cds:read'] : [])];
        if (spec.workflowDef) { const ex = collectWorkflowTools(spec.workflowDef, 0, spec.args); if (ex.valid) caps.push(...ex.tools); }
        if (spec.workflowId) {
            caps.push(`wf:${spec.workflowId}`);
            const def = await humanToolboxHandlers.loadWorkflowDef(spec.workflowId).catch(() => null);
            if (def) { const ex = collectWorkflowTools(def, 0, spec.args); if (ex.valid) caps.push(...ex.tools); }
        }
        await persistWidgetGrantEntry(widgetId, sourceHash, caps);
    }
    await generateCatalog();
    const spawnOptions = { width: Number.isFinite(Number(options?.width)) ? Number(options.width) : 380, height: Number.isFinite(Number(options?.height)) ? Number(options.height) : 300, ...(Number.isFinite(Number(options?.x)) ? { x: Number(options.x) } : {}), ...(Number.isFinite(Number(options?.y)) ? { y: Number(options.y) } : {}) };
    const dirUrl = pathToFileURL(widgetDir).href, isWindowVisible = Boolean(desktopWindow && !desktopWindow.isDestroyed() && desktopWindow.isVisible());
    if (isWindowVisible) {
        for (const msg of [{ action: 'create', widgetId, options: spawnOptions }, { action: 'append', widgetId, content }, { action: 'finalize', widgetId }, { action: 'archived', widgetId, savedId: widgetId, name: spec.title, dirUrl }]) desktopWindow.webContents.send('desktop-push-to-canvas', msg);
    } else {
        const idx = pendingAutoSpawnQueue.findIndex(item => item.widgetId === widgetId);
        if (idx >= 0) pendingAutoSpawnQueue.splice(idx, 1);
        if (pendingAutoSpawnQueue.length >= 5) pendingAutoSpawnQueue.shift();
        pendingAutoSpawnQueue.push({ widgetId, content, name: spec.title, options: spawnOptions, createdAt: now });
        if (options?.openWindow !== false) await openDesktopWindow();
    }
    return { success: true, widgetId, savedId: widgetId, title: spec.title, spec, dirUrl, spawnedImmediately: isWindowVisible };
}

const getWidgetsDir = () => DESKTOP_WIDGETS_DIR, flushPendingOps = () => Promise.all([layoutOpQueue, catalogOpQueue, grantsOpQueue]);
module.exports = { initialize, openDesktopWindow, pushToDesktop, getDesktopWindow, getWidgetsDir, generateCatalog, flushPendingOps, collectWorkflowTools, noteLiveWidgetSource, cleanupStandaloneAppProcesses, launchVchatApp, normalizeDeclarativeWidgetSpec, spawnDeclarativeWidget };
