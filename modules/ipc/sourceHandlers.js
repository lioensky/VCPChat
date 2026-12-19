// modules/ipc/sourceHandlers.js
// ProjectForge「源码」侧栏的主进程桥。
// - 与 Git 侧栏同样的访问控制：按调用页面 URL 校验，仅施工图页面可用；
//   渲染进程只传 workspaceId 与工作区相对路径，根目录由 workspaceService 解析，且必须是已启用的工作区。
// - 工作区列表复用 git:list-workspaces。
'use strict';

const { ipcMain: defaultIpcMain } = require('electron');
// main.js 传入经 sidePaneIpcPolicy 包装过的 ipcMain（先查调用方窗口）；不传就用 Electron 的
let ipcMain = defaultIpcMain;
const sourceService = require('../services/sourceService');
// 和 Git 侧栏共用同一个守卫：只认应用页面的真实顶层窗口，子 frame 或 webview 自报的 URL 不算
const { isAllowedSender } = require('./gitHandlers');

const fs = require('fs');
const path = require('path');
const fileManager = require('../fileManager');

const CHANNELS = [
    'source:list-files',
    'source:read-file',
    'source:write-file',
    'source:check',
    'source:send-to-chat',
    'source:chat-handoff-ack',
];

const HANDOFF_TIMEOUT_MS = 6000;
const MAX_HANDOFF_ITEMS = 50;
const ALLOWED_KINDS = new Set(['file-live-ref', 'code-selection', 'diagnostic-context', 'diff-hunk']);

let workspaceServiceRef = null;
let getMainWindowRef = () => null;
const pendingHandoffs = new Map();
let handoffSeq = 0;

function resolveWorkspaceRecord(workspaceId) {
    if (!workspaceServiceRef) throw new Error('工作区服务未初始化。');
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('请先选择工作区。');
    const ws = workspaceServiceRef.list().find(item => item.id === workspaceId);
    if (!ws) throw new Error('工作区不存在，可能已被移除。');
    if (!ws.enabled) throw new Error(`工作区 "${ws.alias}" 已停用。`);
    return ws;
}

function resolveWorkspaceRoot(workspaceId) {
    return resolveWorkspaceRecord(workspaceId).path;
}

function clearPendingHandoffs(reason = '源码投递中继已重置。') {
    for (const entry of pendingHandoffs.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, code: 'RESET', error: reason });
    }
    pendingHandoffs.clear();
}

