'use strict';

const { randomUUID } = require('crypto');
const { conversationKey } = require('./historyMutationQueue');

const copy = value => structuredClone(value);

/**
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
    ADMISSION_PAUSED: '排队已暂停，请先点“继续”',
    NO_WAITING_SPEAKER: '没有等待接续的发言',
    HANDOFF_CANCELLED: '接续的发言已取消',
    STALE_RELAY: '这次接续已经结束',
    RELAY_BUSY: '正在交接，请稍候',
    RELAY_ALREADY_DISPATCHED: '接续请求已经发出',
    SINGLE_CHAT_ONLY: '只有单聊可以接续',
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
        this.dispatchReceipts = new Map();
        this.leases = new Map();
        this.waiters = new Set();
        this.listeners = new Set();
        this.rounds = new Map();
        this.relayAttempts = new Map();
        // Stop is signalled outside the serial disk queue; IDs define its boundary.
        this.cancelledEntryIds = new Set();
        this.arriving = new Map(); // 已交来、还没写进日志的条目 → 话题；停止同样算在内
        this.returned = []; // 停止时没入场的用户消息，窗口放回输入框并签收后才删
        this.drainRetries = new Map(); // 话题 → 日志写失败后等着再推进的计时器
        this.tail = Promise.resolve();
        this.ready = false;
        this.closed = false;
        this.frozen = false;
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
            if (!this.ready || this.leases.has(key) || this.relayAttempts.has(key)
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
            const receipts = state.dispatchReceipts ?? [];
            if (!Array.isArray(receipts)) throw new TypeError('Invalid dispatch receipt journal');
            this.dispatchReceipts.clear();
            for (const receipt of receipts) {
                conversationKey(receipt?.scope || {});
                if (!/^[a-f0-9]{64}$/.test(receipt.key)
                    || !/^[a-f0-9]{64}$/.test(receipt.fingerprint)
                    || typeof receipt.messageId !== 'string' || !receipt.messageId
                    || typeof receipt.entryId !== 'string' || !receipt.entryId
                    || this.dispatchReceipts.has(receipt.key)) {
                    throw new TypeError('Invalid or duplicate dispatch receipt');
                }
                this.dispatchReceipts.set(receipt.key, receipt);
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
            this.returned = saved.filter(entry => entry.state === 'returned').map(copy);
            this.entries = saved.filter(entry => entry.state !== 'returned' && !interrupted(entry))
                .map(entry => ({ ...copy(entry), state: 'recovered', error: null }));
            if (state.standaloneLeases.length || this.entries.length + this.returned.length < saved.length) await this.writeJournal(this.entries, [], [...this.dispatchReceipts.values()]);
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
        if (this.leases.size > 0 || this.relayAttempts.size > 0) return true;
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

    writeJournal(entries, leases, receipts = [...this.dispatchReceipts.values()]) {
        if (this.returned.length) entries = [...entries, ...this.returned];
        // A store may opt in only if it captures an isolated snapshot synchronously.
        // Other stores still get their own detached copy; never lend out mutable state.
        if (this.store.snapshotsBeforeAwait === true) return this.store.save(entries, leases, receipts);
        return this.store.save(copy(entries), copy(leases), copy(receipts));
    }

    async save(next, standaloneLeases = this.standaloneLeases, dispatchReceipt = null) {
        this.savingEntries = next;
        try {
            await this.writeJournal(next, standaloneLeases,
                dispatchReceipt ? [...this.dispatchReceipts.values(), dispatchReceipt] : undefined);
        }
        finally { this.savingEntries = null; }
        if (dispatchReceipt) this.dispatchReceipts.set(dispatchReceipt.key, dispatchReceipt);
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
    getDispatchReceipt(key, fingerprint) {
        this.assertReady();
        const receipt = this.dispatchReceipts.get(key);
        if (!receipt) return null;
        if (receipt.fingerprint !== fingerprint) throw new Error('派工请求 ID 已用于不同的任务');
        return {
            ...copy(receipt), success: true, accepted: true, replayed: true,
            queued: this.entries.some(entry => entry.entryId === receipt.entryId && entry.state === 'queued'),
        };
    }

    submit({ scope, message, requestId, triggerPolicy = 'none', invitePrompt = '' }, dispatch = null) {
        const entryId = randomUUID();
        this.arriving.set(entryId, conversationKey(scope));
        return this.run(async () => {
            this.assertReady();
            conversationKey(scope);
            if (!message?.id || !['user', 'assistant'].includes(message.role)) {
                throw new TypeError('Message id and role required');
            }
            if (!['none', 'reply'].includes(triggerPolicy)) throw new TypeError('Invalid trigger policy');
            if (dispatch) {
                if (!/^[a-f0-9]{64}$/.test(dispatch.key) || !/^[a-f0-9]{64}$/.test(dispatch.fingerprint)
                    || scope.itemType !== 'agent') throw new TypeError('Invalid dispatch identity');
                const receipt = this.getDispatchReceipt(dispatch.key, dispatch.fingerprint);
                if (receipt) return receipt;
            }
            const existing = this.entries.find(entry =>
                conversationKey(entry.scope) === conversationKey(scope)
                && (entry.message.id === message.id || (requestId && entry.requestId === requestId)));
            if (existing) return { success: true, queued: true, entryId: existing.entryId };
            await this.validate(copy(scope));
            const activeSelfPost = scope.itemType === 'agent'
                && message.role === 'assistant' && message.agentId === scope.itemId
                && this.leases.has(conversationKey(scope));
            const entry = {
                entryId, scope: copy(scope), message: copy(message),
                requestId: requestId || null,
                triggerPolicy: activeSelfPost ? 'none' : triggerPolicy, invitePrompt,
                enqueuedAt: Date.now(), state: 'queued', error: null,
                // Durable acceptance is not necessarily a user-visible wait.
                deferred: this.leases.has(conversationKey(scope))
                    || this.entries.some(item => conversationKey(item.scope) === conversationKey(scope)),
            };
            const receipt = dispatch ? {
                key: dispatch.key, fingerprint: dispatch.fingerprint,
                entryId: entry.entryId, messageId: message.id, scope: copy(scope),
            } : null;
            await this.save([...this.entries, entry], this.standaloneLeases, receipt);
            this.schedule(scope);
            return { success: true, queued: true, entryId: entry.entryId,
                ...(receipt ? { accepted: true, messageId: receipt.messageId, scope: copy(scope) } : {}) };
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
        return copy(this.returned.map(({ entryId, scope, message, replyId }) => ({ entryId, scope, message, replyId })));
    }

    /** 已进历史、又被撤回删掉的提问同样记账。replyId：一起删掉的回复，窗口据此撤掉两个气泡。 */
    returnMessage(scope, message, replyId) {
        return this.run(async () => {
            this.returned.push(copy({ entryId: randomUUID(), scope, message, replyId, state: 'returned' }));
            await this.save(this.entries).catch(error => {
                this.logger.warn?.('[Admission] returned journal failed', error); // 由下一次写入补齐
                this.notify();
            });
        });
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
        const attempt = this.relayAttempts.get(key);
        if (attempt && !attempt.dispatched) {
            attempt.cancelled = true;
            attempt.stopIds = new Set([...(attempt.stopIds || []), ...ids]);
        }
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

    async reconcile(scope, entryId) {
        // 终稿还在应用级宿主手里：先让它再存一次，存上后由它归还占用。
        const held = this.entries.find(item => item.entryId === entryId && item.state === 'uncertain'
            && item.leaseToken === this.leases.get(conversationKey(scope)));
        const saved = held && await this.retrySave?.(held.leaseToken);
        if (saved?.success) return { success: true, reconciled: true, messageId: saved.messageId };
        if (saved) return refuse('TERMINAL_UNCONFIRMED', `回复仍未保存：${saved.error}。稍后会自动再试`);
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

    /** 终稿没存上：标为待核实，排队和租约都保留。之后凭同一 token 释放、中继或放弃。 */
    retain(scope, token, error) {
        return this.run(async () => {
            this.assertReady();
            const key = conversationKey(scope);
            if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
            await this.save(this.entries.map(entry => conversationKey(entry.scope) === key && entry.leaseToken === token
                ? { ...entry, state: 'uncertain', error: String(error || '') } : entry));
            return { success: true, retained: true };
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
        const attempt = this.relayAttempts.get(key);
        if (attempt) attempt.cancelled = true;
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
    cancelRelay(scope, token) {
        this.assertReady();
        const attempt = this.relayAttempts.get(conversationKey(scope));
        if (!attempt || attempt.token !== token) return refuse('STALE_RELAY');
        if (attempt.dispatched) return refuse('RELAY_ALREADY_DISPATCHED');
        // Signal only: journal/lease mutation remains under run(). Never queue
        // this signal behind the very disk write it must be able to cancel.
        attempt.cancelled = true;
        return { success: true, accepted: true };
    }

    async pauseCancelledRelay(scope, attempt = null) {
        const key = conversationKey(scope);
        if (attempt?.stopIds) {
            this.leases.delete(key);
            await this.stopEntries(scope, attempt.stopIds);
            return;
        }
        const paused = this.entries.map(entry => conversationKey(entry.scope) === key
            ? { ...entry, state: 'recovered', error: '用户取消中继，等待明确继续' } : entry);
        try { await this.save(paused); }
        catch (error) {
            // A rejected write may have reached disk. Never let a later submit
            // turn the still-queued in-memory snapshot into automatic execution.
            this.entries = paused;
            this.notify();
            throw error;
        }
        this.leases.delete(key);
        this.notify();
    }

    relay(scope, token, { saved = false, cancelled = false, continuePrompt = '[系统提示:] 请结合最新上下文继续刚才的任务。' } = {}) {
        const key = conversationKey(scope);
        if (this.relayAttempts.has(key)) return Promise.resolve(refuse('RELAY_BUSY'));
        const attempt = { token, cancelled: Boolean(cancelled), dispatched: false };
        this.relayAttempts.set(key, attempt);
        return this.run(async () => {
            this.assertReady();
            if (scope.itemType !== 'agent') return refuse('SINGLE_CHAT_ONLY');
            const key = conversationKey(scope);
            if (this.leases.get(key) !== token) return refuse('STALE_LEASE');
            if (!saved) return refuse('UNSAVED_TERMINAL');
            let reachedHumanBoundary = false;
            const remaining = this.entries.filter(entry =>
                !(conversationKey(entry.scope) === key && entry.leaseToken === token))
                .map(entry => {
                    if (conversationKey(entry.scope) !== key || reachedHumanBoundary) return entry;
                    if (entry.message.role === 'user') reachedHumanBoundary = true;
                    return { ...entry, relayFrom: token };
                });
            if (remaining.some(entry => conversationKey(entry.scope) === key
                && entry.state !== 'queued')) {
                return refuse('ADMISSION_PAUSED');
            }
            await this.validate(copy(scope));
            const pending = remaining.filter(entry => conversationKey(entry.scope) === key);
            const budgetBlocked = !pending.some(entry => entry.message.role === 'user')
                && pending.some(entry => entry.triggerPolicy === 'reply' && entry.kind !== 'relay-continuation')
                && (this.rounds.get(key) || 0) >= this.maxAutoRounds;
            if (attempt.cancelled || budgetBlocked) {
                const reason = attempt.cancelled ? '用户取消中继，等待明确继续' : '自动推进预算已耗尽，等待人类确认继续';
                const leases = this.standaloneLeases.filter(lease =>
                    !(conversationKey(lease.scope) === key && lease.token === token));
                if (attempt.stopIds) await this.stopEntries(scope, attempt.stopIds, remaining, leases);
                else await this.save(remaining.map(entry => conversationKey(entry.scope) === key
                    ? { ...entry, state: 'recovered', error: reason } : entry), leases);
                this.leases.delete(key);
                this.notify();
                return { success: true, cancelled: attempt.cancelled, paused: true,
                    code: budgetBlocked && !attempt.cancelled ? 'AUTO_BUDGET_EXHAUSTED' : 'RELAY_CANCELLED' };
            }
            // Existing human/reply requests already own the next round. A silent
            // letter (or withdrawal during Stop) must not lose the interrupted task.
            if (!pending.some(entry => entry.message.role === 'user' || entry.triggerPolicy === 'reply')) {
                remaining.push({
                    entryId: randomUUID(), kind: 'relay-continuation', scope: copy(scope),
                    relayFrom: token,
                    message: { id: randomUUID(), role: 'assistant', name: '任务接续',
                        content: '工具返回中继后的原任务接续' },
                    triggerPolicy: 'reply', invitePrompt: String(continuePrompt),
                    enqueuedAt: Date.now(), state: 'queued', error: null,
                    committed: true, commitStarted: true,
                });
            }
            // Persist the old ownership removal and continuation together. A crash
            // before dispatch recovers paused; a crash after dispatch is uncertain.
            const leases = this.standaloneLeases.filter(lease =>
                !(conversationKey(lease.scope) === key && lease.token === token));
            try { await this.save(remaining, leases); }
            catch (error) {
                // 照常交出：磁盘上新旧两份重启后都是暂停，不会重复执行；推进要先写成日志才会发出。
                this.logger.warn?.('[Admission] relay journal failed, drain will retry', error);
                this.entries = remaining;
                this.standaloneLeases = leases;
            }
            this.leases.delete(key);
            // Keep drain in this serial turn so a separate acquire cannot steal
            // the handover; advance itself remains outside the lock.
            // 占用已交出：推进没成不算交接失败，排队留着重试。
            try { await this.drain(copy(scope), { relayFrom: token, relayAttempt: attempt }); }
            catch (error) {
                this.retryDrain(scope, error);
                if (attempt.cancelled) throw error;
            }
            this.notify();
            return attempt.cancelled && !attempt.dispatched
                ? { success: true, cancelled: true, paused: true, code: 'RELAY_CANCELLED' }
                : { success: true, relayed: true };
        }).finally(() => {
            if (this.relayAttempts.get(key) === attempt) this.relayAttempts.delete(key);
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

    /** 应用正在退出：归还照常，排队的留在日志里，不再推进。 */
    freeze() { this.frozen = true; }

    async drain(scope, { relayFrom = null, relayAttempt = null } = {}) {
            const key = conversationKey(scope);
            const stopIfCancelled = async () => {
                const cancelled = this.entries.filter(entry =>
                    conversationKey(entry.scope) === key && this.cancelledEntryIds.has(entry.entryId));
                if (cancelled.length) {
                    await this.stopEntries(scope, new Set(cancelled.map(entry => entry.entryId)));
                    return true;
                }
                if (!relayAttempt?.cancelled) return false;
                await this.pauseCancelledRelay(scope, relayAttempt);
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
                if (this.frozen) return;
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
            const continuation = requested?.kind === 'relay-continuation';
            const count = this.rounds.get(key) || 0;
            if (!requested || typeof this.advance !== 'function'
                || (automatic && !continuation && count >= this.maxAutoRounds)) {
                const ids = new Set(batch.map(entry => entry.entryId));
                await this.save(this.entries.filter(entry => !ids.has(entry.entryId)));
                return;
            }
            const persistedRelayTokens = new Set(batch.map(entry => entry.relayFrom).filter(Boolean));
            if (persistedRelayTokens.size > 1
                || (relayFrom && persistedRelayTokens.size && !persistedRelayTokens.has(relayFrom))) {
                const ids = new Set(batch.map(entry => entry.entryId));
                await this.save(this.entries.map(entry => ids.has(entry.entryId)
                    ? { ...entry, state: 'failed', error: '中继批次存在冲突的交接归属，保持暂停' }
                    : entry));
                return;
            }
            const handoverFrom = relayFrom || [...persistedRelayTokens][0] || null;
            const token = randomUUID();
            const ids = new Set(batch.map(entry => entry.entryId));
            await this.save(this.entries.map(entry => ids.has(entry.entryId)
                ? { ...entry, state: 'advancing', leaseToken: token } : entry));
            if (batch.some(entry => this.cancelledEntryIds.has(entry.entryId))) {
                await stopIfCancelled();
                return;
            }
            if (relayAttempt?.cancelled) {
                await this.pauseCancelledRelay(scope, relayAttempt);
                return;
            }
            // No await between this final decision and dispatch reservation.
            // A later cancellation must not pretend already-dispatched work stopped.
            if (relayAttempt) relayAttempt.dispatched = true;
            if (automatic && !continuation) this.rounds.set(key, count + 1);
            this.leases.set(key, token);
            // No generation/tool loop is executed under the admission lock.
            queueMicrotask(() => {
                Promise.resolve().then(() => this.advance({
                    scope: copy(scope), token, automatic,
                    messageId: requested.message.id, invitePrompt: requested.invitePrompt,
                    continuation: requested.kind === 'relay-continuation',
                    relayFrom: handoverFrom,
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