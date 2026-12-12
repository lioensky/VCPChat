'use strict';

// 外部挂载目录服务：管理用户在文坊左侧添加或拖入的本地/远端目录。
// 职责边界：配置文件原子持久化、按筛选模式安全扫描（带深度/文件数上限与同前缀远端熔断）、
// 拖入文件夹默认入口挑选、以及增删/筛选 IPC 命令处理。
const path = require('path');
const fs = require('fs-extra');
const { grant: grantFileAccess } = require('./fileAccess');

const EXTERNAL_MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);
const EXTERNAL_ALL_DOC_EXTENSIONS = new Set([
    '.vdocx', '.docx', '.vpptx', '.pptx',
    '.md', '.markdown', '.txt', '.html', '.htm',
    '.pdf', '.xlsx', '.xls', '.csv', '.tsv',
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
    '.json', '.yaml', '.yml',
]);
const EXTERNAL_IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__']);
const OFFLINE_MOUNT_ERROR_CODES = new Set(['ENODEV', 'EIO', 'EHOSTUNREACH', 'ETIMEDOUT', 'ENOTCONN']);
const EXTERNAL_SCAN_MAX_DEPTH = 6;
const EXTERNAL_SCAN_MAX_FILES = 1200;

let deps = {};
let configFilePath = null;
let legacyConfigFilePath = null;
let loadPromise = null;
let config = { roots: [], filterMode: 'markdown' };
let writeQueue = Promise.resolve();

function normalizeFilterMode(mode) {
    return mode === 'all-docs' ? 'all-docs' : 'markdown';
}

function extensionsForFilter(mode) {
    return normalizeFilterMode(mode) === 'all-docs'
        ? EXTERNAL_ALL_DOC_EXTENSIONS
        : EXTERNAL_MARKDOWN_EXTENSIONS;
}

function sameOrInside(targetPath, rootPath) {
    const t = path.resolve(String(targetPath || ''));
    const r = path.resolve(String(rootPath || ''));
    if (process.platform === 'win32') {
        const tl = t.toLowerCase();
        const rl = r.toLowerCase();
        return tl === rl || tl.startsWith(rl.endsWith(path.sep) ? rl : rl + path.sep);
    }
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function mountPrefixOf(targetPath) {
    const raw = String(targetPath || '').trim();
    if (/^\\\\[^\\]+\\[^\\]+/.test(raw)) {
        const unc = raw.match(/^(\\\\[^\\]+\\[^\\]+)/);
        return unc ? unc[1].toLowerCase() : '';
    }
    const resolved = path.resolve(raw).replace(/\\/g, '/');
    const match = resolved.match(/^(\/(?:mnt|media|run\/media)\/[^/]+(?:\/[^/]+)?)/);
    return match ? match[1] : '';
}

function compareEntries(left, right) {
    if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
    return left.name.localeCompare(right.name, 'zh-CN', {
        sensitivity: 'base',
        numeric: true,
    });
}

function ensureLoaded() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
        try {
            let sourcePath = configFilePath;
            if (!sourcePath || !await fs.pathExists(sourcePath)) {
                sourcePath = legacyConfigFilePath && await fs.pathExists(legacyConfigFilePath)
                    ? legacyConfigFilePath
                    : null;
            }
            if (!sourcePath) {
                config = { roots: [], filterMode: 'markdown' };
                return config;
            }
            const stored = await fs.readJson(sourcePath);
            const deduped = [];
            const seen = new Set();
            for (const item of Array.isArray(stored?.roots) ? stored.roots : []) {
                if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path)) continue;
                const resolved = path.resolve(item.path);
                const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
                if (seen.has(key)) continue;
                seen.add(key);
                deduped.push({
                    path: resolved,
                    label: String(item.label || path.basename(resolved) || resolved),
                });
            }
            config = {
                roots: deduped,
                filterMode: normalizeFilterMode(stored?.filterMode),
            };
        } catch (error) {
            console.warn('[Scriptorium] Failed to load external library config:', error.message);
            config = { roots: [], filterMode: 'markdown' };
        }
        return config;
    })();
    return loadPromise;
}

function saveConfig(nextConfig) {
    config = {
        roots: Array.isArray(nextConfig?.roots) ? nextConfig.roots : [],
        filterMode: normalizeFilterMode(nextConfig?.filterMode),
    };
    loadPromise = Promise.resolve(config);
    if (!configFilePath) return Promise.resolve(config);
    writeQueue = writeQueue
        .catch(() => {})
        .then(async () => {
            const payload = {
                format: 'vcp-scriptorium-external-library',
                version: 1,
                updatedAt: new Date().toISOString(),
                filterMode: config.filterMode,
                roots: config.roots,
            };
            await fs.ensureDir(path.dirname(configFilePath));
            const tempPath = `${configFilePath}.writing-${process.pid}-${Date.now()}`;
            try {
                await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
                await fs.move(tempPath, configFilePath, { overwrite: true });
            } finally {
                await fs.remove(tempPath).catch(() => {});
            }
            return config;
        });
    return writeQueue;
}

