const fs = require('fs-extra');
const path = require('path');
const { randomUUID } = require('crypto');
const topicOutline = require('./topicOutline');
const { createTopicHistoryCache } = require('./topicHistoryCache');
const { mergeStoppedReply } = require('./quitReplies');
const { PendingReplies } = require('./pendingReplies');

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

const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']); // Windows 上别的程序正开着文件
const QUIT_RETRY_MS = 100;
const MERGE_RETRY_MAX_MS = 30000;
const HELD_MS = 30000; // 窗口存终稿只要一瞬间；过了这么久还没存，就不再替它写
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const ASIDE_RETRY_MS = 200; // 另存没写上的回复时，新文件被杀毒或索引读着，最多等这么久
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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
 */
class HistoryMutationQueue {
    constructor({ userDataDir, fileWatcher = null, onActivity = null, onHistoryWritten = null, onTopicDeleted = null, topicHistoryCache = null, shared = false, logger = console } = {}) {
        if (!userDataDir) throw new TypeError('HistoryMutationQueue requires userDataDir');
        this.userDataDir = userDataDir;
        this.fileWatcher = fileWatcher;
        this.onActivity = onActivity;
        this.onHistoryWritten = typeof onHistoryWritten === 'function' ? onHistoryWritten : null;
        this.onTopicDeleted = onTopicDeleted;
        this.deletionWatchers = new Set();
        this.activityCache = new Map();
        this.topicHistoryCache = topicHistoryCache || createTopicHistoryCache({ maxEntries: 10 });
        this.logger = logger;
        this.queues = new Map();
        this.ownerBarriers = new Map();
        this.disposed = false;
        // 退出时用，见 quitReplies.js；前两个的键是历史文件路径，后两个是消息 ID。
        this.writing = new Map(); // 正在写的一份：{ descriptor, history, sequence, temp, done }
        this.waiting = new Map(); // 排着、还没开始写的改动
        this.held = new Map(); // 已生成、还没有人存上的终稿
        this.kept = new Map(); // 退出时要写进历史的回复
        this.pending = new PendingReplies({ userDataDir, logger, shared, getHistoryPath: (itemId, topicId) => this.getHistoryPath(itemId, topicId) });
        this.flushed = new Map(); // 退出时同步写过几次，见 enqueue
        this.merging = new Map(); // 本次运行里没存上、还在重试并回的：历史文件路径 → 定时器
        this.retryMs = 1000; // 第一次重试隔多久，之后加倍
        this.sequence = 0; // 分清整份保存与 held、补登记的先后
        this.quitting = false;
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
        const view = this.pending.view(historyPath, history);
        return view !== history && shouldClone ? clone(view) : view;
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
        const history = await this.readDisk(historyPath), view = this.pending.view(historyPath, history);
        return view === history ? history : clone(view);
    }

    /** 主进程自己核对用：带上还没并回的，但不算读者见过。话题已不在时返回 null。 */
    peek(descriptor) {
        return this.run(descriptor, async () => { // 排队：Windows 上文件正被读着就改不了名，会让同时进行的保存失败
            const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
            if (!await fs.pathExists(path.dirname(historyPath))) return null;
            return this.pending.merge(historyPath, await this.readDisk(historyPath));
        });
    }

    async readDisk(historyPath) {
        const history = await fs.readJson(historyPath);
        if (!Array.isArray(history)) throw new Error(`历史记录不是数组: ${historyPath}`);
        return history;
    }

    /** seen：算出 history 时的先后号，在它之后才登记的另存，这份历史里没有也不算用户删掉。 */
    async write(descriptor, history, { requireExisting = false, sequence = 0, seen = this.sequence } = {}) {
        if (!Array.isArray(history)) throw new TypeError('History must be an array');
        conversationKey(descriptor);
        const historyPath = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const job = { descriptor, history: this.withKept(historyPath, this.pending.fill(historyPath, history, seen)), sequence, seen: this.sequence,
            temp: null, renaming: false, done: false, lost: false, deferred: false };
        const pending = this.pending.of(historyPath); // 写的途中又另存的，这一份里没有
        this.writing.set(historyPath, job);
        try {
            await this.writeJob(job, historyPath, requireExisting);
            this.settleHeld(historyPath, job);
            this.pending.settle(historyPath, pending);
            return { success: true };
        } finally {
            if (this.writing.get(historyPath) === job) this.writing.delete(historyPath);
            if (job.deferred) this.flushForQuit();
        }
    }

