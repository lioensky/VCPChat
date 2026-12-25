'use strict';
const { conversationKey } = require('./historyMutationQueue');
const { replyIndex } = require('./quitReplies');
const { REQUEST_ID_PATTERN } = require('./senderTaskRegistry');
const { STREAM_LEVELS } = require('./streamSubscriptions');
const { onSenderGone } = require('../ipc/senderLifetime');

const RETIRED_LIMIT = 256;
const ROLE_END = '<<<[END_ROLE_DIVIDE_USER]>>>';

const DESKTOP_PUSH = '<<<[DESKTOP_PUSH]>>>';
const STALE = Object.freeze({ success: false, code: 'STALE_REQUEST', error: '这次生成已由应用保存并收尾，或窗口已刷新' });

/**
 * 每个入口的归属规则，请求开始时定下，之后不变。
 * admitted：持有话题准入，由宿主释放或中继。
 * durable：终稿由宿主写入历史；否则入口自己提交，宿主只送内容。
 * survives：发起窗口消失后继续；否则随窗口取消。
 */
const STREAM_ENTRIES = Object.freeze({
    main: Object.freeze({ admitted: true, durable: true, survives: true }),
    side: Object.freeze({ admitted: false, durable: true, survives: true }),
    assistant: Object.freeze({ admitted: false, durable: false, survives: false }),
    voice: Object.freeze({ admitted: false, durable: false, survives: false }),
});

/**
 * 应用级宿主，设计见 docs/VChat-Stream-Core-P2-Host.md 和 P4-Entries.md，状态表见 P2-States.md。
 * 一次请求一个 op：宿主是终稿和准入收尾的唯一写者，窗口只是可替换的观察者。
 */
