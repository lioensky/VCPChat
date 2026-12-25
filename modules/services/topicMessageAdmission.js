'use strict';

const { randomUUID } = require('crypto');
const { conversationKey } = require('./historyMutationQueue');

const copy = value => structuredClone(value);

/**
 * 群聊话题的排队与占用。单聊话题由聊天核心负责，不经过这里（见 topicSubmission.js）。
 * Admission controls WHEN an external message enters history.
 * commit must append/upsert by message.id against latest history, never replace
 * a renderer snapshot. advance must return after accepting the request, NOT
 * after generation; the generation owner releases its lease after durable save.
 * store.save is an atomic durable replacement; store.load returns an array.
 */
/** 拒绝时的界面说明；代码只供程序判断。 */
const REFUSALS = {
    TOPIC_BUSY: '这个话题正在生成回复，请等它结束',
    MESSAGES_PENDING: '这个话题还有暂挂消息，请先点“继续”或“×”处理',
    ALREADY_COMMITTED: '这条消息已写入聊天记录，不能再撤回',
    NOT_PENDING: '这条消息已不在排队中',
    NOT_UNCONFIRMED: '这一轮不需要核对',
    VERIFICATION_UNAVAILABLE: '暂时无法核对聊天记录',
    STALE_LEASE: '这一轮已经结束',
    UNSAVED_TERMINAL: '回复尚未保存，话题保持占用',
    NO_WAITING_SPEAKER: '没有等待接续的发言',
    HANDOFF_CANCELLED: '接续的发言已取消',
};
const refuse = (code, error = REFUSALS[code]) => ({ success: false, code, error });

class TopicMessageAdmission {
    constructor({ commit, advance, validate, store, publish = null, logger = console,
        maxAutoRounds = 8, verifyTerminal = null } = {}) {
        if (typeof commit !== 'function' || typeof validate !== 'function'
            || !store?.load || !store?.save) {
            throw new TypeError('Admission requires commit, validate and durable store');
        }
        this.commit = commit;
        this.advance = advance;
        this.verifyTerminal = verifyTerminal;
        this.validate = validate;
        this.store = store;
        this.publish = publish;
        this.logger = logger;
        this.maxAutoRounds = Math.max(1, Number(maxAutoRounds) || 8);
        this.entries = [];
        this.standaloneLeases = [];
        this.leases = new Map();
        this.waiters = new Set();
        this.listeners = new Set();
        this.rounds = new Map();
        // Stop is signalled outside the serial disk queue; IDs define its boundary.
        this.cancelledEntryIds = new Set();
        this.arriving = new Map(); // 已交来、还没写进日志的条目 → 话题；停止同样算在内
        this.returned = []; // 停止时没入场的用户消息，窗口放回输入框并签收后才删
        this.legacy = []; // 旧版本留下的单聊排队：原样留在日志里，等聊天核心接收
        this.drainRetries = new Map(); // 话题 → 日志写失败后等着再推进的计时器
        this.tail = Promise.resolve();
        this.ready = false;
        this.closed = false;
    }

    run(operation) {
        if (this.closed) return Promise.reject(new Error('Admission disposed'));
        const task = this.tail.catch(() => {}).then(operation);
        this.tail = task;
        return task;
    }