    async writeJob(job, historyPath, requireExisting) {
        const { descriptor, history } = job;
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
        job.temp = tempPath;
        let writtenStamp;
        try {
            await fs.writeJson(tempPath, clone(history), { spaces: 2 });
            writtenStamp = await topicOutline.stat(tempPath).catch(() => null);
            await this.moveIntoPlace(job, historyPath);
        } catch (error) {
            await fs.remove(tempPath).catch(() => {});
            throw error;
        }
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

    async moveIntoPlace(job, historyPath) {
        const rename = async (from, to) => {
            job.renaming = true;
            try { return await fs.rename(from, to); }
            finally { job.renaming = false; }
        };
        for (;;) {
            if (job.lost) throw new Error('退出时历史文件一直被占，没能写上');
            if (job.done) return void await fs.remove(job.temp); // 退出时已同步写完
            try {
                // 同步改名当场见分晓，flushForQuit 就不会撞上还没落定的。
                if (this.quitting) return void fs.renameSync(job.temp, historyPath);
                return await rename(job.temp, historyPath);
            } catch (error) {
                // 退出期间文件被占时隔一会儿重试。
                if (!this.quitting || process.platform !== 'win32' || !LOCKED.has(error.code)) throw error;
                await wait(QUIT_RETRY_MS);
                this.fileWatcher?.signalInternalSave?.();
            }
        }
    }

    /** 排一项改动：history 是整份替换的内容；给了 apply 就由磁盘上的内容算出新的。排着的时候 flushForQuit 也能直接做完它。 */
    enqueue(descriptor, { history = null, apply = null, requireExisting }) {
        const file = this.getHistoryPath(descriptor.itemId, descriptor.topicId);
        const job = { descriptor, history, apply, sequence: history ? ++this.sequence : 0, result: null };
        const running = this.run(descriptor, async () => {
            try {
                if (job.result) return { success: true, history: job.result };
                if (apply && requireExisting && !await fs.pathExists(file)) throw new Error('HISTORY_DELETED');
                let next = history, seen = job.sequence, base;
                do { // 算的途中 flushForQuit 写过新内容，就按新内容重算
                    base = this.flushed.get(file);
                    if (apply) seen = this.sequence;
                    const current = apply && await this.read(descriptor);
                    if (job.result) return { success: true, history: job.result };
                    if (apply) next = await apply(current);
                    if (job.result) return { success: true, history: job.result };
                } while (apply && base !== this.flushed.get(file));
                next = clone(next);
                const writing = this.write(descriptor, next, { requireExisting, sequence: job.sequence, seen });
                this.forgetWaiting(file, job);
                return { ...await writing, history: next };
            } finally { this.forgetWaiting(file, job); }
        });
        if (this.disposed) return running;
        if (!this.waiting.has(file)) this.waiting.set(file, new Set());
        this.waiting.get(file).add(job);
        return running;
    }

    forgetWaiting(file, job) {
        const jobs = this.waiting.get(file);
        jobs?.delete(job);
        if (jobs?.size === 0) this.waiting.delete(file);
    }

    /**
     * 终稿已生成，存不存、怎么存还由窗口决定：主进程先留一份，只在退出时写。temporary：窗口迟迟不存就算了。
     * onSettled：已写进历史，或用户不要它了。
     */
    hold(scope, message, { temporary = false, onSettled = null } = {}) {
        if (this.quitting) return this.keep([{ scope, message, onSettled }]);
        const now = Date.now();
        for (const [id, entry] of this.held) if (entry.until < now) this.held.delete(id);
        this.held.set(message.id, { file: this.getHistoryPath(scope.itemId, scope.topicId), scope, message, onSettled,
            sequence: ++this.sequence, until: temporary ? now + HELD_MS : Infinity });
    }

    /** 用户放弃了没存上的这一条。 */
    discard(scope, messageId) {
        const held = this.held.get(messageId);
        if (held?.file !== this.getHistoryPath(scope.itemId, scope.topicId)) return;
        this.held.delete(messageId);
        held.onSettled?.();
    }

    /** 用户撤回了它。返回的函数把它放回来，供撤回失败时用。 */
    forget(messageId) {
        const held = this.held.get(messageId), kept = this.kept.get(messageId);
        this.held.delete(messageId);
        this.kept.delete(messageId);
        return () => {
            if (kept) this.keep([kept]);
            else if (held && this.quitting) this.keep([held]);
            else if (held) this.held.set(messageId, held);
        };
    }

    /** 存上了，或之后的整份保存已经不要它。 */
    settleHeld(file, { history, sequence }) {
        for (const [id, entry] of this.held) {
            if (entry.file !== file || !(sequence > entry.sequence || history.some(item => item?.id === id && !item.isThinking))) continue;
            this.held.delete(id);
            entry.onSettled?.();
        }
        for (const [id, entry] of this.kept) if (entry.file === file && history.some(item => item?.id === id)) entry.onSettled?.();
    }

    /** 退出开始后的每次写入都并入停下的回复，隐藏窗口的整份旧历史盖不掉它们。 */
    withKept(file, history) {
        for (const entry of this.kept.values()) if (entry.file === file) history = mergeStoppedReply(history, entry.message, entry.scope);
        return history;
    }

    keep(replies) {
        for (const { scope, message, onSettled } of replies) {
            if (!this.kept.has(message.id)) this.kept.set(message.id, { file: this.getHistoryPath(scope.itemId, scope.topicId), scope, message, onSettled });
        }
    }

    beginQuit(replies = []) {
        this.keep(replies);
        if (this.quitting) return;
        this.quitting = true;
        for (const { file, scope, message, onSettled, sequence, until } of this.held.values()) {
            // 后来的整份保存还没写完：里面没有它，说明窗口已经删掉。
            const dropped = [this.writing.get(file), ...this.waiting.get(file) ?? []]
                .some(job => job?.sequence > sequence && !job.history.some(item => item?.id === message.id));
            if (dropped) onSettled?.();
            else if (until >= Date.now()) this.keep([{ scope, message, onSettled }]);
        }
        this.held.clear();
    }

    /** 把还没进历史的回复写进去；都在就不写。 */
    async saveKept() {
        const scopes = new Map([...this.kept.values()].map(entry => [entry.file, entry.scope]));
        await Promise.all([...scopes].map(([file, scope]) => this.run(scope, async () => {
            if (!await fs.pathExists(file)) return;
            const history = await this.readDisk(file);
            if (this.withKept(file, history) !== history) await this.write(scope, history, { requireExisting: true, seen: -1 });
        })));
    }

    /** 把另存的并回这一份历史；写不上时抛错，另存留着。 */
    mergeFile(file, scope) {
        return this.run(scope, async () => {
            if (!this.pending.unmerged(file)) return;
            if (!await fs.pathExists(file)) {
                if (await this.isDeleted(scope)) this.pending.settle(file);
                return; // 话题还在、历史暂时不见，或已归档：先留着
            }
            const history = await this.readDisk(file), merged = this.pending.merge(file, history);
            if (merged === history) this.pending.settle(file);
            else await this.write(scope, merged, { requireExisting: true });
        });
    }

    /** 话题目录不在了，也不是归档或正在归档。读不到（被拒绝、网络盘断开）不算不在；前后都要看得到数据目录。 */
    async isDeleted({ itemId, topicId }) {
        const topic = path.dirname(this.getHistoryPath(itemId, topicId)), owner = path.dirname(path.dirname(topic));
        if (!await fs.pathExists(this.userDataDir)) return false;
        for (const kept of [topic, path.join(owner, 'archived-topics', topicId), path.join(owner, 'topic-archive-intents', `${topicId}.json`)]) {
            try { await fs.lstat(kept); return false; }
            catch (error) { if (error.code !== 'ENOENT') return false; }
        }
        return fs.pathExists(this.userDataDir);
    }

    /**
     * 本次运行里没存上、已另存成 file 的一条：当场登记，读取时带上，用户删掉就不再回来；能写时按时间并回，不用等重启。
     * onSettled：已并回，或用户、话题不要它了。应用正在退出时随最后几次写入一起写。
     */
    adopt({ scope, message, file, onSettled = null }) {
        if (this.disposed) return;
        if (this.quitting) return this.keep([{ scope, message, onSettled }]);
        const historyPath = this.getHistoryPath(scope.itemId, scope.topicId);
        this.pending.register(historyPath, { file, scope, replies: [message], served: false, sequence: ++this.sequence, onSettled });
        if (!this.merging.has(historyPath)) void this.mergeUntilDone(historyPath, scope, this.retryMs);
    }

    async mergeUntilDone(file, scope, delay) {
        this.merging.set(file, null);
        try { await this.mergeFile(file, scope); }
        catch (error) { this.logger.warn('[PendingReplies] 没存上的回复暂时还写不进去，稍后再试:', error.message); }
        if (this.disposed || this.quitting || !this.pending.unmerged(file)) return void this.merging.delete(file);
        const timer = setTimeout(() => void this.mergeUntilDone(file, scope, Math.min(delay * 2, MERGE_RETRY_MAX_MS)), delay);
        timer.unref?.();
        this.merging.set(file, timer);
    }

    /** 话题（不给 topicId 就是整个助手或群）已删除：没并回的、还没人存的都不要了。 */
    topicDeleted(descriptor) {
        const { itemId, topicId } = descriptor;
        const target = topicId ? this.getHistoryPath(itemId, topicId) : path.resolve(this.userDataDir, validateSegment(itemId)) + path.sep;
        const gone = file => (topicId ? file === target : file.startsWith(target));
        for (const file of [...this.pending.items.keys()]) if (gone(file)) this.pending.settle(file);
        for (const [id, entry] of this.held) {
            if (!gone(entry.file)) continue;
            this.held.delete(id);
            entry.onSettled?.();
        }
        this.onTopicDeleted?.(descriptor);
        for (const watcher of this.deletionWatchers) watcher(descriptor);
    }

    /** 话题删除后通知仍在为它生成的一方。返回取消函数。 */
    watchDeletion(watcher) {
        this.deletionWatchers.add(watcher);
        return () => this.deletionWatchers.delete(watcher);
    }

    /** 启动时调用：把上次退出没写上的回复并回历史。没并上的留着，读取时照样带上，下次写入或启动时再并。 */
    async mergePending() {
        // async：一份不合法时 run 会当场抛错，也只影响它自己。
        await Promise.all([...this.pending.items].map(async ([file, [{ scope }]]) => this.mergeFile(file, scope)).map(merging => merging.catch(error => this.logger.warn('[PendingReplies] 上次没写上的回复暂时没能并回，先留着:', error.message))));
    }

    async idle() {
        while (this.queues.size) await Promise.allSettled([...this.queues.values()]);
    }

    /**
     * 不等异步队列，把每个话题正在写的、排着的和停下的回复一次同步写完；可以重复调用，没有要写的就不写。
     * retryMs：文件被占时一共最多等多久，期间主进程不响应。last：之后不会再试，写不上的也清掉临时文件。
     * 返回是否都写上了。
     */
    flushForQuit({ retryMs = 0, last = false, quiet = false } = {}) {
        this.beginQuit();
        let complete = true;
        // 此后还可能有写入刚开始就随进程结束，别留下它们的临时文件。
        if (last) process.once('exit', () => {
            for (const { temp, renaming } of this.writing.values()) {
                try { if (temp && !renaming) fs.rmSync(temp, { force: true }); } catch { /* 留着也不影响历史 */ }
            }
        });
        const deadline = Date.now() + retryMs;
        const asideDeadline = Date.now() + Math.max(retryMs, ASIDE_RETRY_MS); // 各话题合计
        const files = new Map([...this.kept.values()].map(entry => [entry.file, entry.scope]));
        for (const [file, items] of this.pending.items) if (this.pending.unmerged(file)) files.set(file, items[0].scope);
        for (const [file, { descriptor }] of this.writing) files.set(file, descriptor);
        for (const [file, [{ descriptor }]] of this.waiting) files.set(file, descriptor);
        for (const [file, scope] of files) {
            const active = this.writing.get(file);
            const unwritten = active && !active.done;
            let disk, next;
            // 原文件写不进去：没写上的回复另存，下次启动并回。
            const setAside = () => {
                const lost = !disk ? this.pending.merge(file, [...this.kept.values()].filter(entry => entry.file === file).map(entry => entry.message))
                    : next.filter(item => item?.role === 'assistant' && item.id && !item.isThinking && !disk.some(old => old?.id === item.id && !old.isThinking));
                try { this.pending.add(file, scope, lost, asideDeadline); }
                catch (error) { this.logger.warn('[Quit] 没写上的回复也没能另存:', error.message); }
            };
            try {
                if (!fs.existsSync(file)) {
                    if (fs.existsSync(path.dirname(file)) || this.pending.unmerged(file)) setAside(); // 话题还在，历史暂时不见；或已归档，等恢复后并回
                    continue; // 话题已删除或还没建好
                }
                const current = JSON.parse(fs.readFileSync(file, 'utf8'));
                // 每一步之后，已登记的另存要么在 next 里，要么是读过它的人删掉的；最后清掉另存才不会丢。
                next = unwritten ? this.pending.fill(file, active.history, active.seen) : this.pending.merge(file, current);
                disk = current;
                const applied = [];
                for (const job of this.waiting.get(file) ?? []) {
                    if (job.result) continue;
                    try {
                        const result = job.apply ? job.apply(clone(next)) : job.history;
                        if (!Array.isArray(result)) { result?.catch?.(() => {}); continue; } // 异步算出的等不了
                        next = job.apply ? result : this.pending.fill(file, result, job.sequence);
                        applied.push(job);
                    } catch { /* 版本冲突等，由它自己报错 */ }
                }
                next = this.withKept(file, next);
                // 改名已经发出：临时文件没了就是落定了；还在就分不清是没改成还是没轮到。这时删临时文件，
                // 历史会跟着一起没了；抢先写，又会被它盖掉。所以先另存，等不到就等它落定后再写。
                const undecided = () => active?.renaming && fs.existsSync(active.temp);
                if (undecided()) {
                    setAside();
                    while (undecided() && Date.now() < deadline) sleepSync(5);
                    if (undecided()) {
                        active.deferred = true;
                        throw new Error('上一次写入还没落定');
                    }
                }
                if (next !== disk) {
                    this.writeSync(file, next, deadline, setAside);
                    this.flushed.set(file, (this.flushed.get(file) ?? 0) + 1);
                }
                this.pending.settle(file);
                if (active) active.done = true;
                for (const job of applied) job.result = next;
                this.topicHistoryCache?.invalidate(file);
            } catch (error) {
                complete = false;
                if (!quiet) this.logger.warn('[Quit] 同步保存历史失败:', error.message);
                setAside();
                if (last && unwritten && !active.renaming) active.lost = true;
            }
            // 不再需要的临时文件；改名已经发出的不能碰。
            if (active?.temp && !active.renaming && (active.done || active.lost)) {
                try { fs.rmSync(active.temp, { force: true }); } catch { /* 还在写，由它自己清掉 */ }
            }
        }
        return complete;
    }

    /** 正常退出放行前的最后一次补写：试一次、让出主线程、再试。主进程自己读到一半的句柄要让出后才关得上。 */
    async finishForQuit({ limitMs = 1000 } = {}) {
        const deadline = Date.now() + limitMs;
        while (Date.now() < deadline && !this.flushForQuit({ quiet: true })) await wait(50);
        this.flushForQuit({ last: true });
    }

    /** onBlocked：文件被占、改不了名时先调用一次，再重试到 deadline。 */
    writeSync(file, history, deadline, onBlocked) {
        const temp = `${file}.${process.pid}.quit.tmp`;
        try {
            this.fileWatcher?.signalInternalSave?.();
            fs.writeFileSync(temp, JSON.stringify(history, null, 2) + '\n');
            for (let blocked = false; ; blocked = true) {
                try { return fs.renameSync(temp, file); }
                catch (error) {
                    if (!LOCKED.has(error.code)) throw error;
                    // 主进程自己异步读到一半的句柄，同步等是等不来的，所以先另存再等。
                    if (!blocked) onBlocked();
                    if (Date.now() >= deadline) throw error;
                    sleepSync(50);
                }
            }
        } finally { fs.rmSync(temp, { force: true }); }
    }

    replace(descriptor, history, { requireExisting = false, expectedHistory } = {}) {
        descriptor = { ...descriptor };
        if (!Array.isArray(history)) throw new TypeError('History must be an array');
        const snapshot = clone(history);
        if (expectedHistory !== undefined && !Array.isArray(expectedHistory)) {
            throw new TypeError('Expected history must be an array');
        }
        const baseline = expectedHistory === undefined ? undefined : clone(expectedHistory);
        if (baseline === undefined) return this.enqueue(descriptor, { history: snapshot, requireExisting });
        return this.enqueue(descriptor, { history: snapshot, requireExisting, apply: current => {
            if (JSON.stringify(current) !== JSON.stringify(baseline)) {
                throw Object.assign(new Error('历史已被其他操作修改，请刷新后重试'), { code: 'HISTORY_CONFLICT' });
            }
            return snapshot;
        } });
    }

    mutate(descriptor, transform, { requireExisting = false } = {}) {
        descriptor = { ...descriptor };
        if (typeof transform !== 'function') {
            throw new TypeError('History mutation requires a transform');
        }
        return this.enqueue(descriptor, { apply: transform, requireExisting });
    }

    diagnostics() {
        return { disposed: this.disposed, pendingConversations: this.queues.size };
    }

    async dispose() {
        if (this.disposed) return;
        this.disposed = true;
        for (const timer of this.merging.values()) clearTimeout(timer);
        await Promise.allSettled([...this.queues.values(), ...this.ownerBarriers.values()]);
        this.queues.clear();
        this.ownerBarriers.clear();
        this.topicHistoryCache?.clear();
    }
}

module.exports = { HistoryMutationQueue, conversationKey };