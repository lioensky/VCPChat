// modules/services/attachmentEditSessionManager.js
// 主进程附件编辑会话管理器：
// 1. 实时引用直改原磁盘文件 vs 另存为独立快照副本（CoW）；
// 2. Hash 附件写时复制（CoW）独立工作副本，保存后经 storeFile 生成新 Hash 并刷新 extractedText/imageFrames；
// 3. 支持单点写回与全库 CAS 级联重绑（oldHash -> newHash）；
// 4. Windows 可执行脚本全谱系防误执行，PDF/Office 锁文件过滤与 EBUSY 退避读取。
'use strict';

const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');
const fileManager = require('../fileManager');
const referenceIndex = require('./attachmentReferenceIndex');

// 跨平台双击/Shell 打开存在直接执行风险的文本脚本扩展名（必须走安全文本编辑器打开）。
const TEXT_SCRIPT_FORCE_EDITOR_EXTENSIONS = new Set([
    '.py', '.pyw', '.bat', '.cmd', '.ps1', '.psm1', '.psd1',
    '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.reg',
    '.sh', '.bash', '.zsh', '.command',
]);

// 严禁通过系统关联直接触发执行的纯二进制可执行扩展名。
const BLOCKED_BINARY_EXECUTABLE_EXTENSIONS = new Set([
    '.exe', '.com', '.msi', '.msp', '.scr', '.pif', '.lnk', '.cpl',
]);

const MAX_ACTIVE_SESSIONS = 8;
const SESSION_IDLE_TTL_MS = 15 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 350;
const DEFAULT_TMP_EDIT_FOLDER = 'vcpchat-attachment-edits';
const READ_RETRY_DELAYS_MS = [150, 300, 600, 900];

function toLocalFilePath(fileUrlOrPath) {
    if (typeof fileUrlOrPath !== 'string' || !fileUrlOrPath.trim()) return '';
    const trimmed = fileUrlOrPath.trim();
    if (/^file:\/\//i.test(trimmed)) {
        try {
            return fileURLToPath(trimmed);
        } catch {
            let cleaned = decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
            if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleaned)) {
                cleaned = cleaned.slice(1);
            }
            return cleaned;
        }
    }
    return trimmed;
}

function sanitizeWorkingFileName(rawName, fallbackExt = '.txt') {
    const rawBase = path.basename(String(rawName || 'attachment'));
    let cleaned = '';
    for (let i = 0; i < rawBase.length; i += 1) {
        const code = rawBase.charCodeAt(i);
        const ch = rawBase[i];
        cleaned += (code <= 31 || '<>:"/\\|?*'.includes(ch)) ? '_' : ch;
    }
    const base = cleaned.trim();
    if (!base || base === '.' || base === '..') return `attachment${fallbackExt}`;
    return base;
}

function isTransientEditorLockFile(fileName) {
    if (!fileName || typeof fileName !== 'string') return true;
    const lower = fileName.toLowerCase();
    return lower.startsWith('~$')
        || lower.startsWith('.~')
        || lower.endsWith('.tmp')
        || lower.endsWith('.temp')
        || lower.endsWith('.part')
        || lower.endsWith('.crdownload')
        || lower.endsWith('.swp')
        || lower.endsWith('.swo')
        || lower.endsWith('~');
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function readFileBufferWithRetry(filePath) {
    let lastError = null;
    for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
            return await fs.readFile(filePath);
        } catch (error) {
            lastError = error;
            const retryable = error && ['EBUSY', 'EPERM', 'EACCES', 'ENOENT'].includes(error.code);
            if (!retryable || attempt >= READ_RETRY_DELAYS_MS.length) {
                throw error;
            }
            await sleep(READ_RETRY_DELAYS_MS[attempt]);
        }
    }
    throw lastError;
}

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function defaultOpenFileSafely(filePath, { shellModule = null, platform = process.platform, spawnFn = spawn } = {}) {
    const ext = path.extname(filePath).toLowerCase();
    if (BLOCKED_BINARY_EXECUTABLE_EXTENSIONS.has(ext)) {
        return Promise.resolve({
            success: false,
            blocked: true,
            error: `出于安全考虑，禁止直接运行可执行文件 (${ext})`,
        });
    }

    if (platform === 'win32' && TEXT_SCRIPT_FORCE_EDITOR_EXTENSIONS.has(ext)) {
        try {
            const child = spawnFn('notepad.exe', [filePath], {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
            });
            child?.unref?.();
            return Promise.resolve({ success: true, opener: 'notepad' });
        } catch (error) {
            return Promise.resolve({ success: false, error: `无法用记事本打开脚本文件: ${error.message}` });
        }
    }

    if (platform === 'darwin' && TEXT_SCRIPT_FORCE_EDITOR_EXTENSIONS.has(ext)) {
        try {
            const child = spawnFn('open', ['-t', filePath], {
                detached: true,
                stdio: 'ignore',
            });
            child?.unref?.();
            return Promise.resolve({ success: true, opener: 'open-text' });
        } catch (error) {
            return Promise.resolve({ success: false, error: `无法用文本编辑器打开脚本文件: ${error.message}` });
        }
    }

    if (shellModule && typeof shellModule.openPath === 'function') {
        return shellModule.openPath(filePath).then(errMsg => {
            if (errMsg) return { success: false, error: errMsg };
            return { success: true, opener: 'shell.openPath' };
        }).catch(error => ({ success: false, error: error.message }));
    }

    if (shellModule && typeof shellModule.openExternal === 'function') {
        const externalUrl = /^file:\/\//i.test(filePath) ? filePath : pathToFileURL(path.resolve(filePath)).href;
        return shellModule.openExternal(externalUrl).then(() => ({
            success: true,
            opener: 'shell.openExternal',
        })).catch(error => ({ success: false, error: error.message }));
    }

    return Promise.resolve({ success: false, error: '当前环境无可用文件打开器' });
}