function getRootPaths() {
    return (config.roots || []).map((root) => root.path);
}

async function scanDirectory(directoryPath, options = {}) {
    const allowedExtensions = options.extensions || EXTERNAL_MARKDOWN_EXTENSIONS;
    const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : EXTERNAL_SCAN_MAX_DEPTH;
    const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : EXTERNAL_SCAN_MAX_FILES;
    const counter = options._counter || { count: 0, truncated: false };
    const depth = Number.isInteger(options._depth) ? options._depth : 0;

    let directoryEntries = [];
    try {
        directoryEntries = await fs.readdir(directoryPath, { withFileTypes: true });
    } catch (error) {
        if (OFFLINE_MOUNT_ERROR_CODES.has(error?.code) || error?.code === 'ENOENT' || error?.code === 'EACCES') {
            if (depth === 0) {
                return {
                    accessible: false,
                    errorCode: error.code,
                    children: [],
                    truncated: false,
                };
            }
            return { accessible: true, children: [], truncated: false };
        }
        throw error;
    }

    const entries = [];
    for (const entry of directoryEntries) {
        if (counter.count >= maxFiles) {
            counter.truncated = true;
            break;
        }
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const entryPath = path.join(directoryPath, entry.name);
        if (entry.isDirectory()) {
            if (EXTERNAL_IGNORED_DIRS.has(entry.name) || depth >= maxDepth) continue;
            const sub = await scanDirectory(entryPath, {
                extensions: allowedExtensions,
                maxDepth,
                maxFiles,
                _counter: counter,
                _depth: depth + 1,
            });
            if (sub.children.length) {
                entries.push({
                    type: 'directory',
                    name: entry.name,
                    path: entryPath,
                    children: sub.children,
                });
            }
            continue;
        }
        const extension = path.extname(entry.name).toLowerCase();
        if (!entry.isFile() || !allowedExtensions.has(extension)) continue;
        let stat = null;
        try {
            stat = await fs.stat(entryPath);
        } catch (error) {
            if (OFFLINE_MOUNT_ERROR_CODES.has(error?.code)) continue;
            throw error;
        }
        counter.count += 1;
        entries.push({
            type: 'file',
            name: entry.name,
            path: entryPath,
            extension: extension.slice(1),
            size: stat.size,
            modifiedAt: stat.mtimeMs,
        });
    }
    return {
        accessible: true,
        children: entries.sort(compareEntries),
        truncated: counter.truncated,
    };
}

async function scanRootsWithFuse(currentConfig) {
    const list = Array.isArray(currentConfig?.roots) ? currentConfig.roots : [];
    const extensions = extensionsForFilter(currentConfig?.filterMode);
    const offlinePrefixes = new Set();
    const results = new Array(list.length);

    const scanOne = async (root, index) => {
        const prefix = mountPrefixOf(root.path);
        if (prefix && offlinePrefixes.has(prefix)) {
            results[index] = {
                id: `external-${index + 1}`,
                label: root.label || path.basename(root.path) || root.path,
                description: `${root.path} · 远端离线`,
                path: root.path,
                external: true,
                accessible: false,
                offline: true,
                children: [],
            };
            return;
        }
        const scanned = await scanDirectory(root.path, { extensions });
        if (!scanned.accessible && prefix && OFFLINE_MOUNT_ERROR_CODES.has(scanned.errorCode)) {
            offlinePrefixes.add(prefix);
        }
        results[index] = {
            id: `external-${index + 1}`,
            label: root.label || path.basename(root.path) || root.path,
            description: scanned.accessible
                ? (scanned.truncated ? `${root.path} · 已截断前 ${EXTERNAL_SCAN_MAX_FILES} 项` : root.path)
                : `${root.path} · 暂不可达 (${scanned.errorCode || 'OFFLINE'})`,
            path: root.path,
            external: true,
            accessible: scanned.accessible,
            offline: !scanned.accessible,
            children: scanned.children,
        };
    };

    const localJobs = [];
    const remoteGroups = new Map();
    list.forEach((root, index) => {
        const prefix = mountPrefixOf(root.path);
        if (!prefix) {
            localJobs.push(scanOne(root, index));
        } else {
            const group = remoteGroups.get(prefix) || [];
            group.push({ root, index });
            remoteGroups.set(prefix, group);
        }
    });

    const remoteJobs = Array.from(remoteGroups.values()).map(async (items) => {
        for (const item of items) {
            await scanOne(item.root, item.index);
        }
    });

    await Promise.all([...localJobs, ...remoteJobs]);
    return results;
}

function findFirstEntryFile(entries = []) {
    const preferred = ['readme.md', 'readme.markdown', 'index.md'];
    for (const name of preferred) {
        const hit = entries.find((item) => item.type === 'file' && item.name.toLowerCase() === name);
        if (hit) return hit.path;
    }
    const directFile = entries.find((item) => item.type === 'file');
    if (directFile) return directFile.path;
    for (const item of entries) {
        if (item.type === 'directory') {
            const nested = findFirstEntryFile(item.children);
            if (nested) return nested;
        }
    }
    return '';
}