async function prepareAndRelayToChat(payload = {}) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('无效的投递载荷。');
    }
    const kind = ALLOWED_KINDS.has(payload.kind) ? payload.kind : null;
    if (!kind) throw new Error('不支持的代码上下文投递类型。');

    const target = payload.target === 'side-chat' ? 'side-chat' : 'main';
    const focusComposer = payload.focusComposer === true;
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    if (rawItems.length === 0) throw new Error('没有可发送的文件或代码片段。');
    if (rawItems.length > MAX_HANDOFF_ITEMS) throw new Error(`单次最多投递 ${MAX_HANDOFF_ITEMS} 项。`);

    const detachedDiffHunk = kind === 'diff-hunk' && (!payload.workspaceId || typeof payload.workspaceId !== 'string');
    const ws = detachedDiffHunk ? null : resolveWorkspaceRecord(payload.workspaceId);
    const customAlias = typeof payload.workspaceAlias === 'string' ? payload.workspaceAlias.trim().slice(0, 120) : '';
    const effectiveAlias = (kind === 'diff-hunk' && customAlias) ? customAlias : (ws ? ws.alias : (customAlias || 'ProjectForge'));
    const resolvedItems = [];
    const oversizeCandidates = [];

    for (const raw of rawItems) {
        if (!raw || typeof raw.relPath !== 'string' || !raw.relPath.trim() || raw.relPath.includes('\0')) {
            throw new Error('投递条目缺少有效的工作区相对路径。');
        }
        const safeTarget = detachedDiffHunk
            ? (() => {
                const clean = raw.relPath.replace(/\\/g, '/').replace(/^\/+/, '').slice(0, 512);
                if (!clean || clean.split('/').some(seg => seg === '..')) {
                    throw new Error(`无效的快照相对路径: ${raw.relPath}`);
                }
                return { rel: clean, abs: '' };
            })()
            : sourceService.resolveWorkspacePath(ws.path, raw.relPath);
        const allowOversize = raw.allowOversize === true || payload.allowOversize === true;

        if (kind === 'file-live-ref') {
            let stat;
            try {
                stat = await fs.promises.lstat(safeTarget.abs);
            } catch (err) {
                if (err?.code === 'ENOENT') throw new Error(`文件不存在（可能已被移动或删除）: ${safeTarget.rel}`);
                throw err;
            }
            if (stat.isSymbolicLink()) throw new Error(`不支持将符号链接作为源文件发送: ${safeTarget.rel}`);
            if (!stat.isFile()) throw new Error(`仅支持发送普通文件: ${safeTarget.rel}`);

            // 在主进程前置预检 >1MB 文本体积：防止内嵌 WebContentsView 遮挡底层 main.html 的勾选确认弹窗导致死锁
            const isManagedMedia = fileManager.isManagedMediaOrOfficeFile(safeTarget.abs);
            if (!isManagedMedia && !allowOversize && stat.size > fileManager.WORKSPACE_LIVE_MAX_BYTES) {
                oversizeCandidates.push({
                    path: safeTarget.abs,
                    relPath: safeTarget.rel,
                    name: path.basename(safeTarget.abs),
                    size: stat.size,
                    hardCapExceeded: stat.size > fileManager.MAX_OVERSIZE_LIVE_BYTES,
                    linkMode: 'source',
                });
                continue;
            }
        }

        resolvedItems.push({
            relPath: safeTarget.rel,
            absPath: safeTarget.abs,
            name: path.basename(safeTarget.abs),
            startLine: Number.isInteger(raw.startLine) ? raw.startLine : null,
            endLine: Number.isInteger(raw.endLine) ? raw.endLine : null,
            language: typeof raw.language === 'string' ? raw.language : '',
            snippetText: typeof raw.snippetText === 'string' ? raw.snippetText : '',
            bufferState: typeof raw.bufferState === 'string' ? raw.bufferState : 'clean',
            diagnostic: raw.diagnostic && typeof raw.diagnostic === 'object' ? raw.diagnostic : null,
            allowOversize,
        });
    }

    if (oversizeCandidates.length > 0) {
        return {
            status: 'needs_oversize_confirm',
            oversizeCandidates,
            readyRelPaths: resolvedItems.map(item => item.relPath),
            workspaceId: ws.id,
            workspaceAlias: ws.alias,
        };
    }

    const mainWin = typeof getMainWindowRef === 'function' ? getMainWindowRef() : null;
    if (!mainWin || mainWin.isDestroyed?.() || !mainWin.webContents || mainWin.webContents.isDestroyed?.()) {
        throw new Error('主聊天窗口当前不可用。');
    }

    const requestId = `src-handoff-${Date.now()}-${++handoffSeq}`;
    const envelope = {
        requestId,
        kind,
        target,
        focusComposer,
        workspaceId: ws ? ws.id : '',
        workspaceAlias: effectiveAlias,
        items: resolvedItems,
    };

    const ackPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
            pendingHandoffs.delete(requestId);
            resolve({ ok: false, code: 'TIMEOUT', error: '主窗口接收超时，请确认主聊天界面响应正常后重试。' });
        }, HANDOFF_TIMEOUT_MS);
        pendingHandoffs.set(requestId, { resolve, timer });
    });

    try {
        mainWin.webContents.send('source:chat-handoff', envelope);
    } catch (error) {
        const entry = pendingHandoffs.get(requestId);
        if (entry) {
            clearTimeout(entry.timer);
            pendingHandoffs.delete(requestId);
        }
        throw new Error(`向主聊天窗口投递失败：${error.message}`);
    }

    const ack = await ackPromise;
    if (ack?.ok && focusComposer) {
        try {
            if (mainWin.isMinimized?.()) mainWin.restore?.();
            mainWin.focus?.();
            mainWin.webContents?.focus?.();
        } catch { /* ignore focus errors */ }
    }
    return ack;
}

function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
        if (!isAllowedSender(event)) {
            return { success: false, error: '当前窗口无权调用源码接口。' };
        }
        try {
            return { success: true, data: await fn(...args) };
        } catch (error) {
            return {
                success: false,
                error: error?.message || String(error),
                code: typeof error?.code === 'string' ? error.code : null,
            };
        }
    });
}

function initialize({ workspaceService = null, getMainWindow = null, ipcMain: injectedIpcMain = null } = {}) {
    ipcMain = injectedIpcMain || defaultIpcMain;
    workspaceServiceRef = workspaceService;
    getMainWindowRef = typeof getMainWindow === 'function' ? getMainWindow : () => null;
    clearPendingHandoffs();
    CHANNELS.forEach(channel => ipcMain.removeHandler(channel));

    handle('source:list-files', workspaceId => sourceService.listFiles(resolveWorkspaceRoot(workspaceId)));

    handle('source:read-file', (workspaceId, relPath) => sourceService.readFile(
        resolveWorkspaceRoot(workspaceId),
        typeof relPath === 'string' ? relPath : '',
    ));

    handle('source:write-file', (workspaceId, relPath, payload = {}) => {
        const p = payload && typeof payload === 'object' ? payload : {};
        return sourceService.writeFile(resolveWorkspaceRoot(workspaceId), typeof relPath === 'string' ? relPath : '', {
            content: p.content,
            expectedHash: typeof p.expectedHash === 'string' ? p.expectedHash : null,
            eol: p.eol === '\r\n' ? '\r\n' : (p.eol === '\n' ? '\n' : null),
            force: p.force === true,
        });
    });

    // 纯文本检查，不触碰磁盘；路径只用于判断语言
    handle('source:check', (relPath, text) => sourceService.checkSyntax(
        typeof relPath === 'string' ? relPath : '',
        typeof text === 'string' ? text : '',
    ));

    handle('source:send-to-chat', payload => prepareAndRelayToChat(payload));

    handle('source:chat-handoff-ack', (requestId, result) => {
        const entry = pendingHandoffs.get(requestId);
        if (!entry) return { settled: false };
        clearTimeout(entry.timer);
        pendingHandoffs.delete(requestId);
        entry.resolve(result && typeof result === 'object' ? result : { ok: true });
        return { settled: true };
    });
}

module.exports = { initialize, CHANNELS, _test: { prepareAndRelayToChat } };