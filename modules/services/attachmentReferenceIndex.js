// modules/services/attachmentReferenceIndex.js
// 全库附件纯内存事件驱动倒排索引与安全级联重绑服务。
// 核心原则：
// 1. 零额外磁盘数据库：不在 AppData/databases 落盘任何私有缓存库，全库仅维护约 1~2MB 纯内存倒排 Map；
// 2. 权威目录对齐：严格遵循 VChat 原生双目录命名（Agents/<dirName> 与 AgentGroups/<dirName>），
//    完美兼容经典/最新 _Agent_*、过渡态 ____*、全部真实群聊目录以及 sidechat_* 副屏子话题；
// 3. 事件溯源零滞后：通过 HistoryMutationQueue.onHistoryWritten 实时刷新内存索引，
//    并在查询时实时合并 TopicMessageAdmission.snapshot() 中尚未落盘的在途消息，连发秒点也 100% 精准。
'use strict';

const fs = require('fs-extra');
const path = require('path');

function normalizeHash(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : '';
}

function normalizePathKey(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
    let cleaned = rawPath.trim();
    if (/^file:\/\//i.test(cleaned)) {
        try {
            cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//i, ''));
        } catch {
            cleaned = cleaned.replace(/^file:\/\//i, '');
        }
        if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleaned)) {
            cleaned = cleaned.slice(1);
        }
    }
    try {
        cleaned = path.resolve(cleaned);
    } catch {
        // 保留清理后的字符串用于比对
    }
    const unified = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

