const fs = require('fs-extra');
const path = require('path');
const { randomUUID } = require('crypto');
const topicOutline = require('./topicOutline');
const { createTopicHistoryCache } = require('./topicHistoryCache');

// 同 sideChatHandlers.js 的 CHILD_ID_PATTERN
const SIDE_CHAT_CHILD_ID = /^sidechat_\d+_[0-9a-f]+$/;
const CHILD_MARKER_FILE = 'sidechat-child.json';
const SIDE_CHAT_METADATA_FILE = 'sidechat-metadata.json';
const ACTIVITY_CACHE_MAX_ENTRIES = 4096;
const ACTIVITY_READ_CONCURRENCY = 4;
const SIDE_CHAT_SCAN_CONCURRENCY = 8;

function validateSegment(value) {
    if (typeof value !== 'string' || !value ||
        /[<>:"/\\|?*\x00-\x1f]/.test(value) ||
        value === '.' || value === '..' || /[. ]$/.test(value) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
        throw new TypeError('Invalid history path identifier');
    }
    return value;
}

function isValidSegment(value) {
    if (typeof value !== 'string' || !value) return false;
    try {
        validateSegment(value);
        return true;
    } catch {
        return false;
    }
}

function normalizeCacheKey(filePath) {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function isExistingDirectory(dirPath) {
    try {
        const stat = await fs.stat(dirPath);
        return stat.isDirectory();
    } catch {
        return false;
    }
}

async function isRealDirectory(dirPath) {
    try {
        const stat = await fs.lstat(dirPath);
        return stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
        return false;
    }
}

async function isRealFile(filePath) {
    try {
        const stat = await fs.lstat(filePath);
        return stat.isFile() && !stat.isSymbolicLink();
    } catch {
        return false;
    }
}

async function runWithConcurrency(items, limit, worker) {
    if (items.length === 0) return;
    let next = 0;
    const workerCount = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (next < items.length) {
            const index = next++;
            await worker(items[index], index);
        }
    }));
}

function conversationKey({ itemId, itemType = 'agent', topicId }) {
    validateSegment(itemId);
    validateSegment(topicId);
    if (!['agent', 'group'].includes(itemType)) {
        throw new TypeError('Invalid history item type');
    }
    return `${itemType}:${itemId}/topic:${topicId}`;
}

function lastConversationTime(history) {
    if (!Array.isArray(history)) return 0;
    let latest = 0;
    for (const message of history) {
        if (!message || message.isThinking || !['user', 'assistant'].includes(message.role)) continue;
        const raw = message.timestamp;
        const time = Number.isFinite(Number(raw)) ? Number(raw) : Date.parse(raw);
        // Undated legacy messages still rank above empty topics.
        latest = Math.max(latest, Number.isFinite(time) && time > 0 ? time : 1);
    }
    return latest;
}

function clone(value) {
    return typeof structuredClone === 'function'
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value));
}

/**
 * 主进程侧话题历史写入权威。
 *
 * 同一个 item/topic 的所有操作按队列串行执行；mutate 会在队列内部
 * 重新读取磁盘上的最新历史，避免多个 mutate 操作之间丢失更新。
 * replace 保留完整替换语义：旧快照仍可能覆盖并发消息，调用方必须
 * 另行提供版本校验或基于最新历史的变更意图。此队列不提供跨进程锁。
 *
 * 分界：注入了 core（coreHistoryWriter）时，单聊话题（含 sidechat_ 开头的辅助对话）与群聊话题已有的历史只由聊天核心写，
 * replace / mutate 化成核心的 history 命令并带上读到的版本；“写入第一份历史”（文件还不存在）
 * 仍由这里写文件。
 */