function createChatStreamHost({
    historyQueue, admission, subscriptions = null, logger = console,
    commitTimeoutMs = 15000, settleTimeoutMs = 60000, compactionTimeoutMs = 600000,
} = {}) {
    const ops = new Map(); // messageId → op；收尾后留一份轻量回执，迟到的请求只能读到它
    // 由宿主写入的运行：租约令牌（没有准入的用消息 ID）→ op，淘汰后为 null。
    // 归过宿主的不删，否则迟到的请求会被当成不归宿主而走原写入通道。
    const owners = new Map();
    const ownerKey = op => op.token ?? op.id;
    const lent = new Map(); // 消息 ID → 没存上、交给窗口重试的 { op, session, terminal, returning }
    const views = new Map(); // webContents → 它当前的文档；订阅和授权都随文档失效
    let main = null; // 主窗当前文档，接手归它的运行
    let quitting = null; // 退出时要写的运行；停下之后收尾一律由退出流程做
    let stopped = null;
    // 文档标识在接回时由 preload 带来；换文档后旧文档迟到的请求凭它拒绝。
    const isCurrent = (sender, document) => views.has(sender) && views.get(sender).document === document;

    function viewOf(sender, document) {
        const known = views.get(sender);
        if (known) return known;
        const view = { sender, document, live: true, watchers: new Map(), grants: new Map() };
        const lost = () => {
            view.close();
            for (const op of [...ops.values()]) {
                if (op.retired || op.view !== view) continue;
                if (!op.entry.survives) { op.controller.abort('observation-ended'); continue; }
                if (op.retracted) op.controller.abort('user-stop'); // 窗口可能没来得及发出停止
                step(op);
            }
            takeBack(view);
        };
        const release = onSenderGone(sender, lost);
        view.close = () => {
            view.live = false;
            views.delete(sender);
            for (const watcher of view.watchers.values()) watcher.unsubscribe();
            view.watchers.clear();
            release();
        };
        views.set(sender, view);
        return view;
    }

    function deliver(op, packet) {
        const { live, sender } = op.view;
        if (!live || sender.isDestroyed() || (op.handedOver && !op.entry.admitted)) return; // 新文档不接管这类运行的事件
        try { sender.send('vcp-stream-event', packet); op.published = true; }
        catch (error) { logger.warn('[ChatStreamHost] delivery failed', error.message); }
    }

    function begin(sender, id, operationId, context, entry = STREAM_ENTRIES.main,
        scope = { itemType: 'agent', itemId: context.agentId, topicId: context.topicId }) {
        const old = ops.get(id);
        if (!REQUEST_ID_PATTERN.test(id) || (old && !old.settledOk)) throw new Error('Invalid or duplicate stream request');
        const view = viewOf(sender);
        if (entry.survives) main = view;
        const op = {
            hosted: true, entry, view, id, operationId, context, scope, key: conversationKey(scope), token: context.admissionToken,
            controller: new AbortController(), since: Date.now(), meta: [], started: false, desktopPush: false, published: false, streaming: true,
            session: null, facts: null, decision: null, interrupted: false, terminal: null, kind: null, deferred: false, saved: false, write: null, error: null,
            questionId: null, claimed: false, retracted: false, removal: null, settling: null, settledOk: false,
            request: null, settleWhenDone: false, timer: null, retired: false,
            left: false, // 侧聊标签已关，窗口还在：保存、收尾都按窗口已消失处理
            get sender() { return op.view.live ? op.view.sender : null; },
            finish() { op.streaming = false; },
        };
        op.ended = new Promise(resolve => { op.end = resolve; });
        op.connected = new Promise(resolve => { op.ready = resolve; });
        ops.set(id, op);
        if (entry.durable) owners.set(ownerKey(op), op);
        return op;
    }

    // 订阅层（streamSubscriptions.js）只供观察，出错不影响提交。
    function fact(op, name, ...args) {
        try { return op.facts?.[name](...args); }
        catch (error) { logger.warn(`[ChatStreamHost] subscription ${name} failed`, error.message); return undefined; }
    }

    const status = (op, type, extra) => deliver(op, { messageId: op.id, context: op.context,
        streamOperationId: op.operationId, ...(op.entry.durable ? { mainLane: true } : op.windowFacts), hosted: true, type, ...extra });
    function announce(op) {
        op.started = true;
        status(op, 'start', { desktopPush: op.desktopPush });
    }

    function openFacts(op) {
        try { op.facts = subscriptions?.open({ messageId: op.id, operationId: op.operationId, session: op.session, context: op.context }); }
        catch (error) { logger.warn('[ChatStreamHost] subscription open failed', error.message); }
    }

    /** lane 的 StreamSession 是唯一事实源；正文只经订阅层发给要它的窗口。 */
    function connect(op, session) {
        op.session = session;
        openFacts(op);
        op.ready();
        let tail = '';
        session.subscribe(event => {
            if (event.type !== 'chunk' || op.desktopPush) return;
            const text = tail + event.text;
            tail = text.slice(1 - DESKTOP_PUSH.length);
            if (!text.includes(DESKTOP_PUSH)) return;
            // 桌面推送由窗口从正文解析，话题不在屏幕上也要继续。
            op.desktopPush = true;
            if (op.started) status(op, 'stream-body', { desktopPush: true });
        });
        // 会话就绪前就接回的窗口订阅时拿到的是空，通知它再订一次。
        if (op.started) status(op, 'stream-body');
    }

    /** 批次里只有用量、上下文存档和工具返回决定直接发给窗口，正文不发。 */
    function emit(op, { chunks, decision }) {
        if (op.terminal) return;
        if (!op.started) announce(op);
        for (const raw of chunks) {
            const { usage, vcp_checkpoint, vcp_input_audit } = raw ?? {};
            if (!usage && !vcp_checkpoint) continue;
            const chunk = { usage, vcp_checkpoint, vcp_input_audit };
            op.meta.push(chunk);
            status(op, 'data', { chunk });
        }
        if (!decision) return;
        op.decision = decision;
        status(op, 'data', { chunk: {}, decision });
    }

    /**
     * target 是消息 ID，或 { itemType, itemId, topicId }（取该话题还没提交的那一次）。
     * 发起窗口最高 L3；别的窗口默认看不到，只能由主进程 grant，窗口不能自己要。
     */
    function subscribe(sender, target, level = STREAM_LEVELS.LIVE) {
        let op, earlier;
        if (typeof target === 'string') op = ops.get(target);
        else {
            let key;
            try { key = conversationKey(target); } catch { return null; }
            // 没收到内容就停下的不算未完成：没有正文可接，留不留由发起它的界面决定。
            const returning = [...lent.values()].find(entry => entry.op.key === key && entry.returning)?.returning;
            if (returning) return returning.then(() => subscribe(sender, target, level));
            const pending = [...ops.values()].filter(entry => entry.key === key && !entry.saved && !entry.retired && !undecided(entry));
            op = pending.pop();
            earlier = pending.map(entry => entry.id); // 更早的几条也没存上
            // 已登记、会话还没就绪：等它就绪或结束再答复，否则界面会以为没有未完成的回复。
            if (op && !op.facts && !op.session && !op.terminal) return Promise.race([op.connected, op.ended]).then(() => subscribe(sender, target, level));
        }
        if (!op?.facts || !Object.values(STREAM_LEVELS).includes(level)) return null;
        const view = views.get(sender);
        const allowed = !view ? 0 : op.view === view ? STREAM_LEVELS.LIVE : view.grants.get(op.key) ?? 0;
        if (!allowed) return null;
        const watcher = subscriptions.subscribe(op.id, packet => sender.send('chat-stream:packet', packet), { level: Math.min(level, allowed) });
        if (!watcher) return null;
        view.watchers.set(watcher.subscriptionId, watcher);
        return earlier?.length ? { ...watcher.snapshot, earlier } : watcher.snapshot;
    }

    /** 允许另一个窗口观察某话题，返回撤销函数。只授权观察，取消仍限发起窗口；对方换文档后失效。 */
    function grant(sender, scope, level) {
        const view = viewOf(sender), key = conversationKey(scope);
        view.grants.set(key, level);
        return () => {
            view.grants.delete(key);
            for (const [id, watcher] of view.watchers) {
                const op = ops.get(watcher.snapshot.messageId);
                if (op?.key !== key || op.view === view) continue;
                watcher.unsubscribe();
                view.watchers.delete(id);
            }
        };
    }

    /** 首个终态生效。defer：用户在任何内容送达前按了停止，窗口多半会撤回提问，等它要求保存时才写。 */
    function finish(op, packet, { defer = false, silent = false } = {}) {
        if (op.terminal) return false;
        if (quitting) defer = true;
        if (!op.entry.durable) return finishOwn(op, packet, silent);
        // 没有准入的入口：一个字都没收到时，留不留这条由窗口决定。
        if (!op.entry.admitted && !op.session?.snapshot.text && !packet.terminalMessage.assistantSegments) defer = true;
        op.terminal = Object.assign(packet, { hosted: true, bodyLength: op.session?.snapshot.text.length ?? 0 });
        op.kind = packet.terminalMessage.finishReason;
        op.deferred = defer;
        op.end();
        // 显式停止由停止方收尾，只告诉窗口这次运行已结束。
        if (silent) status(op, 'stream-closed');
        else deliver(op, packet);
        if (defer) step(op);
        else if (!op.retracted) void commit(op);
        return true;
    }

    /** 入口自己提交：终态照原样交给窗口，另附全文和工具分段供它补齐尾部；宿主不写任何东西。 */
    function finishOwn(op, { mainLane, terminalMessage, ...packet }, silent) {
        const body = op.session?.snapshot.text ?? '';
        op.terminal = Object.assign(packet, { ...op.windowFacts, hosted: true, streamOperationId: op.operationId, body, bodyLength: body.length,
            segments: terminalMessage.assistantSegments });
        op.end();
        if (silent) status(op, 'stream-closed');
        else deliver(op, op.terminal);
        abandon(op);
        return true;
    }
    /** 宿主不再负责写它。 */
    function abandon(op) {
        clearTimeout(op.timer);
        op.deferred = op.settledOk = true;
        retire(op);
    }

    const finalMessage = op => ({ ...structuredClone(op.terminal.terminalMessage), ...(op.entry.admitted ? { admissionTerminal: true } : {}) });

    function commit(op) {
        if (op.retracted) return Promise.resolve({ success: true, messageId: op.id, retracted: true });
        if (op.retired && !op.saved) return Promise.resolve(STALE);
        if (op.saved) return Promise.resolve({ success: true, messageId: op.id });
        op.deferred = false;
        // 超时不代表没写：原写入未落定时，重试只等它，不发第二次。
        op.write ??= (async () => {
            if (op.entry.admitted) await admission.validate(op.scope);
            const terminal = finalMessage(op);
            // 与 topic-admission:persist-assistant 相同的按 ID 合并规则。
            await historyQueue.mutate(op.scope, history => {
                const index = history.findIndex(item => item.id === op.id);
                if (index < 0) return history.toSpliced(replyIndex(history, terminal, op.scope), 0, terminal);
                if (history[index].role !== 'assistant') throw new Error('终稿 ID 与非 assistant 消息冲突');
                history[index] = { ...history[index], ...terminal };
                if (!terminal.assistantSegments) delete history[index].assistantSegments;
                return history;
            }, { requireExisting: true });
            op.saved = true;
            fact(op, 'commit');
            // 窗口已显示未保存，或正在记待核实：告诉它存上了，再走同一个推进。
            if (op.error) status(op, 'stream-saved');
            step(op);
        })().catch(error => { op.write = null; throw error; });
        let timer;
        return Promise.race([op.write, new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('终稿保存超时，结果待核实')), commitTimeoutMs);
        })]).then(() => ({ success: true, messageId: op.id }), error => {
            logger.warn('[ChatStreamHost] commit failed', op.id, error.message);
            op.error = error.message || String(error);
            fact(op, 'control', { type: 'persist_failed', error: op.error });
            hold(op);
            return { success: false, error: op.error, ...(error.code ? { code: error.code } : {}) };
        }).finally(() => clearTimeout(timer));
    }

    /** 没收到内容就停下、还没决定留不留的侧聊回复。 */
    const undecided = op => !op.entry.admitted && Boolean(op.terminal) && op.deferred;
    /** 发起它的界面已经不在了，不会再有人认领。 */
    const orphaned = op => op.handedOver || op.left;

    // 没有窗口参与时该怎么收尾：停在工具返回处的任务要接续，其余释放。
    function relayDue(op) {
        if (!op.decision || op.kind !== 'completed') return false;
        const rest = op.terminal.terminalMessage.content.slice(op.decision.boundary).trim();
        return op.interrupted || ROLE_END.startsWith(rest);
    }

    // 三个互相独立的结论：删除（撤回）、保存、归还。前两个有了结果才归还，归还失败只重试归还。
    const concluded = op => (op.retracted ? !op.removal : op.saved || op.deferred);

    function later(op, ms, action) {
        clearTimeout(op.timer);
        op.timer = setTimeout(() => { op.timer = null; action(op); }, ms);
        op.timer.unref?.();
    }

    /** 终态、存上、删完、换文档之后都走这里：有窗口就限时等它完成摘要、压缩等，没有就自己归还。 */
    function step(op) {
        if (quitting || !op.terminal || op.settling || op.settledOk) return;
        if (!concluded(op)) {
            if (!op.entry.admitted && op.error) hold(op); // 原窗口没来得及处理就消失了
            return;
        }
        // 没有占用要还的：存上即完；换过文档的也不会再有窗口来认领。
        const done = !op.entry.admitted && (op.saved || orphaned(op));
        if (done || op.retracted || op.settleWhenDone || !op.view.live) void settle(op);
        else later(op, op.decision?.needsCompression && op.kind === 'completed' ? compactionTimeoutMs : settleTimeoutMs, settle);
    }

    /** 唯一的归还：释放、中继或按生成失败清理，三选一。还没有结论就记下，有了再做。 */
    function settle(op, request = op.request) {
        if (op.settling) return op.settling;
        if (!op.terminal || !concluded(op)) {
            op.settleWhenDone = true; // 窗口放弃观察不等于取消，等宿主收完再归还
            return Promise.resolve({ success: true, pending: true });
        }
        op.request = request; // 重试时沿用
        clearTimeout(op.timer);
        op.timer = null;
        op.settling = conclude(op).then(receipt => {
            op.settledOk = true;
            retire(op);
            return receipt;
        }, error => {
            logger.warn('[ChatStreamHost] settle failed, will retry', op.id, error.message);
            op.settling = null;
            later(op, settleTimeoutMs, settle);
            return { success: true, pending: true };
        });
        return op.settling;
    }
    async function conclude(op) {
        const { scope, token, request } = op;
        if (!op.entry.admitted) return { success: true };
        const report = error => admission.reportUncertain(scope, token, error);
        if (!op.retracted) {
            if (op.kind === 'failed') return report(op.terminal.error || '流式生成失败');
            // 重开的窗口不知道旧窗口的接续意图，由宿主补上。
            if (request === 'relay' ? op.decision && op.kind === 'completed' : (request === null || op.handedOver) && relayDue(op)) {
                const receipt = await admission.relay(scope, token, { saved: true });
                if (!receipt?.success) await report(receipt?.error || receipt?.code || '工具返回中继交接失败');
                return receipt;
            }
        }
        return admission.release(scope, token, { saved: true });
    }

    /** 终稿没存上：有占用的标记待核实，排队和租约都留着，隔一阵再存。没有占用的，发起的窗口还在就由它决定。 */
    function hold(op) {
        if (op.retracted || op.settledOk) return;
        if (!op.entry.admitted) {
            if (/_DELETED$/.test(op.error)) abandon(op); // 会话已被删除，不再写回
            else if (orphaned(op) || !op.view.live) later(op, settleTimeoutMs, commit);
            return;
        }
        void admission.retain(op.scope, op.token, op.error)
            .catch(error => logger.warn('[ChatStreamHost] retain journal failed', error.message));
        later(op, settleTimeoutMs, commit);
        // 登记之前话题就已删除的，不会再有通知。
        void historyQueue.isDeleted?.(op.scope).then(gone => { if (gone && op.error && !op.saved) drop(op); }, () => {});
    }

    /** 话题已删除：停掉请求，不再保存，然后归还占用。 */
    function drop(op) {
        if (op.retired || op.settledOk || op.retracted) return;
        op.retracted = true;
        clearTimeout(op.timer);
        op.removal = (async () => {
            if (!op.terminal) {
                op.stop?.();
                op.controller.abort('topic-deleted');
            }
            await op.ended;
            await op.write?.catch(() => {});
            historyQueue.forget?.(op.id);
            op.removal = null;
            step(op);
            return { success: true };
        })();
    }
    historyQueue.watchDeletion?.(({ itemId, itemType = 'agent', topicId }) => {
        for (const op of [...ops.values()]) {
            const { scope } = op;
            if (op.entry.durable && scope.itemId === itemId && scope.itemType === itemType && (!topicId || scope.topicId === topicId)) drop(op);
        }
    });

    /** 侧聊没存上，正文在窗口里，由它重试或放弃；宿主过后再写会盖掉窗口的改动，只在退出时替它再存一次。 */
    function lend(op) {
        const { facts, session, terminal } = op;
        // 写进历史或用户不要它之前，运行态那边的另存一直留着：这时被强制结束，下次启动还能并回。
        op.unsaved = finalMessage(op);
        lent.set(op.id, { op, session, terminal, returning: null });
        historyQueue.hold(op.scope, op.unsaved, { onSettled: () => { lent.delete(op.id); facts?.settled?.(); } });
        abandon(op);
    }

    /** 窗口刷新、崩溃，或标签关了：交给它的没人管了，宿主接回来重试。窗口已发出的保存先做完，它可能已存上或删掉。 */
    function takeBack(view, key = null) {
        for (const entry of lent.values()) {
            const { op, session, terminal } = entry;
            if (entry.returning || op.view !== view || (key && op.key !== key)) continue;
            entry.returning = historyQueue.run(op.scope, () => {}).catch(() => {}).then(() => {
                entry.returning = null;
                if (quitting || historyQueue.quitting || !lent.delete(op.id)) return; // 退出时由历史队列写
                historyQueue.forget(op.id);
                Object.assign(op, { session, terminal, view: main?.live ? main : op.view, handedOver: true, retired: false, settledOk: false, deferred: false });
                ops.set(op.id, op);
                owners.set(ownerKey(op), op);
                if (session) openFacts(op);
                void commit(op);
            });
        }
    }

    // 未保存的正文、以及还没有窗口认领过提交后动作的运行都留着，供重开的窗口接回。
    function retire(op) {
        const unclaimed = op.entry.admitted && !op.claimed && !op.retracted && !op.view.live && op.saved;
        if (!op.settledOk || (!op.saved && !op.deferred && !op.retracted) || unclaimed) return;
        op.retired = true;
        if (!op.saved) { // 没有可提交的历史；只看状态的观察者要知道不会再有 committed
            if (op.entry.durable) fact(op, 'control', { type: 'withdrawn', ...(op.kind === 'failed' && op.terminal?.error ? { error: op.terminal.error } : {}) });
            fact(op, 'close', op.unsaved ? { unsaved: true, message: op.unsaved } : undefined);
            op.unsaved = null;
        }
        op.session = op.facts = null;
        op.meta = [];
        op.terminal = { terminalMessage: null };
        const retired = [...ops.values()].filter(entry => entry.retired);
        for (const entry of retired.slice(0, Math.max(0, retired.length - RETIRED_LIMIT))) {
            ops.delete(entry.id);
            if (entry.entry.durable) owners.set(ownerKey(entry), null);
        }
    }

    /**
     * 用户撤回这一问一答，与停止是两件事：不再保存，等在途写入落定，删掉两条消息，然后归还。
     * 请求还没登记到这里的由准入宿主同样处理；返回 null 表示都不归它们，窗口自己停止后删除。
     */
    async function retract(sender, scope, token, messages = {}, document) {
        const op = owners.get(token);
        let removal;
        if (op === undefined) {
            removal = admission.retractLaunch?.(token, sender, document, messages);
            if (!removal) return null;
        } else {
            if (!op || op.settledOk || !isCurrent(sender, document) || views.get(sender) !== op.view || op.key !== conversationKey(scope)
                || op.id !== messages.messageId || !op.questionId || op.questionId !== messages.userMessageId) return STALE;
            op.retracted = true;
            clearTimeout(op.timer);
            removal = op.removal ??= remove(op);
        }
        return removed(removal);
    }
    function removed(removal) {
        let timer;
        return Promise.race([removal, new Promise(resolve => {
            timer = setTimeout(() => resolve({ success: false, error: '原写入尚未结束，结束后会继续删除' }), commitTimeoutMs);
        })]).finally(() => clearTimeout(timer));
    }
    /**
     * 用户删掉一条没存上的回复：不再补存，提问留着，然后归还，排队的继续。
     * 返回 null 表示没有这样的回复，按普通消息删除。
     */
    async function discard(sender, scope, token, messageId, document) {
        const op = owners.get(token);
        if (!op?.entry.admitted || !op.terminal || !op.error || op.retracted || op.settledOk) return null;
        if (!isCurrent(sender, document) || views.get(sender) !== op.view || op.key !== conversationKey(scope) || op.id !== messageId) return STALE;
        op.retracted = true;
        clearTimeout(op.timer);
        op.removal = remove(op, true);
        return removed(op.removal);
    }
    async function remove(op, replyOnly = false) {
        if (!op.terminal) op.stop?.();
        await op.ended;
        await op.write?.catch(() => {});
        if (replyOnly && !op.saved) historyQueue.forget?.(op.id); // 历史里还没有它，文件被占着也能删
        const result = replyOnly && !op.saved ? { success: true } : await admission.removeRetracted(op.scope, replyOnly ? null : op.questionId, op.id);
        if (!replyOnly) op.controller.abort('user-stop'); // 窗口的停止可能在刷新时丢了；归还占用前断开，免得与下一条同时生成
        op.removal = null;
        step(op);
        return result;
    }

    /**
     * 侧聊标签关闭：界面不在了，窗口还在。没存上的由宿主接着重试，没收到内容的当场收尾。
     * discarded：标签没关，用户放弃了归界面重试的这几条。
     */
    function leave(sender, scope, discarded = null) {
        const view = views.get(sender);
        let key;
        try { key = conversationKey(scope); } catch { return; }
        if (!view) return;
        if (discarded) { for (const id of discarded) historyQueue.discard(scope, id); return; }
        for (const op of [...ops.values()]) {
            if (op.retired || op.key !== key || op.view !== view || op.entry.admitted || !op.entry.survives) continue;
            op.left = true;
            if (op.error && !op.saved) void commit(op);
            else step(op);
        }
        takeBack(view, key);
    }

    /** 新文档就绪（preload 每个文档只调一次）：换观察者，把仍归宿主的运行从头接回去；撤回中的不接。 */
    function attach(sender, document) {
        views.get(sender)?.close();
        if (main?.live) main.close();
        main = viewOf(sender, document);
        for (const op of [...ops.values()]) {
            if (op.retired || op.retracted || !op.entry.survives) continue;
            op.view = main;
            op.handedOver = true;
            if (!op.entry.admitted) { // 不重放：重开的界面读历史，并按话题观察还没存上的那一次
                if (op.error && !op.saved) void commit(op);
            } else if (!op.claimed && !op.deferred) {
                announce(op);
                for (const chunk of op.meta) status(op, 'data', { chunk });
                op.settleWhenDone = false;
                if (op.terminal) deliver(op, op.terminal);
                step(op);
            } else void settle(op);
        }
    }

    /**
     * 窗口沿用原有的保存、释放、中继、待核实调用；归宿主的运行由宿主执行一次并返回同一回执。
     * 返回 null 表示不归宿主，调用方走原通道；归宿主但文档已过期或回执已淘汰的明确拒绝。
     */
    async function receipt(sender, action, scope, subject, document) {
        const persist = action === 'persist';
        let op = owners.get(persist ? subject?.admissionToken ?? subject?.id : subject);
        if (op === undefined && persist && ops.get(subject?.id)?.entry.durable) op = ops.get(subject.id);
        if (op === undefined) return null;
        const view = views.get(sender);
        if (!op || !isCurrent(sender, document) || (view !== op.view && view !== main) || op.key !== conversationKey(scope)) return STALE;
        if (!persist) return settle(op, action);
        if (op.id !== subject.id || (op.token ?? null) !== (subject.admissionToken ?? null)) return STALE; // 已被替换的生成
        // 界面已在本地停下，不等上游自己结束。
        if (!op.entry.admitted && !op.terminal && subject.finishReason === 'cancelled') {
            op.stop?.();
            op.controller.abort('user-stop');
        }
        await op.ended;
        if (!op.entry.admitted && op.deferred && !op.retired) { // 一个字都没收到，以窗口显示的那句为准
            Object.assign(op.terminal.terminalMessage, { content: subject.content, finishReason: subject.finishReason });
        }
        const present = !op.left, result = await commit(op);
        if (!view.live) return STALE; // 等待期间换了文档，提交后动作归新文档
        if (result.success) {
            op.claimed = true;
            retire(op);
            step(op);
        } else if (!op.entry.admitted && !(orphaned(op) && subject.keepRetrying) && !(present && op.left)) { // 重开的界面可以只催一次，仍由宿主重试；等待期间界面已关闭的也归宿主
            if (op.retired) abandon(op);
            else lend(op);
        }
        return result;
    }

    /** 停下全部运行，返回要写进历史的那些；一个字都没收到的不写。 */
    function stopForQuit() {
        if (quitting) return quitting;
        quitting = [];
        for (const op of [...ops.values()]) {
            if (op.retired || op.saved || op.retracted || (op.terminal && op.deferred)) continue; // 收到内容前就停了，留不留由窗口决定
            if (!op.terminal) {
                op.stop?.();
                op.controller.abort('app-quit');
            }
            const message = op.terminal?.terminalMessage;
            if (op.entry.durable && message && (op.session?.snapshot.text.trim() || message.assistantSegments)) quitting.push(op);
        }
        return quitting;
    }

    /** 用户点“核对终稿”：立即补存并归还。返回 null 表示这份占用不归宿主。 */
    admission.retrySave = async token => {
        const op = owners.get(token);
        if (!op?.terminal || op.settledOk) return null;
        const result = await commit(op);
        if (result.success) void settle(op);
        return result;
    };

    return {
        /** 应用退出：停下并写完已生成的部分；撤回中的等它删完。 */
        saveForQuit: () => Promise.all([...stopForQuit().map(commit), ...[...ops.values()].map(op => op.removal)]),
        /** 停下并交出当时还没写进历史的部分；再问给同一份。 */
        partialReplies: () => stopped ??= stopForQuit().map(op => ({ scope: op.scope, message: finalMessage(op) })),
        begin, connect, emit, finish, attach, leave, receipt, retract, discard, subscribe, grant, isCurrent,
        preview: (op, value) => fact(op, 'preview', value),
        acknowledge(sender, message) { views.get(sender)?.watchers.get(message?.subscriptionId)?.ack(message); },
        unsubscribe(sender, id) {
            const watchers = views.get(sender)?.watchers;
            watchers?.get(id)?.unsubscribe();
            watchers?.delete(id);
        },
        get(id) { const op = ops.get(id); return op?.streaming ? op : undefined; },
        /** 侧聊还有没收完或没存上的回复；主聊由话题准入计入。 */
        hasActiveSideWork: () => [...ops.values()].some(op => op.entry.survives && !op.entry.admitted && !op.settledOk && !undecided(op)),
        snapshot: () => [...ops.values()].filter(op => op.streaming).map(op => ({
            senderId: op.sender?.id ?? null, requestId: op.id, messageId: op.id, agentId: op.scope.itemId,
            topicId: op.scope.topicId, operation: 'chat:stream', cancelOnNavigation: !op.entry.survives,
            state: op.controller.signal.aborted ? 'cancelling' : 'running', ageMs: Date.now() - op.since,
        })),
    };
}

module.exports = { createChatStreamHost, STREAM_ENTRIES };
