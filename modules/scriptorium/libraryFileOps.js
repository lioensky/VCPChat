'use strict';

// 文坊左侧文件树安全文件操作层：
// - 严格基于 realpath + libraryRoots 白名单校验与显式根目录保护（包括嵌套在 VDOCX 内的 Boards）；
// - 支持目录展开局部扫描、独占不覆盖新建 Markdown/文件夹、安全同父目录重命名、系统回收站删除、定位以及另存为 .md。
const nativeFs = require('node:fs');
const path = require('path');
const fs = require('fs-extra');
const { isOfflineMountError, formatOfflineMountError } = require('./remotePaths');
const fileTypes = require('./fileTypes');

const INVALID_SEGMENT_PATTERN = /[\\/:*?"<>|]/;
const MARKDOWN_EXT_PATTERN = /\.(md|markdown)$/i;
const LOCAL_SCAN_MAX_DEPTH = 4;
const LOCAL_SCAN_MAX_FILES = 1200;

let deps = {};

function configure(nextDeps = {}) {
    deps = nextDeps || {};
}

function normalizeForCompare(targetPath) {
    const resolved = path.resolve(String(targetPath || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
    if (!left || !right) return false;
    return normalizeForCompare(left) === normalizeForCompare(right);
}

function sameOrInside(targetPath, rootPath) {
    if (!targetPath || !rootPath) return false;
    const t = normalizeForCompare(targetPath);
    const r = normalizeForCompare(rootPath);
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function strictlyInside(targetPath, rootPath) {
    return sameOrInside(targetPath, rootPath) && !samePath(targetPath, rootPath);
}

function getAllRootPaths() {
    const fixed = (deps.fixedRoots?.() || []).map((r) => r?.path).filter(Boolean);
    const external = (deps.externalLibrary?.getRootPaths?.() || []).filter(Boolean);
    return [...fixed, ...external];
}

function getDocumentsRootPath() {
    const fixed = deps.fixedRoots?.() || [];
    return fixed.find((r) => r?.id === 'documents')?.path || '';
}

async function resolveRealpathWithinRoots(targetPath, allowMissingSelf = false) {
    const resolved = path.resolve(String(targetPath || ''));
    const roots = getAllRootPaths();
    const realRoots = await Promise.all(
        roots.map(async (root) => {
            try {
                return await nativeFs.promises.realpath(root);
            } catch {
                return path.resolve(root);
            }
        })
    );
    let realTarget;
    if (allowMissingSelf) {
        const parentReal = await nativeFs.promises.realpath(path.dirname(resolved));
        realTarget = path.join(parentReal, path.basename(resolved));
    } else {
        realTarget = await nativeFs.promises.realpath(resolved);
    }
    if (!realRoots.some((root) => sameOrInside(realTarget, root))) {
        throw new Error('目标路径超出文坊允许操作的目录范围（符号链接越界）。');
    }
    return { resolved, realTarget };
}

async function assertWithinRoots(targetPath, { requireNotRoot = false, allowMissingSelf = false } = {}) {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath.trim())) {
        throw new Error('无效的绝对路径。');
    }
    const resolved = path.resolve(targetPath.trim());
    const roots = getAllRootPaths();
    if (!roots.some((root) => sameOrInside(resolved, root))) {
        throw new Error('仅支持对文坊已纳管目录内的文件或文件夹执行此操作。');
    }
    if (requireNotRoot) {
        if (roots.some((root) => samePath(resolved, root))) {
            throw new Error('不能重命名或删除根目录本身。');
        }
        if (!roots.some((root) => strictlyInside(resolved, root))) {
            throw new Error('不能重命名或删除根目录本身。');
        }
    }
    await resolveRealpathWithinRoots(resolved, allowMissingSelf);
    return resolved;
}

function validateSingleSegmentName(rawName, label = '名称') {
    const trimmed = String(rawName || '').trim();
    if (!trimmed) throw new Error(`${label}不能为空。`);
    if (trimmed === '.' || trimmed === '..') {
        throw new Error(`${label}不能为 . 或 .. 。`);
    }
    if (INVALID_SEGMENT_PATTERN.test(trimmed) || [...trimmed].some((ch) => ch.charCodeAt(0) < 32)) {
        throw new Error(`${label}不能包含控制字符或 \\ / : * ? " < > | 等非法字符。`);
    }
    if (trimmed.length > 200) {
        throw new Error(`${label}过长，请控制在 200 个字符以内。`);
    }
    return trimmed;
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

async function pickDefaultMarkdownPath(parentDir) {
    const now = new Date();
    const stamp = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    const base = `新建笔记-${stamp}`;
    for (let index = 0; index < 100; index += 1) {
        const suffix = index === 0 ? '' : `-${index + 1}`;
        const candidate = path.join(parentDir, `${base}${suffix}.md`);
        if (!await fs.pathExists(candidate)) return candidate;
    }
    throw new Error('无法生成唯一的默认文件名，请手动输入名称。');
}

function isDocumentsBoardsReserved(parentDir, segmentName) {
    const docsRoot = getDocumentsRootPath();
    return Boolean(
        docsRoot
        && samePath(parentDir, docsRoot)
        && segmentName.toLowerCase() === 'boards'
    );
}

async function scanDir({ dirPath, rootKind = 'fixed', rootId = '', filterMode = '' } = {}) {
    let resolved;
    try {
        resolved = await assertWithinRoots(dirPath, { requireNotRoot: false, allowMissingSelf: false });
    } catch (error) {
        if (isOfflineMountError(error)) {
            return {
                success: true,
                accessible: false,
                offline: true,
                errorCode: error.code,
                message: formatOfflineMountError(error, dirPath),
                children: [],
            };
        }
        if (error?.code === 'ENOENT') {
            return {
                success: true,
                accessible: false,
                missing: true,
                errorCode: 'ENOENT',
                message: '目录不存在或已被移除。',
                children: [],
            };
        }
        throw error;
    }

    let stat;
    try {
        stat = await fs.stat(resolved);
    } catch (error) {
        if (isOfflineMountError(error)) {
            return {
                success: true,
                accessible: false,
                offline: true,
                errorCode: error.code,
                message: formatOfflineMountError(error, resolved),
                children: [],
            };
        }
        if (error?.code === 'ENOENT') {
            return {
                success: true,
                accessible: false,
                missing: true,
                errorCode: 'ENOENT',
                message: '目录不存在或已被移除。',
                children: [],
            };
        }
        throw error;
    }
    if (!stat.isDirectory()) {
        throw new Error('目标不是有效文件夹。');
    }

    const externalLibrary = deps.externalLibrary;
    if (!externalLibrary?.scanDirectory) {
        throw new Error('目录扫描组件尚未初始化。');
    }

    let extensions;
    if (rootKind === 'external') {
        await externalLibrary.ensureLoaded?.();
        const mode = filterMode === 'all-docs' || filterMode === 'markdown'
            ? filterMode
            : (externalLibrary.getFilterMode?.() || 'markdown');
        extensions = externalLibrary.extensionsForFilter?.(mode) || deps.fixedExtensions;
    } else {
        extensions = deps.fixedExtensions;
    }

    const scanned = await externalLibrary.scanDirectory(resolved, {
        extensions,
        maxDepth: LOCAL_SCAN_MAX_DEPTH,
        maxFiles: LOCAL_SCAN_MAX_FILES,
    });

    if (!scanned.accessible) {
        return {
            success: true,
            accessible: false,
            offline: isOfflineMountError({ code: scanned.errorCode }),
            missing: scanned.errorCode === 'ENOENT',
            errorCode: scanned.errorCode,
            children: [],
        };
    }

    let children = scanned.children || [];
    if (rootKind === 'fixed' && rootId === 'documents') {
        const docsRoot = getDocumentsRootPath();
        if (docsRoot && samePath(resolved, docsRoot)) {
            children = children.filter(
                (entry) => !(entry.type === 'directory' && entry.name.toLowerCase() === 'boards')
            );
        }
    }

    return {
        success: true,
        accessible: true,
        truncated: Boolean(scanned.truncated),
        children,
    };
}

async function createFile({ parentDir, fileName = '', filterMode = '' } = {}) {
    const resolvedParent = await assertWithinRoots(parentDir, { requireNotRoot: false, allowMissingSelf: false });
    const parentStat = await fs.stat(resolvedParent).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
        throw new Error('目标父文件夹不存在。');
    }

    const isInExternal = (deps.externalLibrary?.getRootPaths?.() || []).some((root) => sameOrInside(resolvedParent, root));
    let scope = 'compact';
    if (isInExternal) {
        await deps.externalLibrary?.ensureLoaded?.();
        const mode = filterMode === 'all-docs' || filterMode === 'markdown'
            ? filterMode
            : (deps.externalLibrary?.getFilterMode?.() || 'markdown');
        scope = mode === 'all-docs' ? 'extended' : 'compact';
    }

    let targetPath;
    const raw = String(fileName || '').trim();
    if (!raw) {
        targetPath = await pickDefaultMarkdownPath(resolvedParent);
    } else {
        const safeSegment = validateSingleSegmentName(raw, '文件名');
        const check = fileTypes.validateCreatableFileName(safeSegment, scope);
        if (!check.ok) {
            throw new Error(check.error);
        }
        targetPath = path.join(resolvedParent, check.name);
    }

    if (await fs.pathExists(targetPath)) {
        throw new Error(`文件「${path.basename(targetPath)}」已存在，请换个名称。`);
    }

    const baseName = path.basename(targetPath);
    const isMarkdown = MARKDOWN_EXT_PATTERN.test(baseName);
    const title = baseName.replace(MARKDOWN_EXT_PATTERN, '');
    const initialBody = isMarkdown ? `# ${title}\n\n` : '';
    try {
        const handle = await nativeFs.promises.open(targetPath, 'wx');
        try {
            await handle.writeFile(initialBody, 'utf8');
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (error?.code === 'EEXIST') {
            throw new Error(`文件「${path.basename(targetPath)}」已存在，请换个名称。`);
        }
        if (isOfflineMountError(error)) {
            throw new Error(formatOfflineMountError(error, targetPath));
        }
        if (error?.code === 'EACCES' || error?.code === 'EROFS') {
            throw new Error('没有写入权限，无法在此目录新建文件。');
        }
        throw error;
    }

    deps.fileAccess?.grant?.(targetPath);
    return {
        success: true,
        filePath: targetPath,
        parentDir: resolvedParent,
        name: path.basename(targetPath),
    };
}

async function createDir({ parentDir, dirName } = {}) {
    const resolvedParent = await assertWithinRoots(parentDir, { requireNotRoot: false, allowMissingSelf: false });
    const parentStat = await fs.stat(resolvedParent).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
        throw new Error('目标父文件夹不存在。');
    }
    const safeSegment = validateSingleSegmentName(dirName, '文件夹名称');
    if (isDocumentsBoardsReserved(resolvedParent, safeSegment)) {
        throw new Error('“Boards” 为「用户白板」保留目录，请在「用户白板」中新建或更换名称。');
    }

    const targetPath = path.join(resolvedParent, safeSegment);
    if (await fs.pathExists(targetPath)) {
        throw new Error(`名称「${safeSegment}」已存在。`);
    }

    try {
        await nativeFs.promises.mkdir(targetPath);
    } catch (error) {
        if (error?.code === 'EEXIST') {
            throw new Error(`名称「${safeSegment}」已存在。`);
        }
        if (isOfflineMountError(error)) {
            throw new Error(formatOfflineMountError(error, targetPath));
        }
        if (error?.code === 'EACCES' || error?.code === 'EROFS') {
            throw new Error('没有写入权限，无法在此目录新建文件夹。');
        }
        throw error;
    }

    return {
        success: true,
        dirPath: targetPath,
        parentDir: resolvedParent,
        name: safeSegment,
    };
}

async function renameItem({ oldPath, newName } = {}) {
    const resolvedOld = await assertWithinRoots(oldPath, { requireNotRoot: true, allowMissingSelf: false });
    const stat = await fs.stat(resolvedOld).catch((error) => {
        if (isOfflineMountError(error)) throw new Error(formatOfflineMountError(error, resolvedOld));
        return null;
    });
    if (!stat) throw new Error('找不到要重命名的文件或文件夹。');

    const isDirectory = stat.isDirectory();
    const safeSegment = validateSingleSegmentName(newName, isDirectory ? '文件夹名称' : '文件名');
    const parentDir = path.dirname(resolvedOld);
    if (isDirectory && isDocumentsBoardsReserved(parentDir, safeSegment)) {
        throw new Error('“Boards” 为「用户白板」保留目录，不能使用该名称。');
    }

    const newPath = path.join(parentDir, safeSegment);
    if (resolvedOld === newPath) {
        return {
            success: true,
            unchanged: true,
            oldPath: resolvedOld,
            newPath,
            parentDir,
            name: safeSegment,
            isDirectory,
        };
    }

    const caseOnlyRename = samePath(resolvedOld, newPath);
    if (!caseOnlyRename && await fs.pathExists(newPath)) {
        throw new Error(`目标名称「${safeSegment}」已存在，不能覆盖。`);
    }

    try {
        await nativeFs.promises.rename(resolvedOld, newPath);
    } catch (error) {
        if (isOfflineMountError(error)) {
            throw new Error(formatOfflineMountError(error, resolvedOld));
        }
        if (error?.code === 'EACCES' || error?.code === 'EROFS') {
            throw new Error('没有权限重命名此项目。');
        }
        throw error;
    }

    if (isDirectory) {
        deps.fileAccess?.revokePrefix?.(resolvedOld);
    } else {
        deps.fileAccess?.revoke?.(resolvedOld);
        deps.fileAccess?.grant?.(newPath);
    }
    await deps.updateRecentAfterRename?.(resolvedOld, newPath, isDirectory);

    let hiddenByFilter = false;
    const isInExternal = (deps.externalLibrary?.getRootPaths?.() || []).some((root) => strictlyInside(newPath, root));
    if (!isDirectory) {
        const ext = path.extname(safeSegment).toLowerCase();
        if (isInExternal) {
            await deps.externalLibrary?.ensureLoaded?.();
            const mode = deps.externalLibrary?.getFilterMode?.() || 'markdown';
            const allowed = deps.externalLibrary?.extensionsForFilter?.(mode) || deps.fixedExtensions;
            if (!ext || (allowed && !allowed.has(ext))) {
                hiddenByFilter = true;
            }
        } else if (deps.fixedExtensions) {
            if (!ext || !deps.fixedExtensions.has(ext)) {
                hiddenByFilter = true;
            }
        }
    }

    return {
        success: true,
        oldPath: resolvedOld,
        newPath,
        parentDir,
        name: safeSegment,
        isDirectory,
        hiddenByFilter,
    };
}

async function trashItem({ targetPath } = {}) {
    const resolvedTarget = await assertWithinRoots(targetPath, { requireNotRoot: true, allowMissingSelf: false });
    const stat = await fs.stat(resolvedTarget).catch((error) => {
        if (isOfflineMountError(error)) throw new Error(formatOfflineMountError(error, resolvedTarget));
        return null;
    });
    if (!stat) throw new Error('找不到要移至回收站的项目。');

    const isDirectory = stat.isDirectory();
    try {
        await deps.shell.trashItem(resolvedTarget);
    } catch (error) {
        throw new Error(`未能移至系统回收站（${error?.message || error}）。若为远端挂载目录，请在文件管理器中处理。`);
    }

    if (isDirectory) {
        deps.fileAccess?.revokePrefix?.(resolvedTarget);
    } else {
        deps.fileAccess?.revoke?.(resolvedTarget);
    }
    await deps.removeRecentByPrefix?.(resolvedTarget);

    return {
        success: true,
        trashedPath: resolvedTarget,
        parentDir: path.dirname(resolvedTarget),
        isDirectory,
    };
}

async function revealItem({ targetPath } = {}) {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath.trim())) {
        throw new Error('无效的路径。');
    }
    const resolved = path.resolve(targetPath.trim());
    const allowed = await deps.fileAccess?.allowed?.(resolved);
    const inRoots = getAllRootPaths().some((root) => sameOrInside(resolved, root));
    if (!allowed && !inRoots) {
        throw new Error('该路径不在文坊允许访问范围内。');
    }
    deps.shell.showItemInFolder(resolved);
    return { success: true };
}

async function handleCommand(event, payload = {}) {
    const cmd = String(payload.command || '');
    switch (cmd) {
        case 'scan-dir':
            return scanDir(payload);
        case 'create-file':
            return createFile(payload);
        case 'create-dir':
            return createDir(payload);
        case 'rename-item':
            return renameItem(payload);
        case 'trash-item':
            return trashItem(payload);
        case 'reveal-item':
            return revealItem(payload);
        default:
            throw new Error(`未知目录文件命令：${cmd}`);
    }
}

module.exports = {
    configure,
    handleCommand,
    scanDir,
    createFile,
    createDir,
    renameItem,
    trashItem,
    revealItem,
    validateSingleSegmentName,
    samePath,
    sameOrInside,
    strictlyInside,
};