class HistoryMutationQueue {
    constructor({ userDataDir, onActivity = null, onHistoryWritten = null, topicHistoryCache = null, core = null, logger = console } = {}) {
        if (!userDataDir) throw new TypeError('HistoryMutationQueue requires userDataDir');
        this.userDataDir = userDataDir;
        this.core = core;
        this.onActivity = onActivity;
        this.onHistoryWritten = typeof onHistoryWritten === 'function' ? onHistoryWritten : null;
        this.activityCache = new Map();
        this.activityPublishChains = new Map();
        this.pendingCoreActivity = new Map();
        this.stopWatchingChatCore = null;
        this.topicHistoryCache = topicHistoryCache || createTopicHistoryCache({ maxEntries: 10 });
        this.logger = logger;
        this.queues = new Map();
        this.ownerBarriers = new Map();
        this.disposed = false;
    }

    getHistoryPath(itemId, topicId) {
        return path.resolve(this.userDataDir, validateSegment(itemId), 'topics', validateSegment(topicId), 'history.json');
    }

    deleteActivityCache(filePath) {
        if (!filePath) return false;
        return this.activityCache.delete(normalizeCacheKey(filePath));
    }

    invalidateActivityCachePrefix(dirPrefix) {
        if (!dirPrefix) return 0;
        const normalized = normalizeCacheKey(dirPrefix);
        const prefix = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
        let removed = 0;
        for (const key of [...this.activityCache.keys()]) {
            if (key === normalized || key.startsWith(prefix)) {
                if (this.activityCache.delete(key)) removed += 1;
            }
        }
        return removed;
    }