    // Must wrap the config/history locks, not run while holding either of them.
    withIdleTopic(scope, operation) {
        const key = conversationKey(scope);
        if (typeof operation !== 'function') throw new TypeError('Topic operation required');
        return this.run(() => {
            if (!this.ready || this.leases.has(key)
                || this.entries.some(entry => conversationKey(entry.scope) === key)) {
                throw Object.assign(new Error('话题正在生成或有待处理消息'), { code: 'TOPIC_BUSY' });
            }
            return operation();
        });
    }
    async initialize() {
        return this.run(async () => {
            if (this.ready) return;
            const state = typeof this.store.loadState === 'function'
                ? await this.store.loadState()
                : { entries: await this.store.load(), standaloneLeases: [] };
            const saved = state?.entries;
            if (!Array.isArray(saved) || !Array.isArray(state.standaloneLeases)) {
                throw new TypeError('Invalid admission store');
            }
            const leaseKeys = new Set();
            for (const lease of state.standaloneLeases) {
                const key = conversationKey(lease?.scope || {});
                if (typeof lease.token !== 'string' || !lease.token || leaseKeys.has(key)) {
                    throw new TypeError('Invalid or duplicate standalone lease');
                }
                leaseKeys.add(key);
            }
            // 被中断的那一轮已在聊天记录里，不自动重放；其余排队保留，等用户继续。
            const interrupted = entry => ['advancing', 'uncertain'].includes(entry.state)
                || Boolean(entry.leaseToken) || entry.kind === 'lease-diagnostic';
            const seen = new Set();
            for (const entry of saved) {
                conversationKey(entry.scope);
                if (!entry.entryId || !entry.message?.id || seen.has(entry.entryId)) {
                    throw new TypeError('Invalid admission entry');
                }
                seen.add(entry.entryId);
            }
            const own = saved.filter(entry => entry.scope.itemType === 'group');
            this.legacy = saved.filter(entry => entry.scope.itemType !== 'group').map(copy);
            this.returned = own.filter(entry => entry.state === 'returned').map(copy);
            this.entries = own.filter(entry => entry.state !== 'returned' && !interrupted(entry))
                .map(entry => ({ ...copy(entry), state: 'recovered', error: null }));
            if (state.standaloneLeases.length || this.entries.length + this.returned.length < own.length) await this.writeJournal(this.entries, []);
            this.ready = true;
            this.notify();
        });
    }

    assertReady() {
        if (!this.ready) throw new Error('Admission not initialized');
    }

    subscribe(listener) {
        this.listeners.add(listener);
        listener(this.snapshot());
        return () => this.listeners.delete(listener);
    }

    notify() {
        for (const listener of [...this.listeners]) {
            try { listener(this.snapshot()); }
            catch (error) { this.logger.warn?.('[Admission] subscriber failed', error); }
        }
        for (const wake of [...this.waiters]) wake();
        try { this.publish?.(this.queuePreview()); }
        catch (error) { this.logger.warn?.('[Admission] publish failed', error); }
    }

    snapshot(scope) {
        const key = scope ? conversationKey(scope) : null;
        return copy(this.entries.filter(entry => !key || conversationKey(entry.scope) === key));
    }

    // List/push expose the same control-plane view. Do not clone the data plane
    // first: embedded PDF frames may outweigh the rest of the journal by orders of magnitude.
    queuePreview(scope) {
        const key = scope ? conversationKey(scope) : null;
        const clip = (value, limit) => typeof value !== 'string' ? undefined
            : value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
        const result = [];
        for (const entry of this.entries) {
            if (key && conversationKey(entry.scope) !== key) continue;
            const { entryId, kind, state, committed, commitStarted, deferred, message } = entry;
            result.push({ entryId, kind, state, committed, commitStarted, deferred,
                scope: copy(entry.scope), error: clip(entry.error, 1024),
                message: {
                    id: message?.id,
                    name: clip(message?.name, 256),
                    avatarUrl: message?.avatarUrl,
                    content: clip(typeof message?.content === 'string' ? message.content : message?.content?.text, 512) || '',
                },
            });
        }
        return result;
    }

    hasActiveWork() {
        if (!this.ready || this.closed) return false;
        if (this.leases.size > 0) return true;
        const pausedKeys = new Set();
        for (const entry of this.entries) {
            if (['recovered', 'failed', 'uncertain'].includes(entry.state)) {
                pausedKeys.add(conversationKey(entry.scope));
            }
        }
        for (const entry of this.entries) {
            if (entry.state === 'advancing') return true;
            if (entry.state === 'queued' && !pausedKeys.has(conversationKey(entry.scope))) return true;
        }
        return false;
    }

    writeJournal(entries, leases) {
        if (this.returned.length || this.legacy.length) entries = [...entries, ...this.returned, ...this.legacy];
        // A store may opt in only if it captures an isolated snapshot synchronously.
        // Other stores still get their own detached copy; never lend out mutable state.
        if (this.store.snapshotsBeforeAwait === true) return this.store.save(entries, leases);
        return this.store.save(copy(entries), copy(leases));
    }