async function addRoot(dirPath) {
    const resolved = path.resolve(String(dirPath || ''));
    if (!path.isAbsolute(resolved)) throw new Error('无效的目录路径。');
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error('目标不是有效目录。');

    const current = await ensureLoaded();
    const exists = current.roots.some((item) => sameOrInside(item.path, resolved) && sameOrInside(resolved, item.path));
    if (!exists) {
        await saveConfig({
            ...current,
            roots: [
                ...current.roots,
                { path: resolved, label: path.basename(resolved) || resolved },
            ],
        });
    }
    const scanned = await scanDirectory(resolved, {
        extensions: extensionsForFilter(current.filterMode),
    });
    const firstFilePath = findFirstEntryFile(scanned.children);
    return { added: !exists, rootPath: resolved, firstFilePath: firstFilePath || null };
}

async function removeRoot(dirPath, options = {}) {
    const resolved = path.resolve(String(dirPath || ''));
    const current = await ensureLoaded();
    const nextRoots = current.roots.filter(
        (item) => !(sameOrInside(item.path, resolved) && sameOrInside(resolved, item.path))
    );
    const activeFilePath = typeof options.activeFilePath === 'string' ? options.activeFilePath.trim() : '';
    if (activeFilePath && path.isAbsolute(activeFilePath) && sameOrInside(activeFilePath, resolved)) {
        grantFileAccess(activeFilePath);
    }
    await saveConfig({ ...current, roots: nextRoots });
    return { removed: nextRoots.length !== current.roots.length, rootPath: resolved };
}

async function clearInvalidRoots() {
    const current = await ensureLoaded();
    const scanned = await scanRootsWithFuse(current);
    const valid = [];
    for (let i = 0; i < current.roots.length; i += 1) {
        if (scanned[i]?.accessible !== false) {
            valid.push(current.roots[i]);
        }
    }
    const removedCount = current.roots.length - valid.length;
    if (removedCount > 0) {
        await saveConfig({ ...current, roots: valid });
    }
    return { removedCount };
}

async function buildExternalLibraryRoots(options = {}) {
    const current = await ensureLoaded();
    if (options?.filterMode) {
        current.filterMode = normalizeFilterMode(options.filterMode);
    }
    return {
        externalRoots: await scanRootsWithFuse(current),
        filterMode: current.filterMode,
    };
}

async function handleCommand(event, payload = {}) {
    const cmd = String(payload.command || '');
    switch (cmd) {
        case 'add-external-root': {
            if (typeof payload.path === 'string' && payload.path.trim()) {
                const added = await addRoot(payload.path);
                const snapshot = await deps.readLibrary?.();
                return { success: true, ...added, ...(snapshot || {}) };
            }
            const owner = deps.ownerOf?.(event);
            const result = await deps.dialog.showOpenDialog(owner, {
                title: '选择要挂载到文坊的本地或远端目录',
                properties: ['openDirectory'],
            });
            if (result.canceled || !result.filePaths?.length) {
                return { success: false, canceled: true };
            }
            const added = await addRoot(result.filePaths[0]);
            const snapshot = await deps.readLibrary?.();
            return { success: true, ...added, ...(snapshot || {}) };
        }
        case 'remove-external-root': {
            if (typeof payload.path === 'string' && payload.path.trim()) {
                const removed = await removeRoot(payload.path, {
                    activeFilePath: payload.activeFilePath,
                });
                const snapshot = await deps.readLibrary?.();
                return { success: true, ...removed, ...(snapshot || {}) };
            }
            return (await deps.readLibrary?.()) || { success: true };
        }
        case 'clear-invalid-roots': {
            const cleared = await clearInvalidRoots();
            const snapshot = await deps.readLibrary?.();
            return { success: true, ...cleared, ...(snapshot || {}) };
        }
        case 'set-filter-mode': {
            const current = await ensureLoaded();
            await saveConfig({
                ...current,
                filterMode: normalizeFilterMode(payload.filterMode),
            });
            return (await deps.readLibrary?.()) || { success: true };
        }
        case 'list':
            return (await deps.readLibrary?.(payload)) || { success: true };
        default:
            if (typeof deps.onExtraCommand === 'function') {
                return deps.onExtraCommand(event, payload);
            }
            throw new Error(`未知目录命令：${cmd}`);
    }
}

function configure(options = {}) {
    configFilePath = options.filePath || null;
    legacyConfigFilePath = options.legacyFilePath || null;
    loadPromise = null;
    config = { roots: [], filterMode: 'markdown' };
    writeQueue = Promise.resolve();
}

function register(ipcMain, nextDeps = {}) {
    deps = nextDeps;
    ipcMain.removeHandler('scriptorium:library');
    ipcMain.handle('scriptorium:library', (event, payload) => handleCommand(event, payload));
}

module.exports = {
    configure,
    register,
    ensureLoaded,
    getRootPaths,
    getFilterMode: () => config.filterMode,
    extensionsForFilter,
    addRoot,
    removeRoot,
    clearInvalidRoots,
    buildExternalLibraryRoots,
    scanDirectory,
    sameOrInside,
    mountPrefixOf,
};