    async readHistoryActivityTime(filePath, { rejectSymlink = false } = {}) {
        const cacheKey = normalizeCacheKey(filePath);
        try {
            const stat = rejectSymlink ? await fs.lstat(filePath) : await fs.stat(filePath);
            if (rejectSymlink && (stat.isSymbolicLink() || !stat.isFile())) {
                this.activityCache.delete(cacheKey);
                return 0;
            }
            const cached = this.activityCache.get(cacheKey);
            if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
                return cached.time;
            }
            const parsed = await fs.readJson(filePath);
            if (!Array.isArray(parsed)) {
                this.activityCache.delete(cacheKey);
                this.logger.warn('Cannot read topic activity: history is not an array');
                return 0;
            }
            const time = lastConversationTime(parsed);
            this.activityCache.set(cacheKey, { mtime: stat.mtimeMs, size: stat.size, time });
            if (this.activityCache.size > ACTIVITY_CACHE_MAX_ENTRIES) {
                this.activityCache.delete(this.activityCache.keys().next().value);
            }
            return time;
        } catch (error) {
            this.activityCache.delete(cacheKey);
            if (error?.code !== 'ENOENT') {
                this.logger.warn('Cannot read topic activity:', error?.message || String(error));
            }
            return 0;
        }
    }

    async inspectSideChatDir(itemId, topicId, topicDir) {
        const markerPath = path.join(topicDir, CHILD_MARKER_FILE);
        if (!await isRealFile(markerPath)) return { isSideChat: false, parentTopicId: null };
        if (!await isRealDirectory(topicDir)) return { isSideChat: false, parentTopicId: null };

        let marker;
        try {
            marker = await fs.readJson(markerPath);
        } catch {
            return { isSideChat: false, parentTopicId: null };
        }
        if (!marker || typeof marker !== 'object' ||
            marker.schemaVersion !== 1 || marker.ephemeral !== true ||
            (marker.agentId && marker.agentId !== itemId) ||
            (marker.topicId && marker.topicId !== topicId)) {
            return { isSideChat: false, parentTopicId: null };
        }

        let candidate = marker.parentTopicId;
        if (!candidate) {
            const metadataPath = path.join(topicDir, SIDE_CHAT_METADATA_FILE);
            if (await isRealFile(metadataPath)) {
                try {
                    const meta = await fs.readJson(metadataPath);
                    if (meta && typeof meta === 'object' && meta.schemaVersion === 1 &&
                        (!meta.parent?.itemId || meta.parent.itemId === itemId)) {
                        candidate = meta.parent?.topicId;
                    }
                } catch {}
            }
        }
        const parentTopicId = isValidSegment(candidate) && candidate !== topicId ? candidate : null;
        return { isSideChat: true, parentTopicId };
    }

    async scanSideChatsByParent(itemId, targetParentIds = null) {
        const byParent = new Map();
        const topicsDir = path.resolve(this.userDataDir, itemId, 'topics');
        let entries;
        try {
            entries = await fs.readdir(topicsDir, { withFileTypes: true });
        } catch {
            return byParent;
        }

        // 仅拦截 topicsDir 内部相对子路径软链接，不误杀 USER_DATA_DIR / 挂载目录本身的合法祖先软链接；
        // 按 sidechat_ 前缀预过滤，避免对大量普通 topic_* 目录逐个做 lstat
        const candidateDirs = entries.filter(
            entry => entry.isDirectory() && !entry.isSymbolicLink() &&
                entry.name.startsWith('sidechat_') && isValidSegment(entry.name)
        );
        await runWithConcurrency(candidateDirs, SIDE_CHAT_SCAN_CONCURRENCY, async entry => {
            const topicDir = path.join(topicsDir, entry.name);
            const info = await this.inspectSideChatDir(itemId, entry.name, topicDir);
            if (!info.isSideChat || !info.parentTopicId) return;
            if (targetParentIds && !targetParentIds.has(info.parentTopicId)) return;
            let list = byParent.get(info.parentTopicId);
            if (!list) {
                list = [];
                byParent.set(info.parentTopicId, list);
            }
            list.push(path.join(topicDir, 'history.json'));
        });
        return byParent;
    }

    async computeEffectiveTopicActivity(itemId, topicId, itemType) {
        const historyPath = this.getHistoryPath(itemId, topicId);
        if (itemType === 'group') {
            return this.readHistoryActivityTime(historyPath);
        }
        if (!await isExistingDirectory(path.dirname(historyPath))) return null;

        const sideChatsByParent = await this.scanSideChatsByParent(itemId, new Set([topicId]));
        const readTasks = [
            { file: historyPath, rejectSymlink: false },
            ...(sideChatsByParent.get(topicId) || []).map(file => ({ file, rejectSymlink: true })),
        ];
        let effectiveTime = 0;
        await runWithConcurrency(readTasks, ACTIVITY_READ_CONCURRENCY, async task => {
            const time = await this.readHistoryActivityTime(task.file, { rejectSymlink: task.rejectSymlink });
            if (time > effectiveTime) effectiveTime = time;
        });
        return effectiveTime;
    }

    enqueueActivityPublish({ itemId, itemType = 'agent', topicId }) {
        if (this.disposed || typeof this.onActivity !== 'function') return Promise.resolve();
        conversationKey({ itemId, itemType, topicId });
        const chainKey = `${itemType}:${normalizeCacheKey(this.getHistoryPath(itemId, topicId))}`;
        const previous = this.activityPublishChains.get(chainKey) || Promise.resolve();
        // 单向串行发布链：仅只读盘+发射事件，绝不反调 run()/runOwner()，并在链回调内实时重算最新盘态
        const current = previous.catch(() => {}).then(async () => {
            if (this.disposed || typeof this.onActivity !== 'function') return;
            const time = await this.computeEffectiveTopicActivity(itemId, topicId, itemType);
            if (time === null || this.disposed || typeof this.onActivity !== 'function') return;
            this.onActivity({ itemId, itemType, topicId, time });
        }).catch(error => {
            this.logger.warn('Cannot notify topic activity:', error?.message || String(error));
        });
        this.activityPublishChains.set(chainKey, current);
        current.finally(() => {
            if (this.activityPublishChains.get(chainKey) === current) {
                this.activityPublishChains.delete(chainKey);
            }
        }).catch(() => {});
        return current;
    }

    async publishActivityAfterWrite(descriptor) {
        if (this.disposed || typeof this.onActivity !== 'function') return;
        const itemType = descriptor.itemType || 'agent';
        let targetTopicId = descriptor.topicId;
        let targetItemType = itemType;
        if (itemType === 'agent') {
            const topicDir = path.dirname(this.getHistoryPath(descriptor.itemId, descriptor.topicId));
            const info = await this.inspectSideChatDir(descriptor.itemId, descriptor.topicId, topicDir);
            if (info.isSideChat || SIDE_CHAT_CHILD_ID.test(descriptor.topicId)) {
                if (!info.parentTopicId) return;
                targetTopicId = info.parentTopicId;
                targetItemType = 'agent';
            }
        }
        await this.enqueueActivityPublish({
            itemId: descriptor.itemId,
            itemType: targetItemType,
            topicId: targetTopicId,
        });
    }

    refreshTopicActivity(itemId, topicId, { itemType = 'agent' } = {}) {
        conversationKey({ itemId, itemType, topicId });
        return this.enqueueActivityPublish({ itemId, itemType, topicId });
    }

    watchChatCore(chatCore) {
        if (this.stopWatchingChatCore) {
            this.stopWatchingChatCore();
            this.stopWatchingChatCore = null;
        }
        if (this.disposed || typeof chatCore?.onFrame !== 'function') return () => {};
        const rawStop = chatCore.onFrame(frame => {
            if (this.disposed || !frame || typeof frame !== 'object') return;
            const seen = new Set();
            const topics = [];
            if (Array.isArray(frame.changes)) {
                for (const change of frame.changes) {
                    if (change?.topic) topics.push(change.topic);
                }
            }
            if (Array.isArray(frame.reread)) {
                for (const topic of frame.reread) {
                    if (topic) topics.push(topic);
                }
            }
            for (const topic of topics) {
                if (!topic || typeof topic !== 'object') continue;
                if (topic.ownerType !== 'agent') continue;
                if (!isValidSegment(topic.ownerId)) continue;
                if (typeof topic.topicId !== 'string' || !SIDE_CHAT_CHILD_ID.test(topic.topicId)) continue;
                const dedupeKey = `${topic.ownerId}\0${topic.topicId}`;
                if (seen.has(dedupeKey)) continue;
                seen.add(dedupeKey);
                const historyPath = this.getHistoryPath(topic.ownerId, topic.topicId);
                this.deleteActivityCache(historyPath);
                this.topicHistoryCache?.invalidate(historyPath);
                const owner = this.ownerKey(topic.ownerId);
                const task = Promise.resolve()
                    .then(() => this.publishActivityAfterWrite({
                        itemId: topic.ownerId,
                        itemType: 'agent',
                        topicId: topic.topicId,
                    }))
                    .catch(error => {
                        this.logger.warn('Cannot publish chat core side-chat activity:', error?.message || String(error));
                    });
                this.pendingCoreActivity.set(task, owner);
                task.finally(() => {
                    this.pendingCoreActivity.delete(task);
                });
            }
        });
        let stopped = false;
        const unsubscribe = () => {
            if (stopped) return;
            stopped = true;
            if (this.stopWatchingChatCore === unsubscribe) {
                this.stopWatchingChatCore = null;
            }
            if (typeof rawStop === 'function') rawStop();
        };
        this.stopWatchingChatCore = unsubscribe;
        return unsubscribe;
    }

    async getActivityTimes(itemId, topicIds) {
        if (!Array.isArray(topicIds)) throw new TypeError('Expected topic identifiers');
        validateSegment(itemId);
        const mainFiles = topicIds.map(id => this.getHistoryPath(itemId, id));
        if (topicIds.length === 0) return [];

        const requestedSet = new Set(topicIds);
        const sideChatsByParent = await this.scanSideChatsByParent(itemId, requestedSet);

        const readOptionsByFile = new Map();
        for (const file of mainFiles) readOptionsByFile.set(file, false);
        for (const childFiles of sideChatsByParent.values()) {
            for (const file of childFiles) {
                if (!readOptionsByFile.has(file)) readOptionsByFile.set(file, true);
            }
        }

        const timeByFile = new Map();
        await runWithConcurrency([...readOptionsByFile.entries()], ACTIVITY_READ_CONCURRENCY, async ([file, rejectSymlink]) => {
            timeByFile.set(file, await this.readHistoryActivityTime(file, { rejectSymlink }));
        });

        return topicIds.map((topicId, index) => {
            let effectiveTime = timeByFile.get(mainFiles[index]) || 0;
            const childFiles = sideChatsByParent.get(topicId);
            if (childFiles) {
                for (const childFile of childFiles) {
                    effectiveTime = Math.max(effectiveTime, timeByFile.get(childFile) || 0);
                }
            }
            return [topicId, effectiveTime];
        });
    }

    run(descriptor, operation) {
        if (this.disposed) return Promise.reject(new Error('HistoryMutationQueue is disposed'));
        conversationKey(descriptor);
        // Agent/Group 的存储路径没有类型层级，必须按真实文件串行。
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const key = normalizeCacheKey(historyPath);
        const previous = this.queues.get(key) || Promise.resolve();
        const owner = this.ownerKey(descriptor.itemId);
        const barrier = this.ownerBarriers.get(owner) || Promise.resolve();
        const current = Promise.all([previous.catch(() => {}), barrier.catch(() => {})]).then(operation);
        this.queues.set(key, current);
        current.finally(() => {
            if (this.queues.get(key) === current) this.queues.delete(key);
        }).catch(() => {});
        return current;
    }

    ownerKey(itemId) {
        return normalizeCacheKey(path.resolve(this.userDataDir, validateSegment(itemId)));
    }

    runOwner(itemId, operation) {
        if (this.disposed) return Promise.reject(new Error('HistoryMutationQueue is disposed'));
        if (typeof operation !== 'function') throw new TypeError('Owner operation required');
        const owner = this.ownerKey(itemId);
        const previous = this.ownerBarriers.get(owner) || Promise.resolve();
        const prefix = owner + path.sep;
        const pending = [
            ...[...this.queues].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task),
            ...[...this.pendingCoreActivity].filter(([, taskOwner]) => taskOwner === owner).map(([task]) => task),
            ...[...this.activityPublishChains]
                .filter(([key]) => key.startsWith(`agent:${prefix}`) || key.startsWith(`group:${prefix}`))
                .map(([, task]) => task),
        ];
        // Snapshot prior writes and in-flight publishes before publishing the barrier:
        // later topic writes wait for us, never become dependencies of this owner operation.
        const current = Promise.all([previous, ...pending].map(task => task.catch(() => {}))).then(operation);
        this.ownerBarriers.set(owner, current);
        current.finally(() => {
            if (this.ownerBarriers.get(owner) === current) this.ownerBarriers.delete(owner);
        }).catch(() => {});
        return current.finally(() => {
            this.invalidateActivityCachePrefix(owner);
            this.topicHistoryCache?.invalidatePrefix(owner);
        });
    }

    async readCached(descriptor, { clone: shouldClone = true } = {}) {
        conversationKey(descriptor);
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const history = await this.topicHistoryCache.read(historyPath, { clone: shouldClone });
        if (!Array.isArray(history)) throw new Error(`历史记录不是数组: ${historyPath}`);
        return history;
    }

    invalidateCache(descriptor) {
        if (!descriptor?.itemId) return 0;
        if (!descriptor.topicId) {
            const ownerDir = path.resolve(this.userDataDir, validateSegment(descriptor.itemId));
            this.invalidateActivityCachePrefix(ownerDir);
            return this.topicHistoryCache?.invalidatePrefix(ownerDir) || 0;
        }
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        this.deleteActivityCache(historyPath);
        return this.topicHistoryCache?.invalidate(historyPath) ? 1 : 0;
    }

    async read(descriptor) {
        conversationKey(descriptor);
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        if (!await fs.pathExists(historyPath)) return [];
        const history = await fs.readJson(historyPath);
        if (!Array.isArray(history)) throw new Error(`历史记录不是数组: ${historyPath}`);
        return history;
    }

    async write(descriptor, history, { requireExisting = false } = {}) {
        if (!Array.isArray(history)) throw new TypeError('History must be an array');
        conversationKey(descriptor);
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        // Also guard late writers that were admitted before the directory moved.
        const owner = path.dirname(path.dirname(path.dirname(historyPath)));
        if (!descriptor.topicId.startsWith('sidechat_')) {
            const assertAbsent = async (target, code, message) => {
                try { await fs.lstat(target); }
                catch (error) { if (error.code === 'ENOENT') return; throw error; }
                throw Object.assign(new Error(message), { code });
            };
            await assertAbsent(path.join(owner, 'topic-archive-intents', `${descriptor.topicId}.json`),
                'TOPIC_ARCHIVE_PENDING', '话题正在归档或恢复；请稍后重试');
            await assertAbsent(path.join(owner, 'topic-archive-tombstones', `${descriptor.topicId}.json`),
                'HISTORY_DELETED', '话题已永久删除');
            await assertAbsent(path.join(owner, 'archived-topics', descriptor.topicId),
                'TOPIC_ARCHIVED', '话题已归档；请先在桌面恢复');
        }
        const tempPath = `${historyPath}.${process.pid}.${randomUUID()}.tmp`;
        // 辅助对话的子话题目录只由 side-chat:create-child 建（带标记文件）。目录没了说明它已被删除
        // （父话题或助手被删时，流式回复被取消后还会存一次）；这时不能顺手把目录建回来，
        // 否则会留下没有标记、谁也删不掉也列不出来的孤儿目录
        if (SIDE_CHAT_CHILD_ID.test(descriptor.topicId) && !await fs.pathExists(path.dirname(historyPath))) {
            throw new Error('SIDE_CHAT_CHILD_DELETED');
        }
        if (requireExisting) {
            if (!await fs.pathExists(historyPath)) throw new Error('HISTORY_DELETED');
        } else {
            await fs.ensureDir(path.dirname(historyPath));
        }
        let writtenStamp;
        try {
            await fs.writeJson(tempPath, clone(history), { spaces: 2 });
            writtenStamp = await topicOutline.stat(tempPath).catch(() => null);
            await fs.rename(tempPath, historyPath);
        } catch (error) {
            await fs.remove(tempPath).catch(() => {});
            throw error;
        }
        await this.published(descriptor, history, historyPath, writtenStamp);
        return { success: true };
    }

    /** 历史已经换成 history 之后的附带更新：大纲、活动时间、缓存与写入钩子。 */
    async published(descriptor, history, historyPath, writtenStamp = null) {
        try {
            const current = await topicOutline.stat(historyPath);
            // rename may change ctime; inode, size and mtime identify our committed temp file.
            if (writtenStamp && current.split(':').slice(0, 3).join(':') === writtenStamp.split(':').slice(0, 3).join(':')) {
                const prior = await topicOutline.cached(historyPath);
                await topicOutline.publish(historyPath, current, topicOutline.project(history, prior?.rows));
            } else await topicOutline.readOutline(historyPath);
        }
        catch (error) { this.logger.warn('Topic outline deferred:', error.message); }
        const cacheKey = normalizeCacheKey(historyPath);
        try {
            const stat = await fs.stat(historyPath);
            this.activityCache.set(cacheKey, {
                mtime: stat.mtimeMs,
                size: stat.size,
                time: lastConversationTime(history),
            });
            if (this.activityCache.size > ACTIVITY_CACHE_MAX_ENTRIES) {
                this.activityCache.delete(this.activityCache.keys().next().value);
            }
        } catch {
            this.activityCache.delete(cacheKey);
        }
        this.topicHistoryCache?.invalidate(historyPath);
        await this.publishActivityAfterWrite(descriptor);
        try {
            this.onHistoryWritten?.({
                itemId: descriptor.itemId,
                itemType: descriptor.itemType || 'agent',
                topicId: descriptor.topicId,
                history,
                historyPath,
            });
        } catch (error) {
            this.logger.warn('Cannot notify history written hook:', error.message);
        }
    }

    /** 这次写入是否归聊天核心：单聊话题（辅助对话的子话题也是）或群聊话题、历史文件已在。 */
    async ownedByCore(descriptor, requireExisting) {
        if (!this.core || !['agent', 'group'].includes(descriptor.itemType || 'agent')) return false;
        return requireExisting || fs.pathExists(this.getHistoryPath(descriptor.itemId, descriptor.topicId));
    }

    async commitToCore(descriptor, commit) {
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const history = await commit(historyPath);
        await this.published(descriptor, history, historyPath);
        return { success: true, history };
    }

    replace(descriptor, history, { requireExisting = false, expectedHistory } = {}) {
        descriptor = { ...descriptor };
        if (!Array.isArray(history)) throw new TypeError('History must be an array');
        const snapshot = clone(history);
        if (expectedHistory !== undefined && !Array.isArray(expectedHistory)) {
            throw new TypeError('Expected history must be an array');
        }
        const baseline = expectedHistory === undefined ? undefined : clone(expectedHistory);
        return this.run(descriptor, async () => {
            if (await this.ownedByCore(descriptor, requireExisting)) {
                return this.commitToCore(descriptor, async historyPath => {
                    await this.core.replace(descriptor, historyPath, snapshot, { expectedHistory: baseline });
                    return snapshot;
                });
            }
            if (baseline !== undefined) {
                if (requireExisting && !await fs.pathExists(this.getHistoryPath(descriptor.itemId, descriptor.topicId))) {
                    throw new Error('HISTORY_DELETED');
                }
                const current = await this.read(descriptor);
                if (JSON.stringify(current) !== JSON.stringify(baseline)) {
                    throw Object.assign(new Error('历史已被其他操作修改，请刷新后重试'), { code: 'HISTORY_CONFLICT' });
                }
            }
            const result = await this.write(descriptor, snapshot, { requireExisting });
            return { ...result, history: snapshot };
        });
    }

    mutate(descriptor, transform, { requireExisting = false } = {}) {
        descriptor = { ...descriptor };
        if (typeof transform !== 'function') {
            throw new TypeError('History mutation requires a transform');
        }
        return this.run(descriptor, async () => {
            if (await this.ownedByCore(descriptor, requireExisting)) {
                return this.commitToCore(descriptor, async historyPath => (
                    await this.core.mutate(descriptor, historyPath, transform)).history);
            }
            if (requireExisting && !await fs.pathExists(this.getHistoryPath(descriptor.itemId, descriptor.topicId))) {
                throw new Error('HISTORY_DELETED');
            }
            const current = await this.read(descriptor);
            const next = await transform(clone(current));
            const snapshot = clone(next);
            const result = await this.write(descriptor, snapshot, { requireExisting });
            return { ...result, history: snapshot };
        });
    }

    diagnostics() {
        return { disposed: this.disposed, pendingConversations: this.queues.size };
    }

    async dispose() {
        if (this.disposed) return;
        this.disposed = true;
        if (this.stopWatchingChatCore) {
            this.stopWatchingChatCore();
            this.stopWatchingChatCore = null;
        }
        await Promise.allSettled([...this.queues.values(), ...this.ownerBarriers.values(), ...this.pendingCoreActivity.keys()]);
        await Promise.allSettled([...this.activityPublishChains.values()]);
        this.queues.clear();
        this.ownerBarriers.clear();
        this.pendingCoreActivity.clear();
        this.activityPublishChains.clear();
        this.activityCache.clear();
        this.topicHistoryCache?.clear();
    }
}

module.exports = { HistoryMutationQueue, conversationKey, validateSegment, SIDE_CHAT_CHILD_ID };