    async save(next, standaloneLeases = this.standaloneLeases) {
        this.savingEntries = next;
        try { await this.writeJournal(next, standaloneLeases); }
        finally { this.savingEntries = null; }
        this.entries = next;
        this.standaloneLeases = standaloneLeases;
        const retainedIds = new Set(next.map(entry => entry.entryId));
        for (const id of this.cancelledEntryIds) {
            if (!retainedIds.has(id)) this.cancelledEntryIds.delete(id);
        }
        this.notify();
    }

    async acquireNow(scope, token) {
        this.assertReady();
        if (typeof token !== 'string' || !token) throw new TypeError('Lease token required');
        const key = conversationKey(scope);
        const existing = this.leases.get(key);
        if (existing && existing !== token) return refuse('TOPIC_BUSY');
        if (!existing && this.entries.some(entry => conversationKey(entry.scope) === key)) {
            return refuse('MESSAGES_PENDING');
        }
        if (!existing) {
            await this.validate(copy(scope));
            const lease = { scope: copy(scope), token, acquiredAt: Date.now() };
            try {
                await this.save(this.entries, [...this.standaloneLeases, lease]);
            } catch (error) {
                // A rejected write may still have reached disk. Never grant execution
                // or allow a later save to silently erase the uncertain acquisition.
                this.standaloneLeases = [...this.standaloneLeases, lease];
                this.entries = [...this.entries, {
                    entryId: randomUUID(), kind: 'lease-diagnostic', scope: copy(scope),
                    message: { id: randomUUID(), role: 'assistant', name: '生成状态',
                        content: '租约获取日志保存待核实，未允许生成' },
                    triggerPolicy: 'none', state: 'uncertain', error: error.message || String(error),
                    leaseToken: token, committed: true, commitStarted: true,
                }];
                this.notify();
                throw error;
            }
        }
        this.leases.set(key, token);
        return { success: true, token };
    }

    acquire(scope, token) {
        return this.run(() => this.acquireNow(scope, token));
    }