function extractHashFromAttachment(att) {
    if (!att || typeof att !== 'object') return '';
    const fm = att._fileManagerData && typeof att._fileManagerData === 'object' ? att._fileManagerData : {};
    const direct = normalizeHash(fm.hash || att.hash || '');
    if (direct) return direct;
    const rawPath = fm.internalPath || att.internalPath || att.src || '';
    const match = /([0-9a-f]{64})(?:\.[^/?#\\]+)?$/i.exec(String(rawPath));
    return match ? match[1].toLowerCase() : '';
}

function isLiveAttachment(att) {
    if (!att || typeof att !== 'object') return false;
    return att.isLiveReference === true || att._fileManagerData?.isLiveReference === true;
}

function extractSourcePathKeyFromAttachment(att) {
    if (!att || typeof att !== 'object') return '';
    const fm = att._fileManagerData && typeof att._fileManagerData === 'object' ? att._fileManagerData : {};
    const candidate = fm.sourcePath || att.sourcePath || fm.internalPath || att.internalPath || att.src || '';
    return normalizePathKey(candidate);
}

function attachmentMatchesQuery(att, { hash, sourcePathKey }) {
    if (!att || typeof att !== 'object') return false;
    if (hash) {
        if (isLiveAttachment(att)) return false;
        return extractHashFromAttachment(att) === hash;
    }
    if (sourcePathKey) {
        if (!isLiveAttachment(att)) return false;
        return extractSourcePathKeyFromAttachment(att) === sourcePathKey;
    }
    return false;
}

function buildNormalizedReboundAttachment(existingAttachment, updatedFileData) {
    const prev = existingAttachment && typeof existingAttachment === 'object' ? existingAttachment : {};
    const fm = updatedFileData && typeof updatedFileData === 'object' ? updatedFileData : {};
    const nextSrc = fm.internalPath || fm.src || prev.src;
    const nextName = fm.name || prev.name;
    const nextType = fm.type || prev.type;
    const nextSize = typeof fm.size === 'number' ? fm.size : prev.size;
    return {
        ...prev,
        id: fm.id || prev.id,
        name: nextName,
        type: nextType,
        size: nextSize,
        src: nextSrc,
        internalPath: fm.internalPath || nextSrc,
        hash: fm.hash ?? prev.hash ?? null,
        isLiveReference: false,
        extractedText: fm.extractedText ?? null,
        imageFrames: fm.imageFrames ?? null,
        pdfMeta: fm.pdfMeta ?? null,
        ...(prev.hiddenInContext === true ? { hiddenInContext: true } : {}),
        ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
        _fileManagerData: {
            ...fm,
            ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
        },
    };
}

function scopeKey(ownerType, ownerId, topicId) {
    return `${ownerType || 'agent'}::${ownerId || ''}::${topicId || ''}`;
}

function buildTopicHistoryPath(userDataDir, ownerId, topicId) {
    if (!userDataDir || !ownerId || !topicId) return '';
    return path.join(userDataDir, ownerId, 'topics', topicId, 'history.json');
}

function hasLikelyAttachmentsToken(rawText) {
    if (!rawText || !rawText.includes('"attachments"')) return false;
    return /"attachments"\s*:\s*\[[\s\r\n]*\{/.test(rawText);
}

function extractAttachmentRowsFromHistory(history, { ownerType, ownerId, topicId }) {
    if (!Array.isArray(history) || history.length === 0) return [];
    const rows = [];
    for (let msgIdx = 0; msgIdx < history.length; msgIdx += 1) {
        const msg = history[msgIdx];
        if (!Array.isArray(msg?.attachments) || msg.attachments.length === 0) continue;
        for (let attIdx = 0; attIdx < msg.attachments.length; attIdx += 1) {
            const att = msg.attachments[attIdx];
            if (!att || typeof att !== 'object') continue;
            const live = isLiveAttachment(att);
            const refType = live ? 'path' : 'hash';
            const refKey = live ? extractSourcePathKeyFromAttachment(att) : extractHashFromAttachment(att);
            if (!refKey) continue;
            rows.push({
                refType,
                refKey,
                ownerType,
                ownerId,
                topicId,
                messageId: msg.id || null,
                floorOrdinal: msgIdx + 1,
                attachmentIndex: attIdx,
                attachmentName: att.name || att._fileManagerData?.name || '',
            });
        }
    }
    return rows;
}

function yieldEventLoop() {
    return new Promise(resolve => setImmediate(resolve));
}

const NON_CONVERSATION_USERDATA_ENTRIES = new Set([
    'attachments',
    'backups',
    'attachment_edits',
    '__MACOSX',
]);

/**
 * 严格遵循 topicLibraryHandlers / topicConversationResolver 的目录约定发现全部对话所有者：
 * - 优先从 AppData/Agents 与 AppData/AgentGroups 读取真实 ownerId（文件夹原名，保留 _Agent_* / ____* / VCP_____*）；
 * - 同步收容仅存在于 UserData 下（例如精简单测夹具或历史孤儿目录）的会话目录。
 */
async function discoverOwnerDirectory({ appDataDir, userDataDir, agentDir = null, groupDir = null }) {
    const resolvedAppData = appDataDir || (userDataDir ? path.dirname(userDataDir) : null);
    const effectiveAgentDir = agentDir || (resolvedAppData ? path.join(resolvedAppData, 'Agents') : null);
    const effectiveGroupDir = groupDir || (resolvedAppData ? path.join(resolvedAppData, 'AgentGroups') : null);

    const ownerTypes = new Map(); // ownerId -> 'agent' | 'group'
    const ownerNames = new Map(); // `${ownerType}::${ownerId}` -> displayName
    const topicTitles = new Map(); // scopeKey(ownerType, ownerId, topicId) -> topicName

    const scanConfigRoot = async (dirPath, ownerType) => {
        if (!dirPath || !await fs.pathExists(dirPath)) return;
        let entries = [];
        try {
            entries = await fs.readdir(dirPath, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const ownerId = entry.name;
            const cfgPath = path.join(dirPath, ownerId, 'config.json');
            let cfg = null;
            try {
                if (await fs.pathExists(cfgPath)) {
                    cfg = await fs.readJson(cfgPath);
                }
            } catch {
                cfg = null;
            }
            if (ownerType === 'group' && cfg?.mode === 'game') continue;
            ownerTypes.set(ownerId, ownerType);
            if (cfg?.name) {
                ownerNames.set(`${ownerType}::${ownerId}`, String(cfg.name));
            }
            if (Array.isArray(cfg?.topics)) {
                for (const topic of cfg.topics) {
                    if (topic?.id) {
                        topicTitles.set(
                            scopeKey(ownerType, ownerId, topic.id),
                            String(topic.name || topic.title || topic.id)
                        );
                    }
                }
            }
        }
    };

    await Promise.all([
        scanConfigRoot(effectiveAgentDir, 'agent'),
        scanConfigRoot(effectiveGroupDir, 'group'),
    ]);

    const topics = [];
    if (userDataDir && await fs.pathExists(userDataDir)) {
        let userEntries = [];
        try {
            userEntries = await fs.readdir(userDataDir, { withFileTypes: true });
        } catch {
            userEntries = [];
        }
        for (const ownerEntry of userEntries) {
            if (!ownerEntry.isDirectory()) continue;
            if (NON_CONVERSATION_USERDATA_ENTRIES.has(ownerEntry.name)) continue;
            const ownerId = ownerEntry.name;
            const topicsRoot = path.join(userDataDir, ownerId, 'topics');
            if (!await fs.pathExists(topicsRoot)) continue;

            // 若未在 Agents / AgentGroups 注册，保守按常见前缀推断，默认归为 agent
            const ownerType = ownerTypes.get(ownerId)
                || (ownerId.startsWith('_Group_') ? 'group' : 'agent');
            if (!ownerTypes.has(ownerId)) {
                ownerTypes.set(ownerId, ownerType);
            }

            let topicDirs = [];
            try {
                topicDirs = await fs.readdir(topicsRoot, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const topicEntry of topicDirs) {
                if (!topicEntry.isDirectory()) continue;
                const topicId = topicEntry.name;
                const historyPath = path.join(topicsRoot, topicId, 'history.json');
                try {
                    const st = await fs.stat(historyPath);
                    if (!st.isFile()) continue;
                    // 若是副屏子话题，尽量补个可读默认标签
                    if (topicId.startsWith('sidechat_') && !topicTitles.has(scopeKey(ownerType, ownerId, topicId))) {
                        topicTitles.set(scopeKey(ownerType, ownerId, topicId), '副屏分支对话');
                    }
                    topics.push({
                        topicKey: scopeKey(ownerType, ownerId, topicId),
                        ownerType,
                        ownerId,
                        topicId,
                        historyPath,
                        mtimeMs: st.mtimeMs,
                        fileSize: st.size,
                    });
                } catch {
                    // 跳过不存在或无权限的 history.json
                }
            }
        }
    }

    return { ownerTypes, ownerNames, topicTitles, topics };
}

class InMemoryAttachmentIndex {
    constructor({ userDataDir, appDataDir = null, agentDir = null, groupDir = null }) {
        this.userDataDir = path.resolve(userDataDir);
        this.appDataDir = path.resolve(appDataDir || path.dirname(this.userDataDir));
        this.agentDir = agentDir ? path.resolve(agentDir) : path.join(this.appDataDir, 'Agents');
        this.groupDir = groupDir ? path.resolve(groupDir) : path.join(this.appDataDir, 'AgentGroups');

        // 纯内存数据结构：topicsByKey 记录元信息与该话题下的引用列表；hash/path 倒排桶 O(1) 点查
        this.topicsByKey = new Map(); // topicKey -> { ownerType, ownerId, topicId, historyPath, mtimeMs, fileSize, rows }
        this.hashBuckets = new Map(); // hash -> Map<topicKey, Row[]>
        this.pathBuckets = new Map(); // pathKey -> Map<topicKey, Row[]>

        this.ownerTypes = new Map();
        this.ownerNames = new Map();
        this.topicTitles = new Map();
        this.metadataLoadedAt = 0;

        this.warmupPromise = null;
        this.warmupCompleted = false;
        this.disposed = false;
    }

    _removeTopicFromBuckets(topicKey) {
        const prev = this.topicsByKey.get(topicKey);
        if (!prev) return;
        for (const row of prev.rows) {
            const bucketMap = row.refType === 'hash' ? this.hashBuckets : this.pathBuckets;
            const topicMap = bucketMap.get(row.refKey);
            if (!topicMap) continue;
            topicMap.delete(topicKey);
            if (topicMap.size === 0) bucketMap.delete(row.refKey);
        }
        this.topicsByKey.delete(topicKey);
    }

    _setTopicRows(topicMeta, rows) {
        const { topicKey } = topicMeta;
        this._removeTopicFromBuckets(topicKey);
        this.topicsByKey.set(topicKey, { ...topicMeta, rows });
        for (const row of rows) {
            const bucketMap = row.refType === 'hash' ? this.hashBuckets : this.pathBuckets;
            let topicMap = bucketMap.get(row.refKey);
            if (!topicMap) {
                topicMap = new Map();
                bucketMap.set(row.refKey, topicMap);
            }
            let list = topicMap.get(topicKey);
            if (!list) {
                list = [];
                topicMap.set(topicKey, list);
            }
            list.push({ ...row, historyPath: topicMeta.historyPath, mtimeMs: topicMeta.mtimeMs });
        }
    }

    async ensureMetadataFresh(force = false) {
        if (!force && this.metadataLoadedAt > 0 && (Date.now() - this.metadataLoadedAt) < 30 * 1000) {
            return;
        }
        const discovered = await discoverOwnerDirectory({
            appDataDir: this.appDataDir,
            userDataDir: this.userDataDir,
            agentDir: this.agentDir,
            groupDir: this.groupDir,
        });
        this.ownerTypes = discovered.ownerTypes;
        this.ownerNames = discovered.ownerNames;
        this.topicTitles = discovered.topicTitles;
        this.metadataLoadedAt = Date.now();
        return discovered;
    }

    resolveOwnerType(ownerId, hintType = '') {
        if (hintType === 'agent' || hintType === 'group') {
            return this.ownerTypes.get(ownerId) || hintType;
        }
        return this.ownerTypes.get(ownerId) || (String(ownerId).startsWith('_Group_') ? 'group' : 'agent');
    }

    /**
     * 事件驱动实时更新（由 HistoryMutationQueue.onHistoryWritten 触发）：0 额外读盘，亚毫秒同步内存倒排桶。
     */
    upsertFromHistoryArray({ ownerType, ownerId, topicId, history, historyPath = null }) {
        if (this.disposed || !ownerId || !topicId || !Array.isArray(history)) return false;
        const effectiveType = this.resolveOwnerType(ownerId, ownerType);
        const topicKey = scopeKey(effectiveType, ownerId, topicId);
        const resolvedPath = historyPath || buildTopicHistoryPath(this.userDataDir, ownerId, topicId);
        const rows = extractAttachmentRowsFromHistory(history, {
            ownerType: effectiveType,
            ownerId,
            topicId,
        });
        this._setTopicRows({
            topicKey,
            ownerType: effectiveType,
            ownerId,
            topicId,
            historyPath: resolvedPath,
            mtimeMs: Date.now(),
            fileSize: -1,
        }, rows);
        return true;
    }

    /**
     * 按磁盘文件校验单个话题（用于尚未走队列的外部修改或首次局部预热）。
     */
    async syncSingleTopicFromDisk(ownerType, ownerId, topicId) {
        if (this.disposed || !ownerId || !topicId) return false;
        const effectiveType = this.resolveOwnerType(ownerId, ownerType);
        const topicKey = scopeKey(effectiveType, ownerId, topicId);
        const historyPath = buildTopicHistoryPath(this.userDataDir, ownerId, topicId);
        let st = null;
        try {
            st = await fs.stat(historyPath);
            if (!st.isFile()) st = null;
        } catch {
            st = null;
        }
        if (!st) {
            this._removeTopicFromBuckets(topicKey);
            return true;
        }
        const prev = this.topicsByKey.get(topicKey);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.fileSize === st.size) {
            return false;
        }
        let rows = [];
        try {
            const rawText = await fs.readFile(historyPath, 'utf8');
            if (hasLikelyAttachmentsToken(rawText)) {
                const parsed = JSON.parse(rawText);
                rows = extractAttachmentRowsFromHistory(parsed, {
                    ownerType: effectiveType,
                    ownerId,
                    topicId,
                });
            }
        } catch {
            rows = [];
        }
        this._setTopicRows({
            topicKey,
            ownerType: effectiveType,
            ownerId,
            topicId,
            historyPath,
            mtimeMs: st.mtimeMs,
            fileSize: st.size,
        }, rows);
        return true;
    }

    /**
     * 启动后后台分片增量构建纯内存倒排索引，不阻塞冷启动且绝不在磁盘留缓存文件。
     */
    async warmupAll({ batchYield = 16, forceFull = false } = {}) {
        if (this.disposed) return { synced: 0, total: 0 };
        if (this.warmupPromise) return this.warmupPromise;
        if (this.warmupCompleted && !forceFull) {
            return { synced: 0, total: this.topicsByKey.size };
        }

        this.warmupPromise = (async () => {
            const discovered = await discoverOwnerDirectory({
                appDataDir: this.appDataDir,
                userDataDir: this.userDataDir,
                agentDir: this.agentDir,
                groupDir: this.groupDir,
            });
            this.ownerTypes = discovered.ownerTypes;
            this.ownerNames = discovered.ownerNames;
            this.topicTitles = discovered.topicTitles;
            this.metadataLoadedAt = Date.now();

            const diskKeys = new Set();
            let synced = 0;
            let processed = 0;

            for (const topic of discovered.topics) {
                if (this.disposed) break;
                diskKeys.add(topic.topicKey);
                const prev = this.topicsByKey.get(topic.topicKey);
                if (!forceFull && prev && prev.mtimeMs === topic.mtimeMs && prev.fileSize === topic.fileSize) {
                    continue;
                }
                let rows = [];
                try {
                    const rawText = await fs.readFile(topic.historyPath, 'utf8');
                    if (hasLikelyAttachmentsToken(rawText)) {
                        const parsed = JSON.parse(rawText);
                        rows = extractAttachmentRowsFromHistory(parsed, topic);
                    }
                } catch {
                    rows = [];
                }
                if (this.disposed) break;
                this._setTopicRows(topic, rows);
                synced += 1;
                processed += 1;
                if (batchYield > 0 && processed % batchYield === 0) {
                    await yieldEventLoop();
                }
            }

            for (const existingKey of [...this.topicsByKey.keys()]) {
                if (!diskKeys.has(existingKey)) {
                    this._removeTopicFromBuckets(existingKey);
                }
            }
            this.warmupCompleted = true;
            return { synced, total: discovered.topics.length };
        })().finally(() => {
            this.warmupPromise = null;
        });

        return this.warmupPromise;
    }

    queryBuckets(refType, refKey) {
        const bucketMap = refType === 'hash' ? this.hashBuckets : this.pathBuckets;
        const topicMap = bucketMap.get(refKey);
        if (!topicMap) return [];
        const list = [];
        for (const rows of topicMap.values()) {
            for (const r of rows) list.push(r);
        }
        list.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.floorOrdinal - b.floorOrdinal));
        return list;
    }

    dispose() {
        this.disposed = true;
        this.topicsByKey.clear();
        this.hashBuckets.clear();
        this.pathBuckets.clear();
    }
}

const storesByUserDataDir = new Map();

function getOrCreateIndex(userDataDir, options = {}) {
    if (!userDataDir) return null;
    const key = path.resolve(userDataDir);
    let store = storesByUserDataDir.get(key);
    if (!store || store.disposed) {
        store = new InMemoryAttachmentIndex({
            userDataDir: key,
            appDataDir: options.appDataDir || null,
            agentDir: options.agentDir || null,
            groupDir: options.groupDir || null,
        });
        storesByUserDataDir.set(key, store);
    } else {
        if (options.appDataDir) store.appDataDir = path.resolve(options.appDataDir);
        if (options.agentDir) store.agentDir = path.resolve(options.agentDir);
        if (options.groupDir) store.groupDir = path.resolve(options.groupDir);
    }
    return store;
}

/**
 * 清理早期版本曾经生成在 AppData/databases/ 下的缓存数据库文件，保持零额外数据库落盘。
 */
async function cleanupLegacyDiskCacheFiles(appDataDir) {
    if (!appDataDir) return;
    const dbDir = path.join(appDataDir, 'databases');
    for (const name of [
        'attachment_refs_cache.sqlite',
        'attachment_refs_cache.sqlite-wal',
        'attachment_refs_cache.sqlite-shm',
    ]) {
        const target = path.join(dbDir, name);
        try {
            if (await fs.pathExists(target)) {
                await fs.remove(target);
            }
        } catch {
            // 忽略文件暂被外部占用的情形
        }
    }
}

function scheduleBackgroundIndexWarmup({
    userDataDir,
    appDataDir = null,
    agentDir = null,
    groupDir = null,
    delayMs = 1500,
} = {}) {
    if (!userDataDir) return null;
    const effectiveAppData = appDataDir || path.dirname(path.resolve(userDataDir));
    cleanupLegacyDiskCacheFiles(effectiveAppData).catch(() => {});

    const timer = setTimeout(() => {
        const store = getOrCreateIndex(userDataDir, { appDataDir: effectiveAppData, agentDir, groupDir });
        store?.warmupAll({ batchYield: 16 }).catch(err => {
            console.warn('[AttachmentReferenceIndex] 后台纯内存预热失败:', err.message);
        });
    }, Math.max(0, Number(delayMs) || 0));
    timer.unref?.();
    return timer;
}

function closeAllIndexStores() {
    for (const store of storesByUserDataDir.values()) {
        store.dispose();
    }
    storesByUserDataDir.clear();
}

/**
 * 供 HistoryMutationQueue 写完成钩子调用的实时同步入口（0 额外读盘，亚毫秒更新内存倒排桶）。
 */
function notifyTopicHistoryWritten({
    userDataDir,
    appDataDir = null,
    agentDir = null,
    groupDir = null,
    itemType,
    itemId,
    topicId,
    history,
} = {}) {
    if (!userDataDir || !itemId || !topicId || !Array.isArray(history)) return false;
    const store = getOrCreateIndex(userDataDir, { appDataDir, agentDir, groupDir });
    if (!store) return false;
    return store.upsertFromHistoryArray({ ownerType: itemType, ownerId: itemId, topicId, history });
}

/**
 * 实时抽取 TopicMessageAdmission 队列中尚未落盘的在途消息引用（保证连发秒点绝不漏算）。
 */
function collectAdmissionPendingRefs(topicAdmission, { hash, sourcePathKey, store }) {
    if (!topicAdmission || typeof topicAdmission.snapshot !== 'function') return [];
    let entries = [];
    try {
        entries = topicAdmission.snapshot() || [];
    } catch {
        return [];
    }
    const refs = [];
    for (const entry of entries) {
        const msg = entry?.message;
        const scope = entry?.scope;
        if (!msg || !scope?.itemId || !scope?.topicId || !Array.isArray(msg.attachments)) continue;
        const ownerType = store?.resolveOwnerType?.(scope.itemId, scope.itemType) || scope.itemType || 'agent';
        msg.attachments.forEach((att, attIdx) => {
            if (!attachmentMatchesQuery(att, { hash, sourcePathKey })) return;
            refs.push({
                ownerType,
                ownerId: scope.itemId,
                topicId: scope.topicId,
                messageId: msg.id || null,
                floorOrdinal: null,
                attachmentIndex: attIdx,
                attachmentName: att.name || att._fileManagerData?.name || '',
                fromAdmissionQueue: true,
            });
        });
    }
    return refs;
}

function mergeCommittedAndAdmissionRefs(committedRows, admissionRows) {
    if (!admissionRows || admissionRows.length === 0) return committedRows;
    const seen = new Set();
    for (const row of committedRows) {
        if (row.messageId) {
            seen.add(`${row.ownerId}::${row.topicId}::${row.messageId}::${row.attachmentIndex}`);
        }
    }
    const merged = [...committedRows];
    for (const row of admissionRows) {
        const dedupeKey = row.messageId
            ? `${row.ownerId}::${row.topicId}::${row.messageId}::${row.attachmentIndex}`
            : '';
        if (dedupeKey && seen.has(dedupeKey)) continue;
        merged.push(row);
    }
    return merged;
}

async function formatQueryResponse(matches, { store, maxSamples, engine, warmingUp = false }) {
    await store.ensureMetadataFresh();
    const topicMap = new Map();
    const enriched = matches.map((item) => {
        const ownerType = store.resolveOwnerType(item.ownerId, item.ownerType);
        const ownerName = store.ownerNames.get(`${ownerType}::${item.ownerId}`) || item.ownerId;
        const tKey = scopeKey(ownerType, item.ownerId, item.topicId);
        const topicTitle = store.topicTitles.get(tKey) || item.topicId;
        if (!topicMap.has(tKey)) {
            topicMap.set(tKey, {
                ownerType,
                ownerId: item.ownerId,
                ownerName,
                topicId: item.topicId,
                topicTitle,
                count: 0,
            });
        }
        topicMap.get(tKey).count += 1;
        return {
            ownerType,
            ownerId: item.ownerId,
            ownerName,
            topicId: item.topicId,
            topicTitle,
            messageId: item.messageId,
            floorOrdinal: item.floorOrdinal,
            attachmentIndex: item.attachmentIndex,
            attachmentName: item.attachmentName,
            ...(item.fromAdmissionQueue ? { fromAdmissionQueue: true } : {}),
        };
    });

    const limit = Math.max(1, Math.min(100, Number(maxSamples) || 20));
    return {
        success: true,
        totalTopics: topicMap.size,
        totalReferences: enriched.length,
        references: enriched.slice(0, limit),
        truncated: enriched.length > limit,
        topics: [...topicMap.values()],
        engine,
        warmingUp,
    };
}

/**
 * 统计指定 hash 或 sourcePath 在全库已落盘 + Admission 在途消息中的引用计数与明细。
 * 稳态耗时 < 0.1ms，无任何额外磁盘数据库文件。
 */
async function queryAttachmentReferences({
    userDataDir,
    appDataDir = null,
    agentDir = null,
    groupDir = null,
    topicAdmission = null,
    hash = '',
    sourcePath = '',
    currentScope = null,
    maxSamples = 20,
    preferFilesystemScan = false,
    waitForFullSync = true,
} = {}) {
    const normalizedHash = normalizeHash(hash);
    const sourcePathKey = normalizedHash ? '' : normalizePathKey(sourcePath);
    if (!normalizedHash && !sourcePathKey) {
        return {
            success: true,
            totalTopics: 0,
            totalReferences: 0,
            references: [],
            truncated: false,
            topics: [],
            engine: 'none',
            warmingUp: false,
        };
    }

    const store = getOrCreateIndex(userDataDir, { appDataDir, agentDir, groupDir });
    if (!store) {
        return {
            success: true,
            totalTopics: 0,
            totalReferences: 0,
            references: [],
            truncated: false,
            topics: [],
            engine: 'none',
            warmingUp: false,
        };
    }

    // 1. 始终先用 <1ms 校准当前打开的活跃话题（以真实 itemId 直达目录，兼容外部或测试直写文件）
    if (currentScope?.itemId && currentScope?.topicId) {
        await store.syncSingleTopicFromDisk(currentScope.itemType || 'agent', currentScope.itemId, currentScope.topicId);
    }

    // 2. 若纯内存全库索引尚未预热完（或调用方显式要求强制全库重扫），执行一次增量内存全同步
    if (preferFilesystemScan) {
        await store.warmupAll({ batchYield: 0, forceFull: true });
    } else if (!store.warmupCompleted) {
        if (waitForFullSync) {
            await store.warmupAll({ batchYield: 16 });
        } else {
            store.warmupAll({ batchYield: 16 }).catch(() => {});
        }
    }

    const refType = normalizedHash ? 'hash' : 'path';
    const refKey = normalizedHash || sourcePathKey;
    const committedRows = store.queryBuckets(refType, refKey);
    const admissionRows = collectAdmissionPendingRefs(topicAdmission, {
        hash: normalizedHash,
        sourcePathKey,
        store,
    });
    const mergedRows = mergeCommittedAndAdmissionRefs(committedRows, admissionRows);

    return await formatQueryResponse(mergedRows, {
        store,
        maxSamples,
        engine: 'memory-event-index',
        warmingUp: !store.warmupCompleted,
    });
}

async function refreshTopicInIndex({
    userDataDir,
    appDataDir = null,
    agentDir = null,
    groupDir = null,
    ownerType = 'agent',
    ownerId,
    topicId,
} = {}) {
    if (!userDataDir || !ownerId || !topicId) return false;
    const store = getOrCreateIndex(userDataDir, { appDataDir, agentDir, groupDir });
    if (!store) return false;
    return await store.syncSingleTopicFromDisk(ownerType, ownerId, topicId);
}

/**
 * 将全库（含前台/后台所有话题，排除 skipTopics）中引用 oldHash 的附件原子重绑到 updatedFileData（newHash）。
 * 全部写盘经主进程 HistoryMutationQueue.mutate 串行执行，彻底避免 CAS 冲突并自动触发内存索引实时刷新。
 */
async function cascadeRebindHashInBackgroundTopics({
    userDataDir,
    appDataDir = null,
    agentDir = null,
    groupDir = null,
    historyMutationQueue = null,
    oldHash,
    updatedFileData,
    skipTopics = [],
} = {}) {
    const normalizedOldHash = normalizeHash(oldHash);
    if (!normalizedOldHash || !updatedFileData || !userDataDir) {
        return { success: true, updatedTopics: 0, updatedMessages: 0, updatedAttachments: 0, touchedScopes: [] };
    }

    const store = getOrCreateIndex(userDataDir, { appDataDir, agentDir, groupDir });
    if (!store.warmupCompleted) {
        await store.warmupAll({ batchYield: 24 });
    } else {
        // 对尚未走过写入钩子的外部修改做一次快速增量校验，确保全库不漏话题
        await store.warmupAll({ batchYield: 24, forceFull: false });
    }

    const skipSet = new Set(
        (Array.isArray(skipTopics) ? skipTopics : [])
            .filter(item => item && (item.itemId || item.ownerId) && item.topicId)
            .map(item => {
                const oId = item.itemId || item.ownerId;
                const oType = store.resolveOwnerType(oId, item.itemType || item.ownerType || 'agent');
                return scopeKey(oType, oId, item.topicId);
            })
    );

    const refs = store.queryBuckets('hash', normalizedOldHash);
    const uniqueTopics = new Map();
    for (const ref of refs) {
        const ownerType = store.resolveOwnerType(ref.ownerId, ref.ownerType);
        const key = scopeKey(ownerType, ref.ownerId, ref.topicId);
        if (skipSet.has(key)) continue;
        if (!uniqueTopics.has(key)) {
            uniqueTopics.set(key, {
                itemType: ownerType,
                itemId: ref.ownerId,
                topicId: ref.topicId,
                historyPath: ref.historyPath || buildTopicHistoryPath(userDataDir, ref.ownerId, ref.topicId),
            });
        }
    }

    let updatedTopics = 0;
    let updatedMessages = 0;
    let updatedAttachments = 0;
    const touchedScopes = [];

    const transformHistory = (latest) => {
        if (!Array.isArray(latest)) return { next: latest, topicChanged: false, msgCount: 0, attCount: 0 };
        let topicChanged = false;
        let msgCount = 0;
        let attCount = 0;
        const next = latest.map(msg => {
            if (!Array.isArray(msg?.attachments) || msg.attachments.length === 0) return msg;
            let msgChanged = false;
            const nextAttachments = msg.attachments.map(att => {
                if (!attachmentMatchesQuery(att, { hash: normalizedOldHash, sourcePathKey: '' })) {
                    return att;
                }
                msgChanged = true;
                attCount += 1;
                return buildNormalizedReboundAttachment(att, updatedFileData);
            });
            if (!msgChanged) return msg;
            topicChanged = true;
            msgCount += 1;
            return { ...msg, attachments: nextAttachments };
        });
        return { next, topicChanged, msgCount, attCount };
    };

    for (const topic of uniqueTopics.values()) {
        try {
            let resultMeta = { topicChanged: false, msgCount: 0, attCount: 0 };
            let committedHistory = null;
            if (historyMutationQueue && typeof historyMutationQueue.mutate === 'function') {
                const res = await historyMutationQueue.mutate(
                    { itemId: topic.itemId, itemType: topic.itemType, topicId: topic.topicId },
                    (latest) => {
                        const transformed = transformHistory(latest);
                        resultMeta = transformed;
                        return transformed.topicChanged ? transformed.next : latest;
                    },
                    { requireExisting: true }
                );
                committedHistory = res?.history || null;
            } else if (topic.historyPath && await fs.pathExists(topic.historyPath)) {
                const latest = await fs.readJson(topic.historyPath);
                const transformed = transformHistory(latest);
                resultMeta = transformed;
                if (transformed.topicChanged) {
                    const tmpPath = `${topic.historyPath}.rebind-${process.pid}-${Date.now()}.tmp`;
                    await fs.writeJson(tmpPath, transformed.next, { spaces: 2 });
                    await fs.move(tmpPath, topic.historyPath, { overwrite: true });
                    committedHistory = transformed.next;
                }
            }
            if (resultMeta.topicChanged) {
                updatedTopics += 1;
                updatedMessages += resultMeta.msgCount;
                updatedAttachments += resultMeta.attCount;
                touchedScopes.push({
                    itemType: topic.itemType,
                    itemId: topic.itemId,
                    topicId: topic.topicId,
                });
                if (Array.isArray(committedHistory)) {
                    store.upsertFromHistoryArray({
                        ownerType: topic.itemType,
                        ownerId: topic.itemId,
                        topicId: topic.topicId,
                        history: committedHistory,
                        historyPath: topic.historyPath,
                    });
                } else {
                    await store.syncSingleTopicFromDisk(topic.itemType, topic.itemId, topic.topicId);
                }
            }
        } catch (error) {
            console.warn(
                `[AttachmentReferenceIndex] 级联重绑失败 (${topic.itemType}:${topic.itemId}/${topic.topicId}):`,
                error.message
            );
        }
    }

    return {
        success: true,
        updatedTopics,
        updatedMessages,
        updatedAttachments,
        touchedScopes,
    };
}

module.exports = {
    normalizeHash,
    normalizePathKey,
    extractHashFromAttachment,
    buildNormalizedReboundAttachment,
    queryAttachmentReferences,
    cascadeRebindHashInBackgroundTopics,
    scheduleBackgroundIndexWarmup,
    refreshTopicInIndex,
    notifyTopicHistoryWritten,
    cleanupLegacyDiskCacheFiles,
    closeAllIndexStores,
};
