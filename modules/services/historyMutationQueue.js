const fs = require('fs-extra');
const path = require('path');
const { randomUUID } = require('crypto');
const topicOutline = require('./topicOutline');
const { createTopicHistoryCache } = require('./topicHistoryCache');

// 同 sideChatHandlers.js 的 CHILD_ID_PATTERN
const SIDE_CHAT_CHILD_ID = /^sidechat_\d+_[0-9a-f]+$/;

function validateSegment(value) {
    if (typeof value !== 'string' || !value ||
        /[<>:"/\\|?*\x00-\x1f]/.test(value) ||
        value === '.' || value === '..' || /[. ]$/.test(value) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
        throw new TypeError('Invalid history path identifier');
    }
    return value;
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
 * 分界：注入了 core（coreHistoryWriter）时，单聊主话题与群聊话题已有的历史只由聊天核心写，
 * replace / mutate 化成核心的 history 命令并带上读到的版本；辅助对话（sidechat_ 开头）
 * 和“写入第一份历史”（文件还不存在）仍由这里写文件。
 */
class HistoryMutationQueue {
    constructor({ userDataDir, fileWatcher = null, onActivity = null, onHistoryWritten = null, topicHistoryCache = null, core = null, logger = console } = {}) {
        if (!userDataDir) throw new TypeError('HistoryMutationQueue requires userDataDir');
        this.userDataDir = userDataDir;
        this.fileWatcher = fileWatcher;
        this.core = core;
        this.onActivity = onActivity;
        this.onHistoryWritten = typeof onHistoryWritten === 'function' ? onHistoryWritten : null;
        this.activityCache = new Map();
        this.topicHistoryCache = topicHistoryCache || createTopicHistoryCache({ maxEntries: 10 });
        this.logger = logger;
        this.queues = new Map();
        this.ownerBarriers = new Map();
        this.disposed = false;
    }

    getHistoryPath(itemId, topicId) {
        return path.resolve(this.userDataDir, validateSegment(itemId), 'topics', validateSegment(topicId), 'history.json');
    }

    async getActivityTimes(itemId, topicIds) {
        if (!Array.isArray(topicIds)) throw new TypeError('Expected topic identifiers');
        const files = topicIds.map(id => this.getHistoryPath(itemId, id));
        const result = new Array(files.length);
        let next = 0;
        const readBatch = async () => {
            while (next < files.length) {
                const i = next++;
                const file = files[i];
                let time = 0;
                try {
                    const stat = await fs.stat(file);
                    const cached = this.activityCache.get(file);
                    if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) {
                        time = cached.time;
                    } else {
                        time = lastConversationTime(await fs.readJson(file));
                        this.activityCache.set(file, { mtime: stat.mtimeMs, size: stat.size, time });
                        if (this.activityCache.size > 4096) this.activityCache.delete(this.activityCache.keys().next().value);
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') this.logger.warn('Cannot read topic activity:', error.message);
                }
                result[i] = [topicIds[i], time];
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, files.length) }, readBatch));
        return result;
    }

    run(descriptor, operation) {
        if (this.disposed) return Promise.reject(new Error('HistoryMutationQueue is disposed'));
        conversationKey(descriptor);
        // Agent/Group 的存储路径没有类型层级，必须按真实文件串行。
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const key = process.platform === 'win32' ? historyPath.toLowerCase() : historyPath;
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
        const owner = path.resolve(this.userDataDir, validateSegment(itemId));
        return process.platform === 'win32' ? owner.toLowerCase() : owner;
    }

    runOwner(itemId, operation) {
        if (this.disposed) return Promise.reject(new Error('HistoryMutationQueue is disposed'));
        if (typeof operation !== 'function') throw new TypeError('Owner operation required');
        const owner = this.ownerKey(itemId);
        const previous = this.ownerBarriers.get(owner) || Promise.resolve();
        const prefix = owner + path.sep;
        const pending = [...this.queues].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task);
        // Snapshot prior writes before publishing the barrier: later topic writes
        // wait for us, never become dependencies of this owner operation.
        const current = Promise.all([previous, ...pending].map(task => task.catch(() => {}))).then(operation);
        this.ownerBarriers.set(owner, current);
        current.finally(() => {
            if (this.ownerBarriers.get(owner) === current) this.ownerBarriers.delete(owner);
        }).catch(() => {});
        return current.finally(() => {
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
            return this.topicHistoryCache?.invalidatePrefix(path.resolve(this.userDataDir, validateSegment(descriptor.itemId))) || 0;
        }
        return this.topicHistoryCache?.invalidate(this.getHistoryPath(descriptor.itemId, descriptor.topicId)) ? 1 : 0;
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
        if (this.fileWatcher) this.fileWatcher.signalInternalSave?.();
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
        this.activityCache.delete(historyPath);
        this.topicHistoryCache?.invalidate(historyPath);
        try {
            this.onActivity?.({ itemId: descriptor.itemId, itemType: descriptor.itemType || 'agent',
                topicId: descriptor.topicId, time: lastConversationTime(history) });
        } catch (error) {
            this.logger.warn('Cannot notify topic activity:', error.message);
        }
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

    /** 这次写入是否归聊天核心：单聊主话题或群聊话题、历史文件已在。 */
    async ownedByCore(descriptor, requireExisting) {
        if (!this.core || !['agent', 'group'].includes(descriptor.itemType || 'agent')
            || descriptor.topicId.startsWith('sidechat_')) return false;
        return requireExisting || fs.pathExists(this.getHistoryPath(descriptor.itemId, descriptor.topicId));
    }

    async commitToCore(descriptor, commit) {
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        this.fileWatcher?.signalInternalSave?.();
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
        await Promise.allSettled([...this.queues.values(), ...this.ownerBarriers.values()]);
        this.queues.clear();
        this.ownerBarriers.clear();
        this.topicHistoryCache?.clear();
    }
}

module.exports = { HistoryMutationQueue, conversationKey };