    async acquireWhenIdle(scope, token, { signal, timeoutMs = 120000, handoffOwner = null } = {}) {
        if (handoffOwner !== null && (typeof handoffOwner !== 'string' || !handoffOwner)) {
            throw new TypeError('Handoff owner must be a nonempty string');
        }
        const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 120000);
        for (;;) {
            // Register the wakeup in the same serial turn as the failed acquire.
            // Return a wrapper: never await the wakeup under the serial lock.
            const attempt = await this.run(async () => {
                if (signal?.aborted) throw Object.assign(new Error('已取消等待'), { code: 'ABORT_ERR' });
                const remaining = deadline - Date.now();
                if (remaining <= 0) throw Object.assign(new Error('等待话题空闲超时'), { code: 'ADMISSION_TIMEOUT' });
                const alreadyOwned = this.leases.get(conversationKey(scope)) === token;
                const result = await this.acquireNow(scope, token);
                if (result.success) {
                    if (signal?.aborted || Date.now() >= deadline) {
                        if (alreadyOwned) {
                            throw Object.assign(new Error(signal?.aborted
                                ? 'Generation wait aborted' : 'Generation wait timed out'),
                                { code: signal?.aborted ? 'ABORT_ERR' : 'ADMISSION_TIMEOUT' });
                        }
                        const key = conversationKey(scope);
                        // Still inside the serial turn: do not call release(), which
                        // would enqueue behind this operation and deadlock.
                        await this.save(this.entries.filter(entry =>
                            !(conversationKey(entry.scope) === key && entry.leaseToken === token)),
                            this.standaloneLeases.filter(lease =>
                                !(conversationKey(lease.scope) === key && lease.token === token)));
                        this.leases.delete(key);
                        this.notify();
                        this.schedule(scope);
                        throw Object.assign(new Error(signal?.aborted
                            ? 'Generation wait aborted' : 'Generation wait timed out'),
                            { code: signal?.aborted ? 'ABORT_ERR' : 'ADMISSION_TIMEOUT' });
                    }
                    return { result };
                }
                const key = conversationKey(scope);
                if (this.entries.some(entry => conversationKey(entry.scope) === key
                    && ['recovered', 'failed', 'uncertain'].includes(entry.state))) {
                    throw Object.assign(new Error('话题暂挂队列已暂停，请明确继续'), { code: 'ADMISSION_PAUSED' });
                }
                let wake;
                const wait = new Promise((resolve, reject) => {
                    let timer;
                    const cleanup = () => {
                        clearTimeout(timer);
                        this.waiters.delete(wake);
                        signal?.removeEventListener('abort', aborted);
                    };
                    const aborted = () => {
                        cleanup();
                        reject(Object.assign(new Error('已取消等待'), { code: 'ABORT_ERR' }));
                    };
                    wake = error => {
                        cleanup();
                        if (error) reject(error);
                        else resolve();
                    };
                    wake.admissionWait = {
                        key, token, handoffOwner, signal, deadline,
                    };
                    this.waiters.add(wake);
                    signal?.addEventListener('abort', aborted, { once: true });
                    timer = setTimeout(() => wake(Object.assign(
                        new Error('等待话题空闲超时'), { code: 'ADMISSION_TIMEOUT' })), remaining);
                });
                return { wait };
            });
            if (attempt.result) return attempt.result;
            await attempt.wait;
        }
    }

    findWaitingHandoff(scope, handoffOwner) {
        this.assertReady();
        const key = conversationKey(scope);
        if (typeof handoffOwner !== 'string' || !handoffOwner) {
            throw new TypeError('Handoff owner required');
        }
        for (const wake of this.waiters) {
            const wait = wake.admissionWait;
            if (wait?.key === key && wait.handoffOwner === handoffOwner
                && !wait.signal?.aborted && wait.deadline > Date.now()) {
                // A candidate is not a reservation. Transfer must revalidate it.
                return { token: wait.token };
            }
        }
        return null;
    }

    /** 旧版本留下、还没交给聊天核心的单聊排队（含待退回的）。 */
    legacyAgentEntries() {
        return copy(this.legacy);
    }

    /** 聊天核心已经接收的，从日志里去掉。 */
    forgetLegacyAgentEntries(entryIds) {
        return this.run(async () => {
            const ids = new Set(entryIds);
            const kept = this.legacy.filter(entry => !ids.has(entry.entryId));
            if (kept.length === this.legacy.length) return { success: true };
            const previous = this.legacy;
            this.legacy = kept;
            try { await this.writeJournal(this.entries, this.standaloneLeases); }
            catch (error) { this.legacy = previous; throw error; }
            return { success: true };
        });
    }

    submit({ scope, message, requestId, triggerPolicy = 'none', invitePrompt = '' }) {
        const entryId = randomUUID();
        this.arriving.set(entryId, conversationKey(scope));
        return this.run(async () => {
            this.assertReady();
            conversationKey(scope);
            if (!message?.id || !['user', 'assistant'].includes(message.role)) {
                throw new TypeError('Message id and role required');
            }
            if (!['none', 'reply'].includes(triggerPolicy)) throw new TypeError('Invalid trigger policy');
            const existing = this.entries.find(entry =>
                conversationKey(entry.scope) === conversationKey(scope)
                && (entry.message.id === message.id || (requestId && entry.requestId === requestId)));
            if (existing) return { success: true, queued: true, entryId: existing.entryId };
            await this.validate(copy(scope));
            const entry = {
                entryId, scope: copy(scope), message: copy(message),
                requestId: requestId || null,
                triggerPolicy, invitePrompt,
                enqueuedAt: Date.now(), state: 'queued', error: null,
                // Durable acceptance is not necessarily a user-visible wait.
                deferred: this.leases.has(conversationKey(scope))
                    || this.entries.some(item => conversationKey(item.scope) === conversationKey(scope)),
            };
            await this.save([...this.entries, entry]);
            this.schedule(scope);
            return { success: true, queued: true, entryId: entry.entryId };
        }).finally(() => this.arriving.delete(entryId));
    }

    withdraw(scope, entryId) {
        return this.run(async () => {
            this.assertReady();
            const key = conversationKey(scope);
            const entry = this.entries.find(item =>
                item.entryId === entryId && conversationKey(item.scope) === key);
            if (!entry) return refuse('NOT_PENDING');
            // 已在聊天记录里、停着等继续的，撤回只是不再推进，记录不动。
            const paused = entry.committed && ['recovered', 'failed'].includes(entry.state);
            if (!paused && (entry.committed || entry.commitStarted)) return refuse('ALREADY_COMMITTED');
            // Draining and withdrawal use the same serial authority.
            await this.save(this.entries.filter(item => item !== entry));
            this.schedule(scope);
            return { success: true };
        });
    }

    returnedMessages() {
        return copy(this.returned.map(({ entryId, scope, message }) => ({ entryId, scope, message })));
    }

    confirmReturned(entryIds) {
        return this.run(async () => {
            const ids = new Set(entryIds);
            if (!this.returned.some(entry => ids.has(entry.entryId))) return { success: true };
            this.returned = this.returned.filter(entry => !ids.has(entry.entryId));
            await this.save(this.entries).catch(error =>
                this.logger.warn?.('[Admission] returned journal failed', error)); // 由下一次写入补齐
            return { success: true };
        });
    }

    /**
     * 停止移出的排队：没入场的用户消息交还输入框；别处来的信照常入场，只是不再触发回复。
     * 日志写不进去也照办，磁盘由下一次写入补齐；其间退出应用，重启后仍在排队里。
     */
    async stopEntries(scope, ids, entries = this.entries, leases = this.standaloneLeases) {
        const next = [];
        for (const entry of entries) {
            if (!ids.has(entry.entryId)) next.push(entry);
            else if (entry.committed) continue;
            else if (entry.message.role === 'user') {
                this.returned.push({ entryId: entry.entryId, scope: entry.scope, message: entry.message, state: 'returned' });
            } else next.push({ ...entry, state: 'queued', error: null, triggerPolicy: 'none' });
        }
        try { await this.save(next, leases); }
        catch (error) {
            this.logger.warn?.('[Admission] stop journal failed', error);
            this.entries = next;
            this.standaloneLeases = leases;
            this.notify();
        }
        for (const id of ids) this.cancelledEntryIds.delete(id);
        this.schedule(scope);
    }

    cancelPending(scope) {
        this.assertReady();
        const key = conversationKey(scope);
        const ids = new Set([...this.entries, ...(this.savingEntries || [])]
            .filter(entry => conversationKey(entry.scope) === key)
            .map(entry => entry.entryId));
        for (const [id, topic] of this.arriving) if (topic === key) ids.add(id);
        for (const id of ids) this.cancelledEntryIds.add(id);
        // Capture before queuing: later submissions are not part of this Stop.
        return this.run(async () => {
            const token = this.leases.get(key);
            const active = entry => token && entry.leaseToken === token;
            const stopped = new Set([...ids].filter(id => !this.entries.some(entry => entry.entryId === id && active(entry))));
            this.entries = this.entries.map(entry => ids.has(entry.entryId) && active(entry)
                ? { ...entry, cancellationRequested: true } : entry);
            await this.stopEntries(scope, stopped);
            for (const id of ids) this.cancelledEntryIds.delete(id);
            return { success: true, cancelled: ids.size, activeRetained: Boolean(token) };
        });
    }

    resume(scope) {
        return this.run(async () => {
            this.assertReady();
            const key = conversationKey(scope);
            if (this.leases.has(key)) return refuse('TOPIC_BUSY');
            if (this.entries.some(entry => conversationKey(entry.scope) === key && entry.state === 'uncertain')) {
                return refuse('TERMINAL_UNCONFIRMED', '上一轮终稿保存状态待核实，不能直接重新生成');
            }
            await this.validate(copy(scope));
            await this.save(this.entries.map(entry => conversationKey(entry.scope) === key
                ? { ...entry, state: 'queued', error: null } : entry));
            // Explicit human permission starts a fresh local automation budget.
            this.rounds.set(key, 0);
            this.schedule(scope);
            return { success: true };
        });
    }

    reconcile(scope, entryId) {
        return this.run(async () => {
            this.assertReady();
            const key = conversationKey(scope);
            if (this.leases.has(key)) return refuse('TOPIC_BUSY');
            const entry = this.entries.find(item => item.entryId === entryId
                && conversationKey(item.scope) === key);
            if (!entry || entry.state !== 'uncertain' || !entry.leaseToken) {
                return refuse('NOT_UNCONFIRMED');
            }
            if (typeof this.verifyTerminal !== 'function') {
                return refuse('VERIFICATION_UNAVAILABLE');
            }
            const evidence = await this.verifyTerminal(copy(scope), entry.leaseToken);
            if (!evidence?.verified || !evidence.messageId) {
                return refuse('TERMINAL_UNCONFIRMED', '聊天记录里没有找到这一轮已保存的回复，保持暂停');
            }
            await this.save(this.entries.filter(item =>
                !(conversationKey(item.scope) === key && item.leaseToken === entry.leaseToken))
                .map(item => conversationKey(item.scope) === key && item.state === 'queued'
                    ? { ...item, state: 'recovered' } : item),
                this.standaloneLeases.filter(lease =>
                    !(conversationKey(lease.scope) === key && lease.token === entry.leaseToken)));
            // Verification is not permission to generate. Remaining entries stay paused.
            return { success: true, reconciled: true, messageId: evidence.messageId };
        });
    }

    // Compatibility entrypoint: all existing failure reporters now terminate locally.
    reportUncertain(scope, token, error) {
        return this.fail(scope, token, error);
    }

    /**
     * 这一轮生成失败：归还占用。它已在聊天记录里，不再重放；其余排队暂停等用户继续，不丢。
     * started 为 false 表示请求从没发出，这一轮也留着，继续时重新推进。
     */
    async failNow(scope, token, error, { started = true } = {}) {
        this.assertReady();
        const key = conversationKey(scope);
        if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
        const reason = String(error?.message || error || '');
        const next = this.entries
            .filter(entry => !(started && conversationKey(entry.scope) === key && entry.leaseToken === token))
            .map(entry => {
                if (conversationKey(entry.scope) !== key) return entry;
                if (entry.leaseToken === token) return { ...entry, state: 'failed', leaseToken: null, error: reason };
                return entry.state === 'queued' ? { ...entry, state: 'recovered', error: `上一轮未完成：${reason}` } : entry;
            });
        const leases = this.standaloneLeases.filter(lease => conversationKey(lease.scope) !== key);
        for (const wake of [...this.waiters]) {
            if (wake.admissionWait?.key === key) wake(Object.assign(
                new Error('上一轮生成失败，已停止等待'), { code: 'ADMISSION_FAILED' }));
        }
        // Clear runtime ownership even if the journal is unavailable. The startup
        // recovery above removes any interrupted records that remain on disk.
        try {
            await this.save(next, leases);
        } finally {
            this.entries = next;
            this.standaloneLeases = leases;
            this.leases.delete(key);
            this.rounds.delete(key);
            for (const wake of [...this.waiters]) {
                if (wake.admissionWait?.key === key) wake(Object.assign(
                    new Error('上一轮生成失败，已停止等待'), { code: 'ADMISSION_FAILED' }));
            }
            this.notify();
        }
        this.logger.warn?.('[Admission] generation failed, queue paused', { scope, error: reason });
        return { success: true, cleared: true };
    }

    fail(scope, token, error, outcome) {
        return this.run(() => this.failNow(scope, token, error, outcome));
    }
    transferToWaiting(scope, token, handoffOwner) {
        return this.run(async () => {
            this.assertReady();
            const key = conversationKey(scope);
            if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
            const candidate = this.findWaitingHandoff(scope, handoffOwner);
            if (!candidate) return refuse('NO_WAITING_SPEAKER');
            const previous = this.entries;
            const previousLeases = this.standaloneLeases;
            const nextLeases = previousLeases.map(lease =>
                conversationKey(lease.scope) === key && lease.token === token
                    ? { ...lease, token: candidate.token } : lease);
            const next = previous.map(entry =>
                conversationKey(entry.scope) === key && entry.leaseToken === token
                    ? { ...entry, leaseToken: candidate.token } : entry);
            // Do not publish/wake during the tentative journal write.
            await this.writeJournal(next, nextLeases);
            const current = this.findWaitingHandoff(scope, handoffOwner);
            if (!current || current.token !== candidate.token) {
                // Recovery is paused on restart even if this restoration itself fails.
                await this.writeJournal(previous, previousLeases);
                return refuse('HANDOFF_CANCELLED');
            }
            this.entries = next;
            this.standaloneLeases = nextLeases;
            this.leases.set(key, candidate.token);
            this.notify();
            return { success: true, token: candidate.token };
        });
    }
    transfer(scope, token, nextToken) {
        return this.run(async () => {
            this.assertReady();
            if (typeof nextToken !== 'string' || !nextToken) throw new TypeError('Lease token required');
            const key = conversationKey(scope);
            if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
            if (token === nextToken) return { success: true, token };
            // Persist ownership before waking the receiver; failure keeps the old lease.
            await this.save(this.entries.map(entry =>
                conversationKey(entry.scope) === key && entry.leaseToken === token
                    ? { ...entry, leaseToken: nextToken } : entry),
                this.standaloneLeases.map(lease =>
                    conversationKey(lease.scope) === key && lease.token === token
                        ? { ...lease, token: nextToken } : lease));
            this.leases.set(key, nextToken);
            this.notify();
            return { success: true, token: nextToken };
        });
    }
    release(scope, token, { saved = true } = {}) {
            return this.run(async () => {
                const key = conversationKey(scope);
                if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
                if (!saved) return refuse('UNSAVED_TERMINAL');
                await this.save(this.entries.filter(entry =>
                    !(conversationKey(entry.scope) === key && entry.leaseToken === token)),
                    this.standaloneLeases.filter(lease =>
                        !(conversationKey(lease.scope) === key && lease.token === token)));
                this.leases.delete(key);
                this.notify();
                this.schedule(scope);
                return { success: true };
            });
        }

        schedule(scope, retryMs = 1000) {
        // Deliberately do not await this from submit/release.
        clearTimeout(this.drainRetries.get(conversationKey(scope)));
        this.run(() => this.drain(copy(scope))).catch(error => this.retryDrain(scope, error, retryMs));
    }

    /** 准入日志写不进去：排队停在原地，隔一阵再推进，直到写成功。 */
    retryDrain(scope, error, retryMs = 1000) {
        if (this.closed) return;
        this.logger.error?.('[Admission] drain failed, will retry', error);
        const key = conversationKey(scope);
        clearTimeout(this.drainRetries.get(key));
        const timer = setTimeout(() => {
            this.drainRetries.delete(key);
            this.schedule(scope, Math.min(retryMs * 2, 30000));
        }, retryMs);
        timer.unref?.();
        this.drainRetries.set(key, timer);
    }

    async drain(scope) {
            const key = conversationKey(scope);
            const stopIfCancelled = async () => {
                const cancelled = this.entries.filter(entry =>
                    conversationKey(entry.scope) === key && this.cancelledEntryIds.has(entry.entryId));
                if (!cancelled.length) return false;
                await this.stopEntries(scope, new Set(cancelled.map(entry => entry.entryId)));
                return true;
            };
            if (this.leases.has(key)) return;
            if (await stopIfCancelled()) return;
            // A standalone diagnostic may follow queued messages. It blocks the
            // whole conversation, not merely traversal past its own FIFO position.
            if (this.entries.some(entry => conversationKey(entry.scope) === key && entry.state === 'uncertain')) return;
            const batch = [];
            let requested = null;
            for (const candidate of this.entries.filter(item => conversationKey(item.scope) === key)) {
                if (candidate.state !== 'queued') break;
                let entry = candidate;
                try {
                    await this.validate(copy(scope));
                    if (await stopIfCancelled()) return;
                    if (!entry.committed) {
                        entry = { ...entry, commitStarted: true };
                        await this.save(this.entries.map(item => item.entryId === candidate.entryId ? entry : item));
                        if (await stopIfCancelled()) return;
                        await this.commit(copy(scope), copy(entry.message));
                        entry = { ...entry, committed: true };
                        // 已进历史：日志没记上也不能再当成没入场
                        this.entries = this.entries.map(item => item.entryId === candidate.entryId ? entry : item);
                        await this.save(this.entries);
                    }
                    if (await stopIfCancelled()) return;
                    batch.push(entry);
                } catch (error) {
                    // 连失败都记不进日志时抛出，由 retryDrain 隔一阵再来，不让排队停在这里。
                    await this.save(this.entries.map(item => item.entryId === candidate.entryId
                        ? { ...item, state: 'failed', error: error.message || String(error) } : item));
                    return;
                }
                if (entry.message.role === 'user') {
                    this.rounds.set(key, 0);
                    requested = entry;
                    break;
                }
                if (entry.triggerPolicy === 'reply') requested = entry;
            }
            if (!batch.length) return;
            const automatic = requested?.message.role !== 'user';
            const count = this.rounds.get(key) || 0;
            if (!requested || typeof this.advance !== 'function'
                || (automatic && count >= this.maxAutoRounds)) {
                const ids = new Set(batch.map(entry => entry.entryId));
                await this.save(this.entries.filter(entry => !ids.has(entry.entryId)));
                return;
            }
            const token = randomUUID();
            const ids = new Set(batch.map(entry => entry.entryId));
            await this.save(this.entries.map(entry => ids.has(entry.entryId)
                ? { ...entry, state: 'advancing', leaseToken: token } : entry));
            if (batch.some(entry => this.cancelledEntryIds.has(entry.entryId))) {
                await stopIfCancelled();
                return;
            }
            if (automatic) this.rounds.set(key, count + 1);
            this.leases.set(key, token);
            // No generation/tool loop is executed under the admission lock.
            queueMicrotask(() => {
                Promise.resolve().then(() => this.advance({
                    scope: copy(scope), token, automatic,
                    messageId: requested.message.id, invitePrompt: requested.invitePrompt,
                })).catch(error => {
                    this.run(async () => {
                        if (this.leases.get(key) !== token) return;
                        await this.failNow(scope, token, error, { started: false });
                    }).catch(storeError => this.logger.error?.('[Admission] advance failure journal', storeError));
                });
            });
        }

        async dispose() {
        this.closed = true;
        for (const timer of this.drainRetries.values()) clearTimeout(timer);
        this.drainRetries.clear();
        this.listeners.clear();
        for (const wake of [...this.waiters]) wake(new Error('Admission disposed'));
        await this.tail.catch(() => {});
    }

    /**
     * 在 Admission 串行锁内原地更新尚未提交进 history.json 的在途排队消息附件（支持单点匹配与 Hash 级联）。
     * 绝不修改已提交（committed === true）或处于诊断/不完整状态的条目。
     */
    mutateQueuedMessageAttachments({ mode = 'single', target = null, oldHash = '', mapAttachment } = {}) {
        if (typeof mapAttachment !== 'function') {
            return Promise.resolve({ updatedEntries: 0, updatedAttachments: 0, touchedScopes: [] });
        }
        return this.run(async () => {
            if (!this.ready || !Array.isArray(this.entries) || this.entries.length === 0) {
                return { updatedEntries: 0, updatedAttachments: 0, touchedScopes: [] };
            }
            const normalizedOldHash = typeof oldHash === 'string' ? oldHash.trim().toLowerCase() : '';
            const targetScopeKey = target?.scope?.itemId && target?.scope?.topicId
                ? conversationKey({ itemType: target.scope.itemType || 'agent', itemId: target.scope.itemId, topicId: target.scope.topicId })
                : '';

            let updatedEntries = 0;
            let updatedAttachments = 0;
            const touchedScopes = [];

            const nextEntries = this.entries.map(entry => {
                if (entry.committed === true || !Array.isArray(entry.message?.attachments) || entry.message.attachments.length === 0) {
                    return entry;
                }
                if (mode === 'single') {
                    if (targetScopeKey && conversationKey(entry.scope) !== targetScopeKey) return entry;
                    if (target?.messageId && entry.message.id !== target.messageId) return entry;
                }

                let entryChanged = false;
                const nextAttachments = entry.message.attachments.map((att, idx) => {
                    if (mode === 'single' && entryChanged) return att;
                    if (mode === 'cascade') {
                        const isLive = att?.isLiveReference === true || att?._fileManagerData?.isLiveReference === true;
                        if (isLive) return att;
                        const attHash = String(att?.hash || att?._fileManagerData?.hash || '').toLowerCase();
                        if (!normalizedOldHash || attHash !== normalizedOldHash) return att;
                    }
                    const nextAtt = mapAttachment(att, idx, entry);
                    if (nextAtt && nextAtt !== att) {
                        entryChanged = true;
                        updatedAttachments += 1;
                        return nextAtt;
                    }
                    return att;
                });

                if (!entryChanged) return entry;
                updatedEntries += 1;
                touchedScopes.push(copy(entry.scope));
                return {
                    ...entry,
                    message: {
                        ...entry.message,
                        attachments: nextAttachments,
                    },
                };
            });

            if (updatedEntries > 0) {
                await this.save(nextEntries);
            }
            return { updatedEntries, updatedAttachments, touchedScopes };
        });
    }
}

module.exports = { TopicMessageAdmission };