class AttachmentEditSessionManager {
    constructor({
        userDataDir,
        appDataDir = null,
        agentDir = null,
        groupDir = null,
        editRootDir = null,
        historyMutationQueue = null,
        topicAdmission = null,
        shell = null,
        openFileHandler = null,
        onCommitted = null,
        debounceMs = WATCH_DEBOUNCE_MS,
        idleTtlMs = SESSION_IDLE_TTL_MS,
        autoSweepStale = true,
    } = {}) {
        this.userDataDir = userDataDir;
        this.appDataDir = appDataDir || (userDataDir ? path.dirname(userDataDir) : null);
        this.agentDir = agentDir || (this.appDataDir ? path.join(this.appDataDir, 'Agents') : null);
        this.groupDir = groupDir || (this.appDataDir ? path.join(this.appDataDir, 'AgentGroups') : null);
        this.historyMutationQueue = historyMutationQueue;
        this.topicAdmission = topicAdmission;
        this.shell = shell;
        this.openFileHandler = openFileHandler;
        this.onCommitted = onCommitted;
        this.debounceMs = Number.isFinite(debounceMs) ? debounceMs : WATCH_DEBOUNCE_MS;
        this.idleTtlMs = Number.isFinite(idleTtlMs) ? idleTtlMs : SESSION_IDLE_TTL_MS;
        this.sessions = new Map();
        this.sessionsByTargetKey = new Map();
        // 默认放入系统临时目录（Linux/macOS 追加 uid 隔离防多用户 /tmp 权限冲突），绝不污染 AppData/UserData 目录结构
        const uidSuffix = (process.platform !== 'win32' && typeof process.getuid === 'function')
            ? `-${process.getuid()}`
            : '';
        this.editRootDir = editRootDir || path.join(os.tmpdir(), `${DEFAULT_TMP_EDIT_FOLDER}${uidSuffix}`);
        if (autoSweepStale) {
            this.sweepStaleEditArtifacts().catch(() => {});
        }
    }

    async sweepStaleEditArtifacts() {
        const myPidPrefix = `p${process.pid}_`;
        // 1. 清扫临时根目录下已退出旧进程遗留的孤儿会话目录
        if (this.editRootDir && await fs.pathExists(this.editRootDir)) {
            const entries = await fs.readdir(this.editRootDir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                if (entry.name.startsWith(myPidPrefix)) continue;
                await fs.remove(path.join(this.editRootDir, entry.name)).catch(() => {});
            }
        }
        // 2. 温和清理早期版本遗留在 UserData/attachment_edits 的目录，保持 UserData 整洁
        if (this.userDataDir) {
            const legacyDir = path.join(this.userDataDir, 'attachment_edits');
            if (path.resolve(legacyDir) !== path.resolve(this.editRootDir || '') && await fs.pathExists(legacyDir)) {
                await fs.remove(legacyDir).catch(() => {});
            }
        }
    }

    async inspectAttachmentState(attachment = {}) {
        const fm = attachment?._fileManagerData && typeof attachment._fileManagerData === 'object'
            ? attachment._fileManagerData
            : {};
        const isLive = attachment?.isLiveReference === true || fm.isLiveReference === true;
        const declaredHash = isLive ? '' : referenceIndex.extractHashFromAttachment(attachment);
        const rawSource = isLive
            ? (fm.sourcePath || attachment?.sourcePath || fm.internalPath || attachment?.internalPath || attachment?.src || '')
            : (fm.internalPath || attachment?.internalPath || attachment?.src || '');
        const resolvedLive = isLive && typeof fileManager.resolveLiveReferencePath === 'function'
            ? await fileManager.resolveLiveReferencePath({ ...attachment, ...fm, isLiveReference: true })
            : null;
        const resolvedPath = isLive
            ? (resolvedLive || toLocalFilePath(rawSource))
            : toLocalFilePath(rawSource);

        let exists = false;
        let size = 0;
        let actualSha256 = '';
        if (resolvedPath && await fs.pathExists(resolvedPath)) {
            try {
                const stat = await fs.stat(resolvedPath);
                if (stat.isFile()) {
                    exists = true;
                    size = stat.size;
                    if (!isLive && declaredHash && stat.size <= 64 * 1024 * 1024) {
                        const buf = await fs.readFile(resolvedPath);
                        actualSha256 = sha256Hex(buf);
                    }
                }
            } catch {
                exists = false;
            }
        }

        const ext = path.extname(resolvedPath || attachment?.name || '').toLowerCase();
        return {
            isLiveReference: isLive,
            resolvedPath,
            exists,
            size,
            declaredHash,
            actualSha256,
            driftedFromHash: Boolean(!isLive && declaredHash && actualSha256 && actualSha256 !== declaredHash),
            hasFallbackText: Boolean(fm.extractedText || attachment?.extractedText),
            isScriptSafeEditor: TEXT_SCRIPT_FORCE_EDITOR_EXTENSIONS.has(ext),
            isBlockedExecutable: BLOCKED_BINARY_EXECUTABLE_EXTENSIONS.has(ext),
        };
    }

    async queryReferencesAndState(payload = {}) {
        const attachment = payload.attachment || {};
        const state = await this.inspectAttachmentState(attachment);
        const refs = await referenceIndex.queryAttachmentReferences({
            userDataDir: this.userDataDir,
            appDataDir: this.appDataDir,
            agentDir: this.agentDir,
            groupDir: this.groupDir,
            topicAdmission: this.topicAdmission,
            hash: state.isLiveReference ? '' : state.declaredHash,
            sourcePath: state.isLiveReference ? state.resolvedPath : '',
            currentScope: payload.currentScope || null,
            maxSamples: payload.maxSamples || 20,
            preferFilesystemScan: payload.preferFilesystemScan === true,
            waitForFullSync: payload.waitForFullSync !== false,
        });
        return {
            success: true,
            state,
            references: refs,
        };
    }

    _buildTargetKey(target = {}, mode = 'cow-single') {
        const kind = target.targetKind || 'message';
        const scope = target.scope || {};
        const identity = target.clientEditUid
            || target.attachmentId
            || target.messageId
            || target.src
            || String(target.attachmentIndex ?? '');
        return `${mode}::${kind}::${scope.itemType || 'agent'}::${scope.itemId || ''}::${scope.topicId || ''}::${target.messageId || ''}::${identity}`;
    }

    _evictOldestIfNeeded() {
        while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
            let oldestId = null;
            let oldestAt = Infinity;
            for (const [id, session] of this.sessions.entries()) {
                if (session.lastActivityAt < oldestAt) {
                    oldestAt = session.lastActivityAt;
                    oldestId = id;
                }
            }
            if (!oldestId) break;
            this.closeSession(oldestId).catch(() => {});
        }
    }

    _touchSession(session) {
        session.lastActivityAt = Date.now();
        if (session.idleTimer) clearTimeout(session.idleTimer);
        if (this.idleTtlMs > 0) {
            session.idleTimer = setTimeout(() => {
                this.closeSession(session.id).catch(() => {});
            }, this.idleTtlMs);
            session.idleTimer.unref?.();
        }
    }

    async _openPath(filePath) {
        if (typeof this.openFileHandler === 'function') {
            return await this.openFileHandler(filePath);
        }
        return await defaultOpenFileSafely(filePath, { shellModule: this.shell });
    }

    async openAttachmentForEdit({
        attachment = {},
        mode = 'cow-single', // 'live-direct' | 'cow-single' | 'cow-cascade'
        target = {},
        activeTopics = [],
    } = {}) {
        const state = await this.inspectAttachmentState(attachment);
        if (state.isBlockedExecutable) {
            return { success: false, blocked: true, error: '出于安全考虑，禁止直接运行可执行文件。' };
        }

        const fm = attachment?._fileManagerData && typeof attachment._fileManagerData === 'object'
            ? attachment._fileManagerData
            : {};
        const originalName = attachment?.name || fm.name || path.basename(state.resolvedPath || 'attachment.txt');
        const mimeType = attachment?.type || fm.type || 'application/octet-stream';

        // 分支 1：实时引用直接编辑原磁盘文件
        if (mode === 'live-direct') {
            if (!state.exists || !state.resolvedPath) {
                return {
                    success: false,
                    code: 'LIVE_SOURCE_MISSING',
                    error: '磁盘原文件未找到，可选择基于当前历史快照另存为独立副本编辑。',
                };
            }
            const openRes = await this._openPath(state.resolvedPath);
            if (!openRes?.success) {
                return { success: false, error: openRes?.error || '打开原文件失败' };
            }
            return {
                success: true,
                mode: 'live-direct',
                openedPath: state.resolvedPath,
                opener: openRes.opener,
            };
        }

        // 分支 2：CoW 编辑（cow-single / cow-cascade，以及实时引用转为独立快照）
        const targetKey = this._buildTargetKey(target, mode);
        const existingId = this.sessionsByTargetKey.get(targetKey);
        if (existingId && this.sessions.has(existingId)) {
            const existing = this.sessions.get(existingId);
            if (await fs.pathExists(existing.workFilePath)) {
                existing.activeTopics = Array.isArray(activeTopics) ? activeTopics : existing.activeTopics;
                this._touchSession(existing);
                const reopenRes = await this._openPath(existing.workFilePath);
                return {
                    success: Boolean(reopenRes?.success),
                    reused: true,
                    sessionId: existing.id,
                    mode: existing.mode,
                    workFilePath: existing.workFilePath,
                    error: reopenRes?.error,
                };
            }
            await this.closeSession(existingId);
        }

        let initialBuffer = null;
        if (state.exists && state.resolvedPath) {
            initialBuffer = await readFileBufferWithRetry(state.resolvedPath);
        } else if (state.hasFallbackText) {
            initialBuffer = Buffer.from(String(fm.extractedText || attachment?.extractedText || ''), 'utf8');
        } else {
            return {
                success: false,
                code: 'SOURCE_NOT_FOUND',
                error: '源文件不存在且无历史文本快照，无法打开编辑。',
            };
        }

        this._evictOldestIfNeeded();

        const sessionId = `p${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const sessionDir = path.join(this.editRootDir, sessionId);
        const safeName = sanitizeWorkingFileName(originalName, path.extname(state.resolvedPath || '') || '.txt');
        const workFilePath = path.join(sessionDir, safeName);
        if (process.platform !== 'win32') {
            await fs.ensureDir(this.editRootDir, { mode: 0o700 });
            await fs.ensureDir(sessionDir, { mode: 0o700 });
            await fs.writeFile(workFilePath, initialBuffer, { mode: 0o600 });
        } else {
            await fs.ensureDir(sessionDir);
            await fs.writeFile(workFilePath, initialBuffer);
        }

        const initialContentHash = sha256Hex(initialBuffer);
        const tracking = {
            clientEditUid: target.clientEditUid || fm._clientEditUid || attachment?._clientEditUid || null,
            attachmentId: target.attachmentId || fm.id || attachment?.id || null,
            src: target.src || state.resolvedPath || attachment?.src || '',
            hash: state.isLiveReference ? '' : (state.declaredHash || initialContentHash),
        };
        const session = {
            id: sessionId,
            targetKey,
            mode,
            sessionDir,
            workFilePath,
            workFileName: safeName,
            originalName,
            mimeType,
            target,
            tracking,
            activeTopics: Array.isArray(activeTopics) ? activeTopics : [],
            // 用于级联追踪的当前旧 Hash：如果原本是实时引用转副本，则 oldHash 为空（只单点更新）。
            currentCascadeHash: state.isLiveReference ? '' : (state.declaredHash || initialContentHash),
            lastCommittedContentHash: initialContentHash,
            hadInitialDrift: state.driftedFromHash === true,
            watcher: null,
            debounceTimer: null,
            idleTimer: null,
            committing: false,
            pendingRecommit: false,
            closed: false,
            lastActivityAt: Date.now(),
        };

        this.sessions.set(sessionId, session);
        this.sessionsByTargetKey.set(targetKey, sessionId);
        this._touchSession(session);
        this._attachWatcher(session);

        const openRes = await this._openPath(workFilePath);
        if (!openRes?.success) {
            await this.closeSession(sessionId);
            return { success: false, error: openRes?.error || '无法启动外部编辑程序' };
        }

        return {
            success: true,
            sessionId,
            mode,
            workFilePath,
            driftedFromHash: state.driftedFromHash,
            opener: openRes.opener,
        };
    }

    _attachWatcher(session) {
        try {
            const watcher = fs.watch(session.sessionDir, { persistent: false }, (_eventType, filename) => {
                if (session.closed) return;
                if (filename && isTransientEditorLockFile(String(filename))) return;
                this._scheduleCommitCheck(session);
            });
            watcher.on('error', (err) => {
                console.warn(`[AttachmentEditSession] Watcher error for ${session.id}:`, err.message);
            });
            session.watcher = watcher;
        } catch (error) {
            console.warn(`[AttachmentEditSession] Failed to watch ${session.sessionDir}:`, error.message);
        }
    }

    _scheduleCommitCheck(session) {
        if (session.closed) return;
        this._touchSession(session);
        if (session.debounceTimer) clearTimeout(session.debounceTimer);
        session.debounceTimer = setTimeout(() => {
            session.debounceTimer = null;
            this._processSessionChange(session).catch(err => {
                console.warn(`[AttachmentEditSession] Commit check error (${session.id}):`, err.message);
            });
        }, this.debounceMs);
    }

    _findSingleSlotIndex(attachments, tracking = {}, target = {}) {
        if (!Array.isArray(attachments) || attachments.length === 0) return -1;
        // 1. 稳定前端编辑 UID 绝对优先（可穿透暂存 -> Admission -> 已发送消息）
        if (tracking.clientEditUid) {
            const byUid = attachments.findIndex(att =>
                att?._clientEditUid === tracking.clientEditUid
                || att?._fileManagerData?._clientEditUid === tracking.clientEditUid
            );
            if (byUid >= 0) return byUid;
        }
        // 2. 消息楼层：若指定下标位置现行特征仍吻合追踪锚点，优先锁死精确下标（彻底免疫同楼双胞胎误伤）
        if (target?.targetKind === 'message' && Number.isInteger(target.attachmentIndex)
            && target.attachmentIndex >= 0 && target.attachmentIndex < attachments.length) {
            const candidate = attachments[target.attachmentIndex];
            const candHash = referenceIndex.extractHashFromAttachment(candidate);
            const candSrc = candidate?.src || candidate?.internalPath || candidate?._fileManagerData?.internalPath || '';
            const candId = candidate?.id || candidate?._fileManagerData?.id || '';
            const matchesCurrent = (!tracking.hash && !tracking.src && !tracking.attachmentId)
                || (tracking.hash && candHash === tracking.hash)
                || (tracking.src && candSrc === tracking.src)
                || (tracking.attachmentId && candId === tracking.attachmentId);
            if (matchesCurrent) return target.attachmentIndex;
        }
        // 3. 槽位发生增删漂移时的 ID / SRC / Hash 兜底
        return attachments.findIndex(att => {
            const candId = att?.id || att?._fileManagerData?.id || '';
            const candSrc = att?.src || att?.internalPath || att?._fileManagerData?.internalPath || '';
            const candHash = referenceIndex.extractHashFromAttachment(att);
            if (tracking.attachmentId && candId === tracking.attachmentId) return true;
            if (tracking.src && candSrc === tracking.src) return true;
            if (tracking.hash && candHash === tracking.hash) return true;
            return false;
        });
    }

    async _rebindReferencesAfterStore({ mode, previousCascadeHash, target = {}, tracking = {}, stored }) {
        const touchedScopes = [];
        const addScope = (s) => {
            if (!s?.itemId || !s?.topicId) return;
            const iType = s.itemType || 'agent';
            if (!touchedScopes.some(x => x.itemType === iType && x.itemId === s.itemId && x.topicId === s.topicId)) {
                touchedScopes.push({ itemType: iType, itemId: s.itemId, topicId: s.topicId });
            }
        };

        if (mode === 'cow-cascade' && previousCascadeHash && stored?.hash && previousCascadeHash !== stored.hash) {
            let admissionUpdated = 0;
            if (this.topicAdmission && typeof this.topicAdmission.mutateQueuedMessageAttachments === 'function') {
                try {
                    const admRes = await this.topicAdmission.mutateQueuedMessageAttachments({
                        mode: 'cascade',
                        oldHash: previousCascadeHash,
                        mapAttachment: (att) => referenceIndex.buildNormalizedReboundAttachment(att, stored),
                    });
                    admissionUpdated = admRes?.updatedAttachments || 0;
                    for (const s of admRes?.touchedScopes || []) addScope(s);
                } catch (err) {
                    console.warn('[AttachmentEditSession] Admission 级联重绑失败:', err.message);
                }
            }

            const backgroundStats = await referenceIndex.cascadeRebindHashInBackgroundTopics({
                userDataDir: this.userDataDir,
                appDataDir: this.appDataDir,
                agentDir: this.agentDir,
                groupDir: this.groupDir,
                historyMutationQueue: this.historyMutationQueue,
                oldHash: previousCascadeHash,
                updatedFileData: stored,
                // 若注入了主进程串行队列，全库前后台统一在主进程原子落盘，不跳过当前话题；无队列的测试场景保留跳过兼容
                skipTopics: this.historyMutationQueue ? [] : (target?.activeTopics || []),
            });
            for (const s of backgroundStats?.touchedScopes || []) addScope(s);

            const reboundCount = (backgroundStats?.updatedAttachments || 0) + admissionUpdated;
            return {
                persistedInMain: Boolean(this.historyMutationQueue),
                reboundCount,
                orphanedTarget: false,
                touchedScopes,
                backgroundStats: {
                    ...backgroundStats,
                    updatedAttachments: reboundCount,
                    updatedTopics: Math.max(backgroundStats?.updatedTopics || 0, touchedScopes.length),
                },
            };
        }

        // 单点更新（存储轴已成功写入新附件；引用轴依次检查 Admission 在途队列与 HistoryMutationQueue 历史文件）
        let reboundCount = 0;
        let orphanedTarget = false;
        let persistedInMain = false;

        const scope = target?.scope || {};
        const isComposerTarget = target?.targetKind === 'composer' || target?.targetKind === 'side-composer';
        const hasValidScope = Boolean(scope.itemId && scope.topicId);

        if (this.topicAdmission && typeof this.topicAdmission.mutateQueuedMessageAttachments === 'function') {
            try {
                const admRes = await this.topicAdmission.mutateQueuedMessageAttachments({
                    mode: 'single',
                    target: isComposerTarget ? { scope } : { scope, messageId: target?.messageId || null },
                    mapAttachment: (att, idx) => {
                        if (tracking.clientEditUid) {
                            const hit = att?._clientEditUid === tracking.clientEditUid
                                || att?._fileManagerData?._clientEditUid === tracking.clientEditUid;
                            return hit ? referenceIndex.buildNormalizedReboundAttachment(att, stored) : att;
                        }
                        if (!isComposerTarget) {
                            const slotIdx = this._findSingleSlotIndex([att], tracking, { targetKind: 'message', attachmentIndex: idx === target?.attachmentIndex ? 0 : -1 });
                            if (slotIdx === 0) return referenceIndex.buildNormalizedReboundAttachment(att, stored);
                        }
                        return att;
                    },
                });
                if ((admRes?.updatedAttachments || 0) > 0) {
                    reboundCount += admRes.updatedAttachments;
                    persistedInMain = true;
                    for (const s of admRes.touchedScopes || []) addScope(s);
                }
            } catch (err) {
                console.warn('[AttachmentEditSession] Admission 单点更新失败:', err.message);
            }
        }

        if (reboundCount === 0 && this.historyMutationQueue && hasValidScope
            && ((target?.targetKind === 'message' && target?.messageId) || (isComposerTarget && tracking.clientEditUid))) {
            try {
                const descriptor = {
                    itemId: scope.itemId,
                    itemType: scope.itemType || 'agent',
                    topicId: scope.topicId,
                };

                // 暂存胶囊优先只读探测是否已在编辑中途发送落盘：若尚未发送，保持 persistedInMain=false 交由前端热更新暂存胶囊，避免无意义写盘与短路
                let shouldMutateHistory = !isComposerTarget;
                if (isComposerTarget && typeof this.historyMutationQueue.read === 'function') {
                    try {
                        const existingHistory = await this.historyMutationQueue.read(descriptor);
                        shouldMutateHistory = Array.isArray(existingHistory) && existingHistory.some(msg =>
                            Array.isArray(msg?.attachments)
                            && this._findSingleSlotIndex(msg.attachments, { clientEditUid: tracking.clientEditUid }, {}) >= 0
                        );
                    } catch {
                        shouldMutateHistory = false;
                    }
                }

                if (shouldMutateHistory) {
                    let matchedInHistory = false;
                    await this.historyMutationQueue.mutate(descriptor, (latest) => {
                        matchedInHistory = false; // 核心在读写之间写过文件时会在最新历史上重算
                        if (!Array.isArray(latest)) return latest;
                        if (isComposerTarget) {
                            const next = latest.map(msg => {
                                if (matchedInHistory || !Array.isArray(msg?.attachments) || msg.attachments.length === 0) return msg;
                                const idx = this._findSingleSlotIndex(msg.attachments, { clientEditUid: tracking.clientEditUid }, {});
                                if (idx < 0) return msg;
                                matchedInHistory = true;
                                const nextAtts = [...msg.attachments];
                                nextAtts[idx] = referenceIndex.buildNormalizedReboundAttachment(nextAtts[idx], stored);
                                return { ...msg, attachments: nextAtts };
                            });
                            return matchedInHistory ? next : latest;
                        }
                        let next = latest.map(msg => {
                            if (matchedInHistory || msg?.id !== target.messageId || !Array.isArray(msg.attachments)) return msg;
                            const idx = this._findSingleSlotIndex(msg.attachments, tracking, target);
                            if (idx < 0) return msg;
                            matchedInHistory = true;
                            const nextAtts = [...msg.attachments];
                            nextAtts[idx] = referenceIndex.buildNormalizedReboundAttachment(nextAtts[idx], stored);
                            return { ...msg, attachments: nextAtts };
                        });
                        // Fallback when card was moved across user blocks in the same topic while external editor stayed open
                        if (!matchedInHistory && tracking?.clientEditUid) {
                            next = latest.map(msg => {
                                if (matchedInHistory || !Array.isArray(msg?.attachments) || msg.attachments.length === 0) return msg;
                                const idx = this._findSingleSlotIndex(msg.attachments, { clientEditUid: tracking.clientEditUid }, {});
                                if (idx < 0) return msg;
                                matchedInHistory = true;
                                const nextAtts = [...msg.attachments];
                                nextAtts[idx] = referenceIndex.buildNormalizedReboundAttachment(nextAtts[idx], stored);
                                return { ...msg, attachments: nextAtts };
                            });
                        }
                        return matchedInHistory ? next : latest;
                    }, { requireExisting: true });

                    if (matchedInHistory) {
                        persistedInMain = true;
                        reboundCount = 1;
                        addScope(descriptor);
                    } else if (!isComposerTarget) {
                        // 存储轴已把改动落盘进 attachments/，但原消息已被删除 -> 正交诚实汇报
                        persistedInMain = true;
                        orphanedTarget = true;
                    }
                }
            } catch (err) {
                if (!isComposerTarget && /HISTORY_DELETED|ENOENT|不存在/i.test(String(err?.message || ''))) {
                    persistedInMain = true;
                    orphanedTarget = true;
                } else {
                    console.warn('[AttachmentEditSession] 主进程单点写回失败，回退交由前端尝试:', err.message);
                }
            }
        }

        return {
            persistedInMain,
            reboundCount,
            orphanedTarget,
            touchedScopes,
            backgroundStats: { updatedTopics: 0, updatedMessages: 0, updatedAttachments: 0, touchedScopes },
        };
    }

    async _processSessionChange(session) {
        if (session.closed) return;
        if (session.committing) {
            session.pendingRecommit = true;
            return;
        }
        session.committing = true;
        try {
            if (!await fs.pathExists(session.workFilePath)) return;
            const buffer = await readFileBufferWithRetry(session.workFilePath);
            const nextContentHash = sha256Hex(buffer);

            // 若字节未变动且不存在历史漂移归正需求，跳过冗余提交
            if (nextContentHash === session.lastCommittedContentHash && !session.hadInitialDrift) {
                return;
            }

            const scope = session.target?.scope || {};
            const stored = await fileManager.storeFile(
                buffer,
                session.originalName,
                scope.itemId || 'attachment_edit',
                scope.topicId || 'edit',
                session.mimeType
            );

            const previousCascadeHash = session.currentCascadeHash;
            const trackingSnapshot = { ...session.tracking };
            session.lastCommittedContentHash = nextContentHash;
            session.hadInitialDrift = false;
            if (stored?.hash) {
                session.currentCascadeHash = stored.hash;
                session.tracking.hash = stored.hash;
            }
            if (stored?.internalPath || stored?.src) {
                session.tracking.src = stored.internalPath || stored.src;
            }
            if (stored?.id) {
                session.tracking.attachmentId = stored.id;
            }

            const rebindResult = await this._rebindReferencesAfterStore({
                mode: session.mode,
                previousCascadeHash,
                target: { ...session.target, activeTopics: session.activeTopics },
                tracking: trackingSnapshot,
                stored,
            });

            this.onCommitted?.({
                sessionId: session.id,
                mode: session.mode,
                oldHash: previousCascadeHash || null,
                newHash: stored?.hash || null,
                target: session.target,
                updatedAttachment: stored,
                persistedInMain: rebindResult.persistedInMain,
                reboundCount: rebindResult.reboundCount,
                orphanedTarget: rebindResult.orphanedTarget,
                touchedScopes: rebindResult.touchedScopes,
                backgroundStats: rebindResult.backgroundStats,
            });
        } finally {
            session.committing = false;
            if (session.pendingRecommit && !session.closed) {
                session.pendingRecommit = false;
                this._scheduleCommitCheck(session);
            }
        }
    }

    /**
     * 内置图片查看器画布标注写回入口：直接消费合成后的图片 Buffer 并复用相同的存储/引用正交链路。
     */
    async commitEditedBuffer({
        buffer,
        originalName = 'annotated.png',
        mimeType = 'image/png',
        mode = 'cow-single', // 'cow-single' | 'cow-cascade'
        oldHash = '',
        target = {},
        activeTopics = [],
    } = {}) {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
        if (buf.length === 0) {
            return { success: false, error: '图片数据为空，无法写回附件。' };
        }
        const scope = target?.scope || {};
        const stored = await fileManager.storeFile(
            buf,
            originalName,
            scope.itemId || 'image_edit',
            scope.topicId || 'edit',
            mimeType
        );

        const normalizedOldHash = referenceIndex.normalizeHash(oldHash);
        const tracking = {
            clientEditUid: target?.clientEditUid || null,
            attachmentId: target?.attachmentId || null,
            src: target?.src || '',
            hash: normalizedOldHash,
        };
        const rebindResult = await this._rebindReferencesAfterStore({
            mode,
            previousCascadeHash: normalizedOldHash,
            target: { ...target, activeTopics },
            tracking,
            stored,
        });

        const commitEvent = {
            sessionId: `img_${Date.now().toString(36)}`,
            mode,
            oldHash: normalizedOldHash || null,
            newHash: stored?.hash || null,
            target,
            updatedAttachment: stored,
            persistedInMain: rebindResult.persistedInMain,
            reboundCount: rebindResult.reboundCount,
            orphanedTarget: rebindResult.orphanedTarget,
            touchedScopes: rebindResult.touchedScopes,
            backgroundStats: rebindResult.backgroundStats,
        };
        this.onCommitted?.(commitEvent);
        return {
            success: true,
            updatedAttachment: stored,
            persistedInMain: rebindResult.persistedInMain,
            reboundCount: rebindResult.reboundCount,
            orphanedTarget: rebindResult.orphanedTarget,
            touchedScopes: rebindResult.touchedScopes,
            backgroundStats: rebindResult.backgroundStats,
        };
    }

    async closeSession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) return false;
        session.closed = true;
        if (session.debounceTimer) clearTimeout(session.debounceTimer);
        if (session.idleTimer) clearTimeout(session.idleTimer);
        try {
            session.watcher?.close?.();
        } catch {
            // ignore
        }
        this.sessions.delete(sessionId);
        if (this.sessionsByTargetKey.get(session.targetKey) === sessionId) {
            this.sessionsByTargetKey.delete(session.targetKey);
        }
        try {
            await fs.remove(session.sessionDir);
        } catch {
            // Windows 编辑器仍持有句柄时留待下次启动清理
        }
        return true;
    }

    async disposeAllSessions() {
        const ids = [...this.sessions.keys()];
        for (const id of ids) {
            await this.closeSession(id);
        }
        if (this.editRootDir && await fs.pathExists(this.editRootDir)) {
            const remaining = await fs.readdir(this.editRootDir).catch(() => ['keep']);
            if (remaining.length === 0) {
                await fs.remove(this.editRootDir).catch(() => {});
            }
        }
    }

    /**
     * 专供 Electron will-quit 阶段调用的同步清理方法，确保进程退出瞬间零残留。
     */
    disposeAllSessionsSync() {
        for (const session of [...this.sessions.values()]) {
            session.closed = true;
            if (session.debounceTimer) clearTimeout(session.debounceTimer);
            if (session.idleTimer) clearTimeout(session.idleTimer);
            try {
                session.watcher?.close?.();
            } catch {
                // ignore
            }
            try {
                fs.rmSync(session.sessionDir, { recursive: true, force: true });
            } catch {
                // 外部进程仍独占文件锁时留待下次启动 sweepStaleEditArtifacts 自动回收
            }
        }
        this.sessions.clear();
        this.sessionsByTargetKey.clear();
        try {
            if (this.editRootDir && fs.existsSync(this.editRootDir) && fs.readdirSync(this.editRootDir).length === 0) {
                fs.rmSync(this.editRootDir, { recursive: true, force: true });
            }
        } catch {
            // ignore
        }
        referenceIndex.closeAllIndexStores();
    }
}

module.exports = {
    AttachmentEditSessionManager,
    TEXT_SCRIPT_FORCE_EDITOR_EXTENSIONS,
    BLOCKED_BINARY_EXECUTABLE_EXTENSIONS,
    isTransientEditorLockFile,
    defaultOpenFileSafely